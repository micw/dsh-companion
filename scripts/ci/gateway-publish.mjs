import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function publicationAllowed(metadata, env, currentSha) {
  if (!['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) return false;
  if (!metadata.publish || metadata.commit !== env.GITHUB_SHA
    || metadata.image !== `ghcr.io/${env.GITHUB_REPOSITORY.toLowerCase()}-gateway`
    || metadata.immutableTag !== `build-${metadata.buildId}-${env.GITHUB_SHA}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFile } = await import('node:fs/promises');
  const metadata = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const env = process.env;
  const image = JSON.parse(execFileSync('docker', ['image', 'inspect', 'gateway:checked'], { encoding: 'utf8' }))[0];
  const labels = image.Config?.Labels ?? {};
  if (labels['org.opencontainers.image.revision'] !== metadata.commit
    || labels['org.opencontainers.image.version'] !== metadata.version
    || labels['org.opencontainers.image.source'] !== `https://github.com/${env.GITHUB_REPOSITORY}`) {
    throw new Error('Checked image labels do not match publication metadata');
  }
  if (!publicationAllowed(metadata, env, await currentRefSha(env))) {
    console.log('Skipping obsolete or non-publishing gateway build');
  } else {
    const docker = (...args) => execFileSync('docker', args, { stdio: 'inherit' });
    const exists = tag => {
      try { execFileSync('docker', ['manifest', 'inspect', tag], { stdio: 'pipe' }); return true; }
      catch (error) {
        if (!/manifest unknown|no such manifest|not found/i.test(String(error.stderr))) throw error;
        return false;
      }
    };
    const immutable = `${metadata.image}:${metadata.immutableTag}`;
    const stable = `${metadata.image}:${metadata.stableTag}`;
    if (exists(immutable)) throw new Error('Immutable build tag already exists');
    if (metadata.channel === 'release' && exists(stable)) throw new Error('Stable release tag already exists');
    docker('tag', 'gateway:checked', immutable);
    docker('push', immutable);
    // Recheck after upload, immediately before moving the channel. Publisher jobs are serialized.
    if (publicationAllowed(metadata, env, await currentRefSha(env))) {
      docker('tag', 'gateway:checked', stable);
      docker('push', stable);
    } else console.log('Ref advanced during upload; immutable image retained, moving tag skipped');
  }
}
