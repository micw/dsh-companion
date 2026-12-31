import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gatewayMetadata } from './gateway-metadata.mjs';
import { publicationAllowed, currentRefSha, publishGatewayImage } from './gateway-publish.mjs';
const sha = 'a'.repeat(40);
const env = { GITHUB_SHA: sha, GITHUB_REPOSITORY: 'Owner/Companion', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master' };
const options = { now: new Date('2026-01-02T03:04:05Z'), exactTags: ['v1.2.0'], nearestTag: 'v1.2.0' };

test('master metadata uses existing timestamp resolver even on a release commit', () => {
  const meta = gatewayMetadata(env, options);
  assert.equal(meta.version, '1.2.20260102030405');
  assert.equal(meta.image, 'ghcr.io/owner/companion-gateway');
  assert.equal(meta.stableTag, 'master');
  assert.equal(meta.immutableTag, `build-20260102030405-${sha}-123-1`);
  assert.notEqual(meta.immutableTag, gatewayMetadata({ ...env, GITHUB_RUN_ATTEMPT: '2' }, options).immutableTag);
});
test('supported releases use exact versions and unsupported refs fail closed', () => {
  const release = gatewayMetadata({ ...env, GITHUB_REF: 'refs/tags/v1.2.0' }, options);
  assert.equal(release.version, '1.2.0');
  assert.equal(release.stableTag, '1.2.0');
  assert.throws(() => gatewayMetadata({ ...env, GITHUB_REF: 'refs/tags/v1.2.1' }, options));
  assert.throws(() => gatewayMetadata({ ...env, GITHUB_REF: 'refs/heads/feature' }, options));
  assert.throws(() => gatewayMetadata({ ...env, GITHUB_REF: 'refs/tags/v2.0.0' }, options));
});
test('PR metadata never enables publication or stable channels', () => {
  const prEnv = { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/12/merge' };
  const meta = gatewayMetadata(prEnv, options);
  assert.equal(meta.publish, false);
  assert.equal(meta.stableTag, '');
  assert.equal(publicationAllowed(meta, prEnv, sha), false);
});
test('publishing rejects stale master, moved release refs and identity mismatches', () => {
  const meta = gatewayMetadata(env, options);
  assert.equal(publicationAllowed(meta, env, sha), true);
  assert.equal(publicationAllowed(meta, env, 'b'.repeat(40)), false);
  assert.throws(() => publicationAllowed({ ...meta, commit: 'b'.repeat(40) }, env, sha));
  assert.throws(() => publicationAllowed({ ...meta, stableTag: 'latest' }, env, sha));
  assert.throws(() => publicationAllowed({ ...meta, image: 'ghcr.io/another/image' }, env, sha));
  assert.throws(() => publicationAllowed({ ...meta, version: '1.2.0' }, env, sha));
  const releaseEnv = { ...env, GITHUB_REF: 'refs/tags/v1.2.0' };
  assert.equal(publicationAllowed(gatewayMetadata(releaseEnv, options), releaseEnv, 'b'.repeat(40)), false);
});
test('publisher validates retained artifact identity on a failed-job rerun', () => {
  const meta = gatewayMetadata(env, options);
  const rerun = { ...env, GITHUB_RUN_ATTEMPT: '2', GATEWAY_ARTIFACT_ATTEMPT: '1' };
  assert.equal(publicationAllowed(meta, rerun, sha), true);
  for (const artifactAttempt of ['', '01', '2', '3']) {
    assert.throws(() => publicationAllowed(meta, { ...rerun, GATEWAY_ARTIFACT_ATTEMPT: artifactAttempt }, sha), /identity mismatch/);
  }
  assert.throws(() => publicationAllowed(gatewayMetadata({ ...env, GITHUB_RUN_ATTEMPT: '3' }, options),
    { ...rerun, GATEWAY_ARTIFACT_ATTEMPT: '3' }, sha), /identity mismatch/);
});

const digest = hex => `sha256:${hex.repeat(64)}`;
const remoteManifest = (manifestId, configId) => ({
  Descriptor: { digest: digest(manifestId) },
  SchemaV2Manifest: { config: { digest: digest(configId) } },
});
const checkedManifest = remoteManifest('1', 'a');
const conflictingManifest = remoteManifest('2', 'b');

function publisherFixture({ release = false, refs = [sha, sha] } = {}) {
  const publishEnv = release ? { ...env, GITHUB_REF: 'refs/tags/v1.2.0' } : env;
  const meta = gatewayMetadata(publishEnv, options);
  const immutable = `${meta.image}:${meta.immutableTag}`;
  const stable = `${meta.image}:${meta.stableTag}`;
  const remote = new Map();
  const writes = [];
  const tag = ['tag', 'gateway:checked', immutable];
  const push = ['push', immutable];
  const promote = ['buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', stable, `${meta.image}@${digest('1')}`];
  const docker = args => {
    if (args[0] === 'image') return JSON.stringify([{
      Id: digest('a'),
      Config: { Labels: { 'org.opencontainers.image.revision': meta.commit, 'org.opencontainers.image.version': meta.version,
        'org.opencontainers.image.source': `https://github.com/${publishEnv.GITHUB_REPOSITORY}` } },
    }]);
    if (args[0] === 'manifest') {
      assert.deepEqual(args.slice(0, 3), ['manifest', 'inspect', '--verbose']);
      const manifest = remote.get(args[3]);
      if (manifest instanceof Error) throw manifest;
      if (!manifest) throw Object.assign(new Error('inspect failed'), { stderr: 'manifest unknown\n' });
      return JSON.stringify(manifest);
    }
    writes.push(args);
    if (args[0] === 'tag') assert.deepEqual(args, tag);
    else if (args[0] === 'push') {
      assert.deepEqual(args, push);
      assert.equal(remote.has(immutable), false);
      remote.set(immutable, checkedManifest);
    } else {
      assert.deepEqual(args, promote);
      assert.equal(remote.get(immutable), checkedManifest);
      remote.set(stable, checkedManifest);
    }
  };
  const run = (dockerCommand = docker) => publishGatewayImage(meta, publishEnv, { docker: dockerCommand, readRef: async () => refs.shift() });
  return { immutable, stable, remote, writes, tag, push, promote, run, docker };
}

test('master publishes once, then promotes the existing manifest by exact digest', async () => {
  const fixture = publisherFixture();
  fixture.remote.set(fixture.stable, conflictingManifest);
  await fixture.run();
  assert.deepEqual(fixture.writes, [fixture.tag, fixture.push, fixture.promote]);
  assert.equal(fixture.remote.get(fixture.stable), checkedManifest);
});

test('a failed promotion can retry from the immutable upload without another push', async () => {
  const fixture = publisherFixture({ refs: [sha, sha, sha, sha, sha] });
  await assert.rejects(fixture.run(args => {
    if (args[0] === 'buildx') throw new Error('manifest blob unknown');
    return fixture.docker(args);
  }), /manifest blob unknown/);
  assert.deepEqual(fixture.writes, [fixture.tag, fixture.push]);
  await fixture.run();
  await fixture.run();
  assert.deepEqual(fixture.writes, [fixture.tag, fixture.push, fixture.promote]);
});

test('a changed live ref leaves the immutable upload without promotion', async () => {
  const fixture = publisherFixture({ refs: [sha, 'b'.repeat(40)] });
  await fixture.run();
  assert.deepEqual(fixture.writes, [fixture.tag, fixture.push]);
  assert.equal(fixture.remote.has(fixture.stable), false);
});

test('existing stable release tags are idempotent only at the exact immutable manifest', async () => {
  const fixture = publisherFixture({ release: true, refs: [sha, sha, sha] });
  fixture.remote.set(fixture.stable, conflictingManifest);
  await assert.rejects(fixture.run(), /Stable release tag already exists/);
  fixture.remote.set(fixture.immutable, checkedManifest);
  fixture.remote.set(fixture.stable, remoteManifest('2', 'a'));
  await assert.rejects(fixture.run(), /Stable release tag already exists/);
  fixture.remote.set(fixture.stable, checkedManifest);
  await fixture.run();
  assert.deepEqual(fixture.writes, []);
});

test('publisher fails closed on immutable-content conflicts and registry errors', async () => {
  const fixture = publisherFixture({ refs: [sha, sha] });
  fixture.remote.set(fixture.immutable, conflictingManifest);
  await assert.rejects(fixture.run(), /does not match the checked image/);
  fixture.remote.set(fixture.immutable, Object.assign(new Error('registry not found'), { stderr: 'registry not found' }));
  await assert.rejects(fixture.run(), /registry not found/);
  assert.deepEqual(fixture.writes, []);
});

test('live ref checks dereference annotated tags and reject API failures', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const responses = [{ object: { type: 'tag', url: 'https://api.github.com/tag' } }, { object: { type: 'commit', sha } }];
    globalThis.fetch = async () => ({ ok: true, json: async () => responses.shift() });
    assert.equal(await currentRefSha({ ...env, GITHUB_REF: 'refs/tags/v1.2.0', GITHUB_TOKEN: 'test' }), sha);
    globalThis.fetch = async () => ({ ok: false, status: 403 });
    await assert.rejects(currentRefSha(env), /403/);
  } finally { globalThis.fetch = originalFetch; }
});
test('workflow preserves read-only checks, exact action pins and separate gated publishing', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/gateway.yml', import.meta.url), 'utf8');
  for (const [, action] of workflow.matchAll(/uses:\s+([^\s]+)/g)) assert.match(action, /^[\w/-]+@[a-f0-9]{40}$/);
  assert.equal((workflow.match(/packages: write/g) ?? []).length, 1);
  assert.match(workflow, /needs: \[checks, image\]/);
  assert.match(workflow, /github.event_name != 'pull_request'/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /pull_request_target|secrets\.|git push|contents: write/);
  assert.match(workflow, /gateway-smoke\.mjs/);
  assert.match(workflow, /artifact_attempt: \$\{\{ steps\.meta\.outputs\.artifact_attempt \}\}/);
  assert.match(workflow, /name: gateway-\$\{\{ github\.run_id \}\}-\$\{\{ needs\.image\.outputs\.artifact_attempt \}\}/);
  assert.match(workflow, /GATEWAY_ARTIFACT_ATTEMPT: \$\{\{ needs\.image\.outputs\.artifact_attempt \}\}/);
});
test('container copies only built gateway/PWA and has pinned unprivileged runtime', async () => {
  const dockerfile = await readFile(new URL('../../apps/gateway/Dockerfile', import.meta.url), 'utf8');
  const ignore = await readFile(new URL('../../apps/gateway/Dockerfile.dockerignore', import.meta.url), 'utf8');
  assert.match(dockerfile, /FROM node:24\.22\.3-bookworm-slim@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /USER node/);
  assert.equal((dockerfile.match(/^COPY /gm) ?? []).length, 2);
  assert.match(dockerfile, /CMD \["node", "\/app\/server\.mjs"\]/);
  assert.match(dockerfile, /apps\/gateway\/dist\/server\.mjs/);
  assert.match(dockerfile, /apps\/pwa\/dist\//);
  assert.doesNotMatch(dockerfile, /ARG |DSH_GATEWAY_TOKEN|COPY \. /);
  assert.match(ignore, /^\*\*\n/);
  assert.doesNotMatch(ignore, /!.*(?:node_modules|\.env|runtime\/)/);
});
