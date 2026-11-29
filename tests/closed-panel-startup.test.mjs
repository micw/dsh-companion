import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';

async function continuation(disposed, initialSubmission) {
  const source = await readFile(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('extension.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const matches = [];
  function visit(node) {
    if (ts.isArrowFunction(node) && node.parameters.length === 1
      && node.parameters[0].name.getText(tree) === 'connected'
      && node.body.getText(tree).includes("post(panel, { type: 'connected' })")) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.equal(matches.length, 1, 'exercise the actual editor connection continuation');
  const calls = { dispose: 0, cancelRender: 0, acknowledge: 0, posts: [], settings: 0, submits: 0 };
  const client = {
    dispose() { calls.dispose++; },
    providerSettings() { calls.settings++; return Promise.resolve({}); },
  };
  const connected = { client, cancelRender() { calls.cancelRender++; } };
  const context = vm.createContext({
    disposed, initialSubmission, client: undefined, cancelCurrentRender: undefined,
    acknowledge() { calls.acknowledge++; },
    post(_panel, message) { calls.posts.push(message.type); },
    panel: {},
    submitCurrent() { calls.submits++; return Promise.resolve(true); },
    console,
  });
  const code = ts.transpileModule(`globalThis.continueConnection = ${matches[0].getText(tree)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  vm.runInContext(code, context);
  return { context, calls, connected, client };
}

test('a connection finishing after panel disposal releases resources without submitting or publishing', async () => {
  const f = await continuation(false, { text: 'private draft', requestId: 'owned-test' });
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const result = pending.then(f.context.continueConnection);
  f.context.disposed = true;
  resolve(f.connected);
  assert.equal(await result, f.client);
  assert.equal(f.calls.cancelRender, 1);
  assert.equal(f.calls.dispose, 1);
  assert.equal(f.context.client, undefined);
  assert.equal(f.context.cancelCurrentRender, undefined);
  assert.equal(f.calls.acknowledge, 0);
  assert.equal(f.calls.settings, 0);
  assert.equal(f.calls.submits, 0);
  assert.deepEqual(f.calls.posts, []);
});

test('an open panel retains its client and performs normal readiness and initial submission', async () => {
  const f = await continuation(false, { text: 'private draft', requestId: 'owned-test' });
  assert.equal(f.context.continueConnection(f.connected), f.client);
  await Promise.resolve();
  assert.equal(f.context.client, f.client);
  assert.equal(f.context.cancelCurrentRender, f.connected.cancelRender);
  assert.equal(f.calls.cancelRender, 0);
  assert.equal(f.calls.dispose, 0);
  assert.equal(f.calls.acknowledge, 1);
  assert.equal(f.calls.settings, 1);
  assert.equal(f.calls.submits, 1);
  assert.deepEqual(f.calls.posts, ['connected', 'providerSettings']);
});
