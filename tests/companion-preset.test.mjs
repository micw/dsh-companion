import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import test from 'node:test';

import { loadUpstreamManifest } from '../runtime/dsh/scripts/manifest.mjs';

const execFileAsync = promisify(execFile);
const presetUrl = new URL('../packages/bundle/presets/dsh-companion.patch.yml', import.meta.url);

function rowIds(value) {
  return [...value.matchAll(/^-?\s*- id: ([^\n]+)$/gmu)].map(match => match[1]);
}

test('the Companion preset makes every divergence from the pinned DSH standard explicit', async () => {
  const manifest = await loadUpstreamManifest();
  const source = process.env.DSH_COMPANION_DSH_SOURCE
    ?? new URL('../../deepseek-harness', import.meta.url).pathname;
  const { stdout: standard } = await execFileAsync('git', [
    '-C', source,
    'show', `${manifest.upstream.commit}:packages/bundle/web-app/presets/standard.patch.yml`,
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  const companion = await readFile(presetUrl, 'utf8');
  const omittedStandardIds = new Set(['tool-subagent-fork', 'tool-ask-user', 'tool-schedule', 'tool-document', 'tool-cordis', 'tool-plugin-market']);
  const companionOnlyIds = new Set(['tool-session-title', 'tool-session-research', 'dsh-companion-session-control', 'tool-subagent-codex', 'tool-subagent-claude-code', 'tool-ralph']);
  const standardIds = rowIds(standard)
    .filter(id => !omittedStandardIds.has(id))
    .map(id => id === 'preset-standard' ? 'preset-dsh-companion' : id);
  assert.deepEqual(rowIds(companion).filter(id => !companionOnlyIds.has(id)), standardIds);
  assert.doesNotMatch(companion, /- id: tool-ask-user/u);
  assert.match(companion, /- id: tool-session-title\n\s+name: '@dsh-companion\/tool-session-title'/u);
  assert.match(companion, /id: dsh-companion/u);
  assert.match(companion, /When the user explicitly asks for a diagram, use a fenced mermaid block/u);
  assert.doesNotMatch(companion, /\{\{cwd\}\}/u, 'Working-directory context is owned by the canonical upstream contributor, not persona interpolation');
  assert.match(companion, /- id: agent-instructions\n\s+name: '@deepseek-ai\/dsh-agent-instructions'\n\s+config:\n\s+maxBytes: 65536/u);
  assert.doesNotMatch(companion, /tool-subagent-fork|subagent_fork|provider: fork/u);
});

test('the Companion preset keeps current delegation, workflow, Goals, and explicit Ralph behavior', async () => {
  const preset = await readFile(presetUrl, 'utf8');
  assert.match(preset, /- id: tool-subagent\n[\s\S]*?provider: spawn\n\s+toolName: subagent/u);
  assert.match(preset, /- id: command-goal\n\s+name: '@deepseek-ai\/dsh-command-goal'/u);
  assert.match(preset, /- id: tool-goal\n\s+name: '@deepseek-ai\/dsh-tool-goal'/u);
  assert.match(preset, /- id: workflow-ptc\n\s+name: '@deepseek-ai\/dsh-workflow-ptc'/u);
  assert.match(preset, /- id: tool-ralph\n\s+name: '@deepseek-ai\/dsh-tool-ralph'\n\s+config:/u);
});

test('the Companion preset explicitly grants its research tools access across Runtime workspaces', async () => {
  const preset = await readFile(presetUrl, 'utf8');
  const manifest = JSON.parse(await readFile(new URL('../packages/bundle/package.json', import.meta.url), 'utf8'));
  assert.match(preset, /- id: tool-session-research\n\s+name: '@dsh-companion\/tool-session-research'\n\s+config:\n\s+scope: all\n\s+allowCrossWorkspace: true/u);
  assert.doesNotMatch(preset, /@deepseek-ai\/dsh-tool-session-query/u);
  assert.equal(manifest.dependencies['@dsh-companion/tool-session-research'], 'workspace:*');
  assert.equal(manifest.dependencies['@dsh-companion/session-control'], 'workspace:*');
  assert.match(preset, /- id: dsh-companion-session-control\n\s+name: '@dsh-companion\/session-control'/u);
  assert.doesNotMatch(preset, /crossWorkspaceGrants|@deepseek-ai\/dsh-tool-session-control/u);
});

test('the Companion bundle selects its declarative preset and dedicated providers', async () => {
  const [patch, packageJson] = await Promise.all([
    readFile(new URL('../packages/bundle/cordis.patch.yml', import.meta.url), 'utf8'),
    readFile(new URL('../packages/bundle/package.json', import.meta.url), 'utf8').then(JSON.parse),
  ]);
  assert.match(patch, /- id: agent-preset-registry\n\s+config:\n\s+default: dsh-companion/u);
  assert.match(patch, /fallbacks:\n\s+standard: dsh-companion/u);
  for (const id of ['remote-connection', 'ui-cua', 'cua-runtime', 'tool-session-control']) {
    assert.ok(patch.includes(`- id: ${id}\n  disabled: true`));
  }
  assert.match(patch, /- id: llm-deepseek\n\s+disabled: true/u);
  assert.match(patch, /- id: llm-pi-ai\n\s+disabled: true/u);
  assert.match(patch, /- id: session-query-sqlite\n\s+disabled: true/u);
  assert.match(patch, /- id: workspace-changes\n\s+disabled: true/u);
  assert.match(patch, /- id: dsh-companion-session-search-provider\n\s+name: '@dsh-companion\/session-search-provider'/u);
  assert.equal(packageJson.dependencies['@dsh-companion/session-search-provider'], 'workspace:*');
  assert.match(patch, /- id: web\n\s+config:\n\s+searchProvider: dsh-companion-search\n\s+fetchProvider: http/u);
  assert.match(patch, /- id: web-search-deepseek\n\s+disabled: true/u);
  assert.match(patch, /- id: dsh-companion-web-search\n\s+name: '@dsh-companion\/web-search'/u);
  assert.equal(packageJson.dependencies['@dsh-companion/web-search'], 'workspace:*');
  assert.doesNotMatch(patch, /default: (?:standard|ptc|cordis)/u);
  assert.deepEqual(packageJson.dsh.bundle.patch, [
    './cordis.patch.yml',
    './presets/dsh-companion.patch.yml',
  ]);
});
