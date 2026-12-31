import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ReadonlyQueue, SessionInsights } from '../src/insights';
function fixture() { const dom = new JSDOM('<main></main>'); return dom.window.document.querySelector('main')!; }
const item = (id: string, text = 'Literal **text** <img src=x onerror=alert(1)>') => ({ id, text, sourceKind: 'user', placement: 'queued', images: [{ name: '<b>image</b>', url: 'https://secret.invalid' }] });
test('queue renders bounded literal text and attachment names without actions or requests', () => {
  const root = fixture(); const queue = new ReadonlyQueue(root); queue.update([item('a')]);
  assert.match(root.textContent!, /Literal \*\*text\*\* <img/); assert.match(root.textContent!, /<b>image<\/b>/);
  assert.equal(root.querySelector('img, b, button, input, a'), null); assert.doesNotMatch(root.innerHTML, /https:\/\/secret/);
  queue.update([item('a', 'x'.repeat(20000)), ...Array.from({length: 200}, (_, i) => item(`id-${i}`))]);
  assert.equal(root.querySelectorAll('li').length, 100); assert.ok(root.querySelector('li')!.textContent!.length < 17000);
});
test('queue identity survives snapshots, suppression and canonical removal', () => {
  const root = fixture(); const queue = new ReadonlyQueue(root); queue.update([item('a'), item('b')]);
  const a = root.querySelector('[data-item-id="a"]'); const b = root.querySelector('[data-item-id="b"]'); const node = a!.firstChild;
  queue.update([item('a'), item('b')]); assert.equal(a!.firstChild, node);
  queue.update([item('b'), item('a')]); assert.equal(root.querySelector('li'), b); assert.equal(root.querySelector('[data-item-id="a"]'), a);
  queue.update([item('b'), item('a')], new Set(['a'])); assert.equal(root.querySelector('[data-item-id="a"]'), null);
  queue.update([]); assert.equal(root.querySelector('section')!.hidden, true); assert.equal(root.querySelector('li'), null);
  queue.update([null, { id: 'x', sourceKind: 'bad' }]); assert.equal(root.querySelector('li'), null);
  queue.reset(); queue.dispose(); queue.update([item('a')]); assert.equal(root.children.length, 0);
});
test('insights uses canonical current selection, whitelist fields, no raw metadata or authority', () => {
  const root = fixture(); const insights = new SessionInsights(root);
  const event = (type: string, value: unknown) => insights.event({ type, args: [value] });
  event('modelCatalog', { default: { provider: 'wrong', model: 'default' }, secret: 'SECRET' });
  assert.doesNotMatch(root.textContent!, /wrong|SECRET/);
  event('modelSelection', { provider: 'p', model: '<img src=x>', reasoningEffort: 'high', token: 'SECRET' });
  event('permissionSelection', { currentValue: 'safe', options: [{ value: 'safe', name: 'Safe' }] });
  event('contextPressure', { pressureTokens: 123, contextWindow: 1000 });
  event('providerAccounts', [{ provider: 'p', status: 'ready', error: 'SECRET', value: { plan: {id:'pro'}, credits: { balance: '12' }, raw: 'SECRET' } }]);
  assert.match(root.textContent!, /p\/<img src=x> · Reasoning: high/); assert.match(root.textContent!, /Safe \(safe\)/);
  assert.match(root.textContent!, /projected: Unavailable/); assert.match(root.textContent!, /Plan: pro · Credits: 12/);
  assert.equal(root.querySelector('img, button, select, input'), null); assert.doesNotMatch(root.textContent!, /SECRET/);
  assert.equal(root.querySelector('summary')!.textContent, 'Session info'); assert.ok(root.querySelector('dl[aria-label]'));
  insights.reset(); assert.doesNotMatch(root.textContent!, /Safe|123|pro|Reasoning: high/); assert.equal(root.querySelectorAll('dd').length, 5);
  insights.dispose(); event('modelSelection', {provider:'p',model:'m'}); assert.equal(root.children.length, 0);
});
test('partially accounted turns alone keep session insights incomplete until a complete snapshot', () => {
  const root = fixture(); const insights = new SessionInsights(root);
  const amount = { currency: 'USD', nanos: 12000000 };
  const show = (coverage: unknown) => insights.event({ type: 'sessionCost', args: [{
    coverage, totals: [amount], breakdown: [{ ...amount, kind: 'virtual', calls: 2 }],
  }] });
  const coverage = { accountedTurns: 0, partiallyAccountedTurns: 1, unaccountedTurns: 0 };
  show(coverage);
  assert.match(root.textContent!, /Known subtotal: ≥USD 0\.012 known/);
  assert.match(root.textContent!, /Accounted turns: 0; partially accounted turns: 1; unaccounted turns: 0/);
  assert.match(root.textContent!, /virtual · 2 calls: USD 0\.012/);
  insights.reset(); show(coverage);
  assert.match(root.textContent!, /≥USD 0\.012 known/);
  show({ accountedTurns: 1, unaccountedTurns: 0 });
  assert.match(root.textContent!, /Total: USD 0\.012/);
  assert.doesNotMatch(root.textContent!, /known|partially accounted/);
  for (const invalid of [-1, -0, 0.1, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    show({ ...coverage, partiallyAccountedTurns: invalid });
    assert.doesNotMatch(root.textContent!, /USD|Total:/);
  }
});
test('cost keeps currencies and incomplete coverage explicit, malformed metadata never invents zero', () => {
  const root = fixture(); const insights = new SessionInsights(root);
  insights.event({ type: 'sessionCost', args: [{ totals: [{currency:'USD',nanos:12000000},{currency:'EUR',nanos:2000000000}], coverage:{accountedTurns:2,unaccountedTurns:1}, breakdown:[{kind:'estimated',currency:'USD',nanos:12000000}] }] });
  assert.match(root.textContent!, /Known subtotal: ≥USD 0\.012 known; ≥EUR 2 known/); assert.match(root.textContent!, /unaccounted turns: 1/);
  for (const type of ['modelSelection','permissionSelection','contextPressure','sessionCost','providerAccounts']) {
    for (const value of [null, [], 'SECRET', {unknownSecret:'SECRET',pressureTokens:NaN,totals:[{currency:'USD',nanos:Infinity}]}]) assert.doesNotThrow(() => insights.event({type,args:[value]}));
  }
  for (const value of [undefined,null,[],{type:'unknown',args:[{secret:'SECRET'}]}]) assert.doesNotThrow(() => insights.event(value));
  assert.doesNotMatch(root.textContent!, /SECRET|NaN|Infinity|USD 0|0 tokens/);
});
