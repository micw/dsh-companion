import { execFileSync } from 'node:child_process';
import { appendFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { channelForRef } from './build-metadata.mjs';
import { resolveVersion } from '../version.mjs';

export function gatewayMetadata(env, { exactTags = [], nearestTag = '', now = new Date() } = {}) {
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '')) throw new Error('Expected an exact commit SHA');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? '')) throw new Error('Invalid repository');
  const pullRequest = env.GITHUB_EVENT_NAME === 'pull_request';
  const { channel, releaseTag } = pullRequest ? { channel: 'check', releaseTag: '' } : channelForRef(env.GITHUB_REF);
  const buildId = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const version = resolveVersion(exactTags, nearestTag, buildId, {
    channel: channel === 'release' ? 'release' : 'master',
    ...(releaseTag ? { releaseTag } : {}),
  });
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
    if (!/^[1-9]\d*$/.test(env[key] ?? '')) throw new Error(`Invalid ${key}`);
  }
  const image = `ghcr.io/${env.GITHUB_REPOSITORY.toLowerCase()}-gateway`;
  const immutableTag = `build-${buildId}-${env.GITHUB_SHA}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  return { channel, releaseTag, buildId, version, image, commit: env.GITHUB_SHA, immutableTag,
    stableTag: channel === 'master' ? 'master' : channel === 'release' ? version : '',
    publish: !pullRequest && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) };
}

export function gitVersionInputs() {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const exactTags = git('tag', '--points-at', 'HEAD').split('\n').filter(Boolean);
  const releaseTags = git('tag', '--list', 'v*').split('\n').filter(tag => /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.0$/.test(tag));
  let nearestTag = '';
  if (releaseTags.length) {
    try { nearestTag = git('describe', '--tags', ...releaseTags.flatMap(tag => ['--match', tag]), '--abbrev=0'); }
    catch (error) { if (error.status !== 128) throw error; }
  }
  return { exactTags, nearestTag };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = gatewayMetadata(process.env, gitVersionInputs());
  if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
  await appendFile(process.env.GITHUB_OUTPUT, Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''));
  await writeFile('gateway-metadata.json', JSON.stringify(result));
}
