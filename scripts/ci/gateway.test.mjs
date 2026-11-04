import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gatewayMetadata } from './gateway-metadata.mjs';
import { publicationAllowed, currentRefSha } from './gateway-publish.mjs';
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
});
test('container copies only built gateway/PWA and has pinned unprivileged runtime', async () => {
  const dockerfile = await readFile(new URL('../../apps/gateway/Dockerfile', import.meta.url), 'utf8');
  const ignore = await readFile(new URL('../../apps/gateway/Dockerfile.dockerignore', import.meta.url), 'utf8');
  assert.match(dockerfile, /FROM node:24\.21\.0-bookworm-slim@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /USER node/);
  assert.equal((dockerfile.match(/^COPY /gm) ?? []).length, 2);
  assert.match(dockerfile, /CMD \["node", "\/app\/server\.mjs"\]/);
  assert.match(dockerfile, /apps\/gateway\/dist\/server\.mjs/);
  assert.match(dockerfile, /apps\/pwa\/dist\//);
  assert.doesNotMatch(dockerfile, /ARG |DSH_GATEWAY_TOKEN|COPY \. /);
  assert.match(ignore, /^\*\*\n/);
  assert.doesNotMatch(ignore, /!.*(?:node_modules|\.env|runtime\/)/);
});
