import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ModelControls, parseCatalog, parseSelection, available } from '../src/models';
const catalog = { default: { provider: 'p', model: 'a' }, routableProviders: ['p'], failures: [], groups: [
  { id: 'p', name: '<img src=x onerror=alert(1)>', models: [{ id: 'a', name: 'A' }, { id: 'b', name: '<script>evil()</script>', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }, { id: 'disabled', name: 'Disabled', enabled: false }] },
  { id: 'offline', name: 'Offline', models: [{ id: 'x', name: 'X' }] },
] };
const canonical = { provider: 'p', model: 'a' };
function fixture(request: (v: unknown) => Promise<unknown> = async () => ({ accepted: true }), custom = false) {
  const doc = new JSDOM('<select id="model"></select><select id="effort"></select><button></button><p></p>', { url: 'https://example.test/' }).window.document;
  const model = doc.querySelector('#model') as HTMLSelectElement, effort = doc.querySelector('#effort') as HTMLSelectElement, apply = doc.querySelector('button')!, label = doc.querySelector('p')!;
  const host = { trigger: doc.createElement('button'), panel: doc.createElement('section'), choices: doc.createElement('div'), efforts: doc.createElement('div'), search: doc.createElement('input') };
  host.panel.append(host.search, host.choices, host.efforts); doc.body.append(host.trigger, host.panel);
  if (custom) host.panel.append(model, effort, apply, label);
  const ui = new ModelControls(model, effort, apply, label, request, custom ? host : undefined);
  const event = (type: string, value: unknown) => ui.event({ type, args: [value] });
  ui.connection(true, true); event('modelCatalog', catalog); event('reset', undefined); event('modelSelection', canonical);
  return { ui, event, model, effort, apply, label, doc, host, ready: () => event('remoteCapabilities', { modelSelection: true }), choose: () => { model.value = '1'; model.dispatchEvent(new doc.defaultView!.Event('change')); } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('bounded detached DTOs reject malformed values and drop unknown fields', () => {
  assert.throws(() => parseCatalog({ ...catalog, groups: 'bad' }));
  assert.throws(() => parseCatalog({ ...catalog, routableProviders: Array(513).fill('p') }));
  assert.throws(() => parseSelection({ provider: 'p', model: '\u0000' }));
  assert.throws(() => parseCatalog({ ...catalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A', reasoning: { efforts: [], defaultEffort: 'invalid' } }] }] }));
  assert.deepEqual(parseSelection({ ...canonical, secret: 'discard' }), canonical);
  assert.equal('default' in parseCatalog(catalog), false);
});
test('old runtimes stay disabled; catalog before reset retained; labels are text only', () => {
  const f = fixture(); assert.equal(f.model.disabled, true); assert.match(f.label.textContent!, /Runtime update required/);
  f.ready(); assert.equal(f.model.disabled, false); assert.equal(f.model.options.length, 4);
  assert.equal(f.doc.querySelector('img,script'), null); assert.match(f.model.textContent!, /<script>/);
  assert.equal(f.model.options[2].disabled, true); assert.equal(f.model.options[3].disabled, true);
  f.event('remoteCapabilities', { modelSelection: 'true' }); assert.equal(f.model.disabled, true);
});
test('unavailable canonical route does not prevent choosing another enabled route', () => {
  const f = fixture(); f.ready(); f.event('modelSelection', { provider: 'p', model: 'disabled' });
  assert.match(f.label.textContent!, /Selection unavailable/); assert.equal(f.model.disabled, false);
  f.choose(); assert.equal(f.apply.disabled, false);
  assert.equal(available(parseCatalog(catalog), { provider: 'offline', model: 'x' }), false);
  assert.equal(available(parseCatalog(catalog), { provider: 'p', model: 'b', reasoningEffort: 'unknown' }), false);
});
test('running, compacting, disconnected and no channel lock controls', () => {
  const f = fixture(); f.ready(); f.choose();
  for (const type of ['running', 'compacting']) { f.event(type, true); assert.equal(f.apply.disabled, true); f.event(type, false); assert.equal(f.apply.disabled, false); }
  f.ui.connection(false, true); assert.equal(f.model.disabled, true);
  f.ui.connection(true, false); assert.equal(f.model.disabled, true);
});
test('only Apply mutates; ack alone cannot invent canonical; effort default omitted', async () => {
  const calls: unknown[] = []; const f = fixture(async v => { calls.push(v); return { accepted: true }; });
  f.ready(); f.choose(); assert.equal(calls.length, 0); assert.equal(f.effort.value, ''); assert.match(f.effort.options[0].text, /High \(default\)/);
  f.apply.click(); f.apply.click(); await tick(); assert.deepEqual(calls, [{ provider: 'p', model: 'b' }]);
  assert.equal(f.apply.disabled, true); assert.match(f.label.textContent!, /Waiting for runtime acceptance/);
  f.event('modelSelection', { provider: 'p', model: 'b' }); assert.match(f.label.textContent!, /Current:.*evil/); assert.equal(f.model.disabled, false);
  f.effort.value = 'high'; f.effort.dispatchEvent(new f.doc.defaultView!.Event('change')); f.apply.click(); await tick();
  assert.deepEqual(calls[1], { provider: 'p', model: 'b', reasoningEffort: 'high' });
});
test('canonical before ack waits for acceptance; stale rejection after switch is ignored', async () => {
  let resolve!: (v: unknown) => void, reject!: (e: Error) => void;
  const f = fixture(() => new Promise((yes, no) => { resolve = yes; reject = no; })); f.ready(); f.choose(); f.apply.click();
  f.event('modelSelection', { provider: 'p', model: 'b' }); assert.match(f.label.textContent!, /Waiting/);
  resolve({ accepted: true }); await tick(); assert.equal(f.model.disabled, false);
  f.effort.value = 'high'; f.effort.dispatchEvent(new f.doc.defaultView!.Event('change')); f.apply.click();
  f.ui.reset(); f.event('modelCatalog', catalog); f.event('modelSelection', canonical); f.ready();
  reject(new Error('Old channel')); await tick(); assert.equal(f.model.disabled, false); assert.doesNotMatch(f.label.textContent!, /indeterminate/);
});
test('unknown acknowledgments and errors lock mutation but continue canonical metadata', async () => {
  for (const request of [async () => ({}), async () => { throw new Error('failure'); }]) {
    const f = fixture(request); f.ready(); f.choose(); f.apply.click(); await tick();
    assert.match(f.label.textContent!, /indeterminate.*Refresh/); assert.equal(f.model.disabled, true);
    f.event('modelSelection', { provider: 'p', model: 'b' }); assert.equal(f.model.value, '1'); assert.equal(f.model.disabled, true);
  }
});
test('restore, reset, reconnect and fresh reload never mutate or persist a model', () => {
  let calls = 0; const f = fixture(async () => { calls++; return { accepted: true }; }); f.ready(); f.choose();
  f.event('reset', undefined); f.event('modelSelection', canonical); f.ui.reset(); f.ui.connection(false, false);
  f.event('modelCatalog', catalog); f.event('modelSelection', canonical); f.ui.connection(true, true); f.ready();
  fixture(async () => { calls++; return { accepted: true }; }).ready(); assert.equal(calls, 0);
  assert.equal(f.doc.defaultView!.localStorage.length, 0);
});

test('custom picker projects literal grouped options, filtering, effort and explicit drafts', async () => {
  const calls: unknown[] = []; const f = fixture(async v => { calls.push(v); return { accepted: true }; }, true);
  assert.equal(f.host.trigger.disabled, true); assert.match(f.host.trigger.title, /Runtime update required/);
  f.ready(); f.host.trigger.click(); assert.equal(f.host.panel.hidden, false);
  const buttons = () => Array.from(f.host.choices.querySelectorAll('button'));
  assert.equal(buttons().length, 4); assert.equal(buttons()[2].disabled, true); assert.equal(buttons()[3].disabled, true);
  assert.equal(f.doc.querySelector('script,img'), null);
  buttons()[1].click(); assert.equal(calls.length, 0); assert.match(f.host.trigger.textContent!, / \/ A$/);
  assert.match(f.host.panel.textContent!, /Draft selection/);
  f.host.efforts.querySelectorAll('button')[1].click(); assert.equal(f.effort.value, 'high');
  f.host.search.value = 'OFFLINE'; f.host.search.dispatchEvent(new f.doc.defaultView!.Event('input'));
  assert.equal(buttons().length, 1); assert.equal(buttons()[0].textContent, 'X'); assert.equal(buttons()[0].disabled, true);
  f.apply.click(); await tick(); assert.deepEqual(calls, [{ provider: 'p', model: 'b', reasoningEffort: 'high' }]);
  assert.equal(f.host.panel.hidden, false); assert.match(f.host.trigger.textContent!, / \/ A$/);
  f.event('modelSelection', { provider: 'p', model: 'b', reasoningEffort: 'high' });
  assert.equal(f.host.panel.hidden, true); assert.equal(f.doc.activeElement, f.host.trigger); assert.match(f.host.trigger.title, /High/);
});
test('custom keyboard scope, escape, outside click, reset and live locks', () => {
  const f = fixture(undefined, true); f.ready(); f.host.trigger.click();
  let buttons = f.host.choices.querySelectorAll('button'); buttons[0].focus();
  buttons[0].dispatchEvent(new f.doc.defaultView!.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(f.doc.activeElement, buttons[1]);
  f.host.search.focus(); f.host.search.dispatchEvent(new f.doc.defaultView!.KeyboardEvent('keydown', { key: 'End', bubbles: true })); assert.equal(f.doc.activeElement, f.host.search);
  f.event('running', true); assert.equal(f.host.panel.hidden, false); assert.equal(f.host.trigger.disabled, true);
  buttons = f.host.choices.querySelectorAll('button'); assert.ok(Array.from(buttons).every(b => b.disabled));
  f.doc.body.click(); assert.equal(f.host.panel.hidden, true);
  f.event('running', false); f.host.trigger.click();
  f.host.search.dispatchEvent(new f.doc.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(f.host.panel.hidden, true); assert.equal(f.doc.activeElement, f.host.trigger);
  f.host.trigger.click(); f.ui.reset(); assert.equal(f.host.panel.hidden, true);
});
test('custom unknown result remains visible and stale callbacks cannot close a new picker', async () => {
  let resolve!: (v: unknown) => void;
  const f = fixture(() => new Promise(yes => { resolve = yes; }), true); f.ready(); f.host.trigger.click();
  f.host.choices.querySelectorAll('button')[1].click(); f.apply.click();
  f.ui.reset(); f.event('modelCatalog', catalog); f.event('modelSelection', canonical); f.ready(); f.host.trigger.click();
  resolve({ accepted: true }); await tick(); assert.equal(f.host.panel.hidden, false);
  const bad = fixture(async () => ({}), true); bad.ready(); bad.host.trigger.click(); bad.host.choices.querySelectorAll('button')[1].click(); bad.apply.click(); await tick();
  assert.equal(bad.host.panel.hidden, false); assert.match(bad.label.textContent!, /indeterminate/);
});

const configurable = {
  id: 'a', name: 'A', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
  options: [
    { id: 'mode', name: 'Mode', defaultValue: 'standard', values: [{ id: 'standard', name: 'Standard' }, { id: 'fast', name: '<b>Fast</b>' }] },
    { id: 'format', name: 'Format', defaultValue: 'text', values: [{ id: 'text', name: 'Text' }, { id: 'json', name: 'JSON' }, { id: 'xml', name: 'XML' }] },
  ],
  optionSelections: [
    { model: 'a', values: { mode: 'standard', format: 'text' } },
    { model: 'a:fast', values: { mode: 'fast', format: 'text' } },
    { model: 'a:fast:json', values: { mode: 'fast', format: 'json' } },
  ],
};
const optionCatalog = (model: unknown) => ({ ...catalog, groups: [{ id: 'p', name: 'Provider', models: [model] }] });

test('option metadata must describe unique, complete, valid combinations including defaults', () => {
  const data = parseCatalog(optionCatalog(configurable));
  assert.ok(available(data, { provider: 'p', model: 'a:fast:json', reasoningEffort: 'high' }));
  assert.ok(!available(data, { provider: 'p', model: 'a:unknown' }));
  for (const optionSelections of [
    undefined,
    configurable.optionSelections.slice(1),
    [...configurable.optionSelections, { model: 'other', values: { mode: 'fast', format: 'json' } }],
    [...configurable.optionSelections, { model: 'a:fast', values: { mode: 'standard', format: 'json' } }],
    [...configurable.optionSelections, { model: 'bad', values: { mode: 'standard', format: 'bogus' } }],
    [...configurable.optionSelections, { model: 'extra', values: { mode: 'standard', format: 'json', extra: 'unknown' } }],
    [...configurable.optionSelections, { model: 'missing', values: { mode: 'standard' } }],
  ]) assert.throws(() => parseCatalog(optionCatalog({ ...configurable, optionSelections })));
});

const preference = { model: 'a:fast:json', reasoningEffort: 'high' };
const remembered = { ...catalog, groups: [
  { id: 'p', name: 'Provider', models: [{ ...configurable, preference }] },
  { id: 'q', name: 'Other', models: [{ ...configurable, preference }] },
], routableProviders: ['p', 'q'] };

test('preferences are detached and limited to exact routes and supported efforts of their own model', () => {
  const raw = { ...preference, provider: 'untrusted' };
  const parsed = parseCatalog(optionCatalog({ ...configurable, preference: raw }));
  raw.model = 'changed';
  assert.deepEqual(parsed.groups[0].models[0].preference, preference);
  for (const invalid of [null, [], {}, { model: 'other' }, { model: 'a:unknown' }, { model: 'a', reasoningEffort: 'unknown' }, { model: 'a', reasoningEffort: 1 }]) {
    assert.throws(() => parseCatalog(optionCatalog({ ...configurable, preference: invalid })));
  }
  assert.throws(() => parseCatalog(optionCatalog({ id: 'a', name: 'A', preference })));
  assert.throws(() => parseCatalog(optionCatalog({ id: 'a', name: 'A', preference: { model: 'a', reasoningEffort: 'high' } })));
  const f = fixture(); f.ready(); f.event('modelCatalog', optionCatalog({ ...configurable, preference: { model: 'bad' } }));
  assert.equal(f.model.disabled, true); assert.match(f.label.textContent!, /Invalid model metadata/);
});

test('remembered modifiers seed other rows while canonical selection wins on restore and reselection', async () => {
  const calls: unknown[] = [];
  const f = fixture(async v => { calls.push(v); return { accepted: true }; }, true);
  f.ui.reset(); f.event('modelCatalog', remembered); f.event('modelSelection', { ...canonical, model: 'a:fast' }); f.ready();
  f.host.trigger.click();
  const rows = () => f.host.choices.querySelectorAll('button');
  const format = () => f.host.panel.querySelector('[aria-label=Format] [aria-pressed=true]')?.textContent;
  assert.equal(rows()[0].textContent, 'A · <b>Fast</b>');
  assert.equal(rows()[1].textContent, 'A · High · <b>Fast</b> · JSON');
  assert.equal(f.host.panel.querySelector('b'), null);
  rows()[1].click(); assert.equal(f.effort.value, 'high'); assert.equal(format(), 'JSON');
  assert.equal(f.host.trigger.textContent, 'Provider / A · <b>Fast</b>');
  rows()[0].click(); assert.equal(f.effort.value, ''); assert.equal(format(), 'Text'); assert.equal(f.apply.disabled, true);
  rows()[1].click(); assert.deepEqual(calls, []); f.apply.click(); await tick();
  const selected = { provider: 'q', ...preference };
  assert.deepEqual(calls, [selected]);
  f.event('modelSelection', selected); assert.equal(f.host.trigger.textContent, 'Other / A · High · <b>Fast</b> · JSON');
  assert.equal(f.doc.defaultView!.localStorage.length, 0);
});

test('reset edits only the draft; default Apply omits effort and survives catalog refresh while pending', async () => {
  const calls: unknown[] = [];
  const f = fixture(async v => { calls.push(v); return { accepted: true }; }, true);
  f.ready(); f.event('modelCatalog', remembered); f.host.trigger.click();
  const reset = Array.from(f.host.panel.querySelectorAll('button')).find(b => b.textContent === 'Reset to defaults')!;
  assert.equal(reset.disabled, true);
  f.host.choices.querySelectorAll('button')[1].click();
  f.event('running', true); assert.equal(reset.disabled, true); f.event('running', false);
  reset.click(); assert.equal(f.effort.value, ''); assert.equal(reset.disabled, true);
  assert.equal(f.host.panel.querySelector('[aria-label=Mode] [aria-pressed=true]')?.textContent, 'Standard');
  assert.equal(f.host.trigger.textContent, 'Provider / A'); assert.deepEqual(calls, []);
  f.apply.click(); await tick();
  const selected = { provider: 'q', model: 'a' };
  assert.deepEqual(calls, [selected]);
  f.event('modelCatalog', remembered);
  assert.equal(f.model.value, '1'); assert.equal(f.effort.value, ''); assert.equal(f.model.disabled, true);
  assert.match(f.label.textContent!, /Waiting/); assert.equal(f.host.panel.hidden, false);
  f.event('modelSelection', selected); assert.equal(f.host.panel.hidden, true);
  assert.equal(f.host.trigger.textContent, 'Other / A'); assert.equal(f.apply.disabled, true);
});

test('generic model options compose with reasoning, submit only the existing model ID and restore from canonical state', async () => {
  const calls: unknown[] = [];
  const f = fixture(async v => { calls.push(v); return { accepted: true }; }, true);
  f.ready(); f.event('modelCatalog', optionCatalog(configurable)); f.host.trigger.click();
  const group = (name: string) => Array.from(f.host.panel.querySelectorAll<HTMLButtonElement>(`[role=group][aria-label="${name}"] button`));
  const selected = (name: string) => group(name).find(b => b.getAttribute('aria-pressed') === 'true')?.textContent;
  assert.equal(f.host.trigger.textContent, 'Provider / A');
  assert.equal(f.host.choices.querySelectorAll('button').length, 1);
  assert.equal(selected('Mode'), 'Standard'); assert.equal(selected('Format'), 'Text');
  assert.equal(group('Format')[2].disabled, true);
  assert.equal(f.host.panel.querySelector('b'), null);
  group('Format')[1].focus(); group('Format')[1].click(); // JSON requires Fast in this catalog.
  assert.equal(selected('Mode'), '<b>Fast</b>'); assert.equal(selected('Format'), 'JSON');
  assert.equal(f.doc.activeElement, group('Format')[1]);
  f.host.efforts.querySelectorAll('button')[2].click();
  assert.deepEqual(calls, []); assert.equal(f.host.trigger.textContent, 'Provider / A');
  f.apply.click(); await tick();
  const selection = { provider: 'p', model: 'a:fast:json', reasoningEffort: 'high' };
  assert.deepEqual(calls, [selection]); assert.equal(f.host.panel.hidden, false);
  f.event('modelSelection', selection);
  assert.equal(f.host.panel.hidden, true); assert.equal(f.host.trigger.textContent, 'Provider / A · High · <b>Fast</b> · JSON');
  assert.match(f.label.textContent!, /Format: JSON/); assert.equal(f.apply.disabled, true);

  f.ui.reset(); f.event('modelSelection', { ...selection, reasoningEffort: 'low' });
  f.event('modelCatalog', optionCatalog(configurable)); f.ready();
  assert.equal(f.host.trigger.textContent, 'Provider / A · <b>Fast</b> · JSON');
  assert.equal(selected('Mode'), '<b>Fast</b>'); assert.equal(selected('Format'), 'JSON');
  assert.equal(f.effort.value, 'low'); assert.equal(f.apply.disabled, true); assert.deepEqual(calls, [selection]);
  f.host.trigger.click(); f.event('running', true); assert.ok(group('Mode').every(b => b.disabled));
});
