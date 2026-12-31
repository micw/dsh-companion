import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function publicationAllowed(metadata, env, currentSha) {
  if (!['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) return false;
  const artifactAttempt = env.GATEWAY_ARTIFACT_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT;
  if (!metadata.publish || metadata.commit !== env.GITHUB_SHA
    || metadata.image !== `ghcr.io/${env.GITHUB_REPOSITORY.toLowerCase()}-gateway`
    || !/^[1-9]\d*$/.test(artifactAttempt) || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT)
    || BigInt(artifactAttempt) > BigInt(env.GITHUB_RUN_ATTEMPT)
    || metadata.immutableTag !== `build-${metadata.buildId}-${env.GITHUB_SHA}-${env.GITHUB_RUN_ID}-${artifactAttempt}`
    || !/^\d{14}$/.test(metadata.buildId)
    || (metadata.channel === 'master' && (metadata.stableTag !== 'master'
      || !new RegExp(`^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.${metadata.buildId}$`).test(metadata.version)))
    || (metadata.channel === 'release' && (metadata.stableTag !== metadata.releaseTag?.slice(1) || metadata.version !== metadata.stableTag
      || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.0$/.test(metadata.releaseTag)))) throw new Error('Publication identity mismatch');
  if (metadata.channel === 'master') return env.GITHUB_REF === 'refs/heads/master' && currentSha === metadata.commit;
  if (metadata.channel === 'release') return env.GITHUB_REF === `refs/tags/${metadata.releaseTag}` && currentSha === metadata.commit;
  return false;
}

export async function currentRefSha(env) {
  const ref = env.GITHUB_REF === 'refs/heads/master' ? 'heads/master' : `tags/${env.GITHUB_REF.slice('refs/tags/'.length)}`;
  const headers = { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const get = async url => {
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`GitHub ref check failed: ${response.status}`);
    return response.json();
  };
  let object = (await get(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/git/ref/${ref}`)).object;
  for (let depth = 0; object.type === 'tag' && depth < 8; depth++) object = (await get(object.url)).object;
  if (object.type !== 'commit') throw new Error('Ref does not resolve to a commit');
  return object.sha;
}

const sha256 = /^sha256:[a-f0-9]{64}$/;
const runDocker = (args, options) => execFileSync('docker', args, options);

function inspectManifest(docker, reference) {
  let output;
  try {
    output = docker(['manifest', 'inspect', '--verbose', reference], { encoding: 'utf8' });
  } catch (error) {
    if (/^(manifest unknown|no such manifest(?:: [^\r\n]+)?)$/i.test(String(error.stderr).trim())) return null;
    throw error;
  }
  const manifest = JSON.parse(output);
  const digest = manifest.Descriptor?.digest;
  const configDigest = (manifest.SchemaV2Manifest ?? manifest.OCIManifest)?.config?.digest;
  if (!sha256.test(digest) || !sha256.test(configDigest)) {
    throw new Error(`Expected a single image manifest for ${reference}`);
  }
  return { digest, configDigest };
}

export async function publishGatewayImage(metadata, env, { docker = runDocker, readRef = currentRefSha } = {}) {
  const image = JSON.parse(docker(['image', 'inspect', 'gateway:checked'], { encoding: 'utf8' }))[0];
  const labels = image.Config?.Labels ?? {};
  if (!sha256.test(image.Id) || labels['org.opencontainers.image.revision'] !== metadata.commit
    || labels['org.opencontainers.image.version'] !== metadata.version
    || labels['org.opencontainers.image.source'] !== `https://github.com/${env.GITHUB_REPOSITORY}`) {
    throw new Error('Checked image ID or labels do not match publication metadata');
  }
  if (!publicationAllowed(metadata, env, await readRef(env))) {
    console.log('Skipping obsolete or non-publishing gateway build');
    return;
  }

  const immutable = `${metadata.image}:${metadata.immutableTag}`;
  const stable = `${metadata.image}:${metadata.stableTag}`;
  const inspect = reference => inspectManifest(docker, reference);
  const mutate = (...args) => docker(args, { stdio: 'inherit' });
  let manifest = inspect(immutable);
  if (!manifest) {
    if (metadata.channel === 'release' && inspect(stable)) throw new Error('Stable release tag already exists');
    mutate('tag', 'gateway:checked', immutable);
    mutate('push', immutable);
    manifest = inspect(immutable);
  }
  // The config digest is the loaded image ID: it covers config, labels and layer diff IDs.
  // Reuse a matching partial upload, but never overwrite an existing immutable build tag.
  if (manifest?.configDigest !== image.Id) throw new Error('Immutable build tag does not match the checked image');

  const stableManifest = inspect(stable);
  if (stableManifest?.digest === manifest.digest) return;
  if (metadata.channel === 'release' && stableManifest) throw new Error('Stable release tag already exists');

  // Publisher jobs are serialized. Recheck the live ref immediately before the registry write.
  if (!publicationAllowed(metadata, env, await readRef(env))) {
    console.log('Ref advanced during upload; immutable image retained, moving tag skipped');
    return;
  }
  // Copy the exact remote manifest rather than pushing the local image's layers a second time.
  mutate('buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', stable, `${metadata.image}@${manifest.digest}`);
  if (inspect(stable)?.digest !== manifest.digest) throw new Error('Channel tag does not match the immutable manifest');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFile } = await import('node:fs/promises');
  const metadata = JSON.parse(await readFile(process.argv[2], 'utf8'));
  await publishGatewayImage(metadata, process.env);
}
