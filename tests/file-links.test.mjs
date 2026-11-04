import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { isOpenFileMessage, resolveLocalFilePath, uriForLocalFile } from '../vscode/out/fileLinks.js';

test('actual Session opener uses native editors for plain links and text selection only for line links', async () => {
  const source = await readFile(new URL('../vscode/out/extension.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function openSessionFile(');
  const end = source.indexOf('\nasync function copySessionId(', start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const uri = { scheme: 'vscode-remote', authority: 'ssh-remote+host', fsPath: '/work' };
  const vscode = {
    commands: { executeCommand: async (...args) => calls.push(['command', ...args]) },
    env: { clipboard: { writeText: async text => calls.push(['copy', text]) } },
    workspace: { workspaceFolders: [{ uri }], openTextDocument: async target => {
      calls.push(['text', target]);
      return { lineCount: 3, validatePosition: pos => pos, lineAt: () => ({ text: 'abc' }) };
    } },
    Uri: { joinPath: (root, relative) => ({ ...root, fsPath: `${root.fsPath}/${relative}` }), file: fsPath => ({ fsPath }) },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    ViewColumn: { Beside: 2 }, TextEditorRevealType: { InCenterIfOutsideViewport: 1 },
    window: { showErrorMessage: async text => { throw new Error(text); }, showTextDocument: async (_document, options) => {
      calls.push(['showText', options]); return { revealRange: () => {} };
    } },
  };
  const context = vm.createContext({ vscode, fileLinks_1: { resolveLocalFilePath, uriForLocalFile } });
  vm.runInContext(`${source.slice(start, end)}; globalThis.open = openSessionFile;`, context);
  for (const extension of ['png', 'pdf', 'unknown']) {
    calls.length = 0;
    await context.open(Promise.resolve({}), () => '/work', { type: 'openFile', path: `image.${extension}`, action: 'openBeside' });
    assert.equal(calls.length, 1); assert.equal(calls[0][0], 'command'); assert.equal(calls[0][1], 'vscode.open');
    assert.equal(calls[0][2].authority, 'ssh-remote+host'); assert.equal(calls[0][3].viewColumn, 2);
    assert.equal(calls[0][3].preview, true);
  }
  calls.length = 0;
  await context.open(Promise.resolve({}), () => '/work', { type: 'openFile', path: 'image.png', action: 'copyPath' });
  assert.deepEqual(calls, [['copy', '/work/image.png']]);
  calls.length = 0;
  await context.open(Promise.resolve({}), () => '/work', { type: 'openFile', path: 'text.ts', line: 2, endLine: 3 });
  assert.equal(calls[0][0], 'text'); assert.equal(calls[1][0], 'showText');
  assert.equal(calls[1][1].selection.start.line, 1); assert.equal(calls[1][1].selection.end.line, 2);
});

test('Webview file requests admit clicked local paths and reject URI schemes and invalid lines', () => {
  assert.equal(isOpenFileMessage({ type: 'openFile', path: '/etc/hosts', line: 2 }), true);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/01_leds', line: 117, endLine: 122 }), true);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/01_leds', line: 117, endLine: 122, action: 'openBeside' }), true);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: '../other/file.ts', action: 'copyPath' }), true);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: '../other/file.ts' }), true);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'command:workbench.action.files.openFile' }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'https://example.com/a' }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/a.ts', line: 0 }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/a.ts', line: '1' }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/a.ts', endLine: 12 }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/a.ts', line: 12, endLine: 11 }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/a.ts', action: 'executeCommand' }), false);
  assert.equal(isOpenFileMessage({ type: 'openFile', path: 'src/\u0000a.ts' }), false);
});

test('file paths resolve against the DSH Session directory, including outside the workspace', () => {
  assert.equal(resolveLocalFilePath('src/a.ts', '/home/user/project'), '/home/user/project/src/a.ts');
  assert.equal(resolveLocalFilePath('../other/a.ts', '/home/user/project'), '/home/user/other/a.ts');
  assert.equal(resolveLocalFilePath('/etc/hosts', '/home/user/project'), '/etc/hosts');
  assert.equal(resolveLocalFilePath('src/a.ts', undefined), undefined);
});

test('workspace files keep the deepest matching Remote-SSH authority; outside files remain local host paths', () => {
  const roots = [
    { scheme: 'vscode-remote', authority: 'ssh-remote+server', fsPath: '/work' },
    { scheme: 'vscode-remote', authority: 'ssh-remote+server', fsPath: '/work/project' },
  ];
  const join = (root, relative) => ({ ...root, fsPath: `${root.fsPath}/${relative}` });
  const local = fsPath => ({ scheme: 'file', authority: '', fsPath });
  assert.deepEqual(uriForLocalFile('/work/project/src/app.ts', roots, join, local),
    { scheme: 'vscode-remote', authority: 'ssh-remote+server', fsPath: '/work/project/src/app.ts' });
  assert.deepEqual(uriForLocalFile('/etc/hosts', roots, join, local), local('/etc/hosts'));
});
