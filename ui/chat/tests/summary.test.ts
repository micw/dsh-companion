import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { decodeTranscriptEvent } from '../src/contracts';
import { renderTurnSummary, updateTurnSummary } from '../src/summary';
function fixture(summary: unknown) {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
  const root = renderTurnSummary(dom.window.document, summary);
  dom.window.document.querySelector('main')!.append(root);
  return { root, dom, button: (key: string) => root.querySelector<HTMLButtonElement>(`[data-stat="${key}"] button`)!, panel: (key: string) => root.querySelector<HTMLElement>(`[data-stat="${key}"] .stat-panel`)! };
}
const summary = { completedAt: 1700000000000, runMs: 2100, ttftMs: 123, tokensPerSecond: 12.345, usage: { totalTokens: 125000, uncachedInputTokens: 50000, cacheReadTokens: 50000, outputTokens: 25000, cacheWriteTokens: 0, reasoningTokens: 100, routes: ['provider/model'] } };
test('independent accessible controls and Escape restores only the owning trigger', () => {
  const f = fixture(summary);
  assert.ok(f.root.classList.contains('turn-summary-footer'));
  assert.ok(f.root.classList.contains('turn-footer'));
  for (const key of ['usage', 'timing']) {
    assert.equal(f.button(key).getAttribute('aria-controls'), f.panel(key).id);
    assert.equal(f.panel(key).hidden, true); f.button(key).click();
    assert.equal(f.button(key).getAttribute('aria-expanded'), 'true');
  }
  f.panel('usage').dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(f.panel('usage').hidden, true); assert.equal(f.panel('timing').hidden, false);
  assert.equal(f.dom.window.document.activeElement, f.button('usage'));
  assert.ok(f.root.querySelector('time[datetime]'));
});
test('usage exposes full numbers, route names, cache hit and actual timing measurements', () => {
  const f = fixture(summary);
  assert.match(f.panel('usage').textContent!, /125,000 tok/);
  assert.match(f.panel('usage').textContent!, /provider\/model/);
  assert.match(f.panel('usage').textContent!, /50\.0%/);
  assert.match(f.panel('timing').textContent!, /TTFT0\.1s/);
  assert.match(f.panel('timing').textContent!, /Duration2\.1s/);
  assert.match(f.panel('timing').textContent!, /Speed12\.3 tok\/s/);
});
test('known subtotal keeps currencies separate and includes estimated virtual reported details', () => {
  const f = fixture({ ...summary, cost: {
    totals: [{currency: 'USD', nanos: 12000000}, {currency: 'EUR', nanos: 2000000000}],
    coverage: { accountedTurns: 2, unaccountedTurns: 1 },
    breakdown: ['estimated', 'virtual', 'reported'].map(kind => ({kind, currency:'USD', nanos:4000000,calls:1})),
    details: [{scope:'call',kind:'estimated',currency:'USD',nanos:12000000,calls:2,routes:['provider/model'],sources:['public-rate'],tariffVersions:['v1'],components:{inputNanos:10000000,cacheReadNanos:2000000}}],
  }});
  assert.match(f.button('cost').textContent!, /2 currencies · known subtotal/);
  for (const text of ['Known subtotal (USD)', 'Known subtotal (EUR)', 'Unaccounted turns1', 'Estimated', 'Virtual', 'Reported', 'Model call', 'public-rate', 'v1', 'Cache read']) assert.ok(f.panel('cost').textContent!.includes(text), text);
  assert.doesNotMatch(f.panel('cost').textContent!, /Complete turn snapshot|Cache write|Output/);
});
test('partial call coverage survives restore and live updates without labeling a subtotal as exact', () => {
  const amount = { currency: 'USD', nanos: 12999999 };
  const cost = { totals: [amount], breakdown: [{ ...amount, kind: 'estimated', calls: 2 }] };
  const partial = { ...cost, callCoverage: { accountedCalls: 2, unaccountedCalls: 3 } };
  const decode = (value: unknown) => decodeTranscriptEvent({ type: 'process', args: [{ type: 'turn-summary', turn: 1, summary: { cost: value } }] });
  assert.ok(decode(partial));
  const f = fixture({ cost: partial });
  assert.equal(f.button('cost').textContent, '≥$0.012 known');
  assert.match(f.panel('cost').textContent!, /Known subtotal \(USD\)≥\$0\.012999999 knownAccounted calls2Unaccounted calls3Estimated · 2 calls/);
  assert.doesNotMatch(f.panel('cost').textContent!, /Total \(/);
  f.button('cost').click(); updateTurnSummary(f.root, { cost });
  assert.equal(f.button('cost').textContent, '~$0.013');
  assert.equal(f.panel('cost').hidden, false);
  assert.match(f.panel('cost').textContent!, /Total \(USD\)/);
  assert.doesNotMatch(f.panel('cost').textContent!, /known|Unaccounted/);
  for (const invalid of [null, {}, { accountedCalls: 2 }, ...[-1, -0, 0, '1', 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1].map(unaccountedCalls => ({ accountedCalls: 2, unaccountedCalls }))]) {
    const malformed = { ...cost, callCoverage: invalid };
    assert.throws(() => decode(malformed), /Invalid process event/);
    updateTurnSummary(f.root, { cost: malformed }); assert.equal(f.button('cost'), null);
  }
  assert.throws(() => decode({ ...partial, coverage: { accountedTurns: 1, unaccountedTurns: 0 } }));
});
test('low cost compact labels use three decimals while details retain exact small cost', () => {
  const f = fixture({cost:{totals:[{currency:'USD',nanos:1234}],breakdown:[{kind:'estimated',currency:'USD',nanos:1234,calls:1}]}});
  assert.equal(f.button('cost').textContent,'~$0.000');
  assert.match(f.panel('cost').textContent!, /0\.000001234/);
  const virtual = fixture({cost:{totals:[{currency:'USD',nanos:12000000}],breakdown:[{kind:'virtual',currency:'USD',nanos:12000000,calls:1}]}});
  assert.match(virtual.button('cost').textContent!, /\$0\.012 equivalent/);
});
test('malformed and partial summaries never invent values or render arbitrary source payloads', () => {
  for (const value of [null, [], {completedAt:1e100,runMs:Infinity,ttftMs:-1,tokensPerSecond:NaN,cost:{totals:[{currency:'<img>',nanos:12}]}}, {usage:{routes:['<img src=x onerror=alert(1)>'],rawSource:'SECRET',totalTokens:'12'}}]) {
    const f=fixture(value); assert.equal(f.root.querySelector('img'),null); assert.equal(f.button('cost'),null);
    assert.doesNotMatch(f.root.textContent!, /SECRET|NaN|Infinity|0 tok|0 ms/);
  }
  const f=fixture({usage:{routes:['<img src=x>']},cost:{details:[{kind:'reported',currency:'USD',nanos:0,calls:0,sources:['<b>literal</b>'],scope:'call',rawSource:{secret:'SECRET'}}]}});
  assert.ok(f.root.textContent!.includes('<img src=x>')); assert.ok(f.root.textContent!.includes('<b>literal</b>'));
  assert.equal(f.root.querySelector('b'),null); assert.doesNotMatch(f.root.textContent!, /SECRET|Uncached input|Output|Complete turn snapshot/);
});
test('updates retain disclosure and focus without touching adjacent host action', () => {
  const f=fixture(summary); const fork=f.dom.window.document.createElement('button'); fork.textContent='Fork'; f.root.after(fork);
  const ids = ['usage', 'timing'].map(key => f.panel(key).id);
  f.button('usage').click(); f.button('timing').click(); f.button('timing').focus();
  assert.equal(updateTurnSummary(f.root,{...summary,runMs:3000}),f.root);
  assert.equal(f.panel('usage').hidden,false); assert.equal(f.panel('timing').hidden,false);
  assert.equal(f.dom.window.document.activeElement,f.button('timing')); assert.equal(f.root.nextElementSibling,fork);
  assert.match(f.button('timing').textContent!, /3\.0s/);
  assert.deepEqual(['usage', 'timing'].map(key => f.panel(key).id), ids);
});

test('reference footer uses compact labels, original SVG icons and a 24-hour completion clock', () => {
  for (const [total, label] of [[520000, '520K'], [1430727, '1.4M'], [999, '999']] as const) {
    const f = fixture({...summary, usage: {...summary.usage, totalTokens: total}, runMs: 19000});
    assert.equal(f.button('usage').textContent, `Usage ${label} tok`);
    assert.equal(f.button('timing').textContent, 'Ran for 19s');
    assert.equal(f.button('usage').querySelector('svg.stat-icon path')?.getAttribute('d')?.startsWith('M2.5 3.5'), true);
    assert.equal(f.button('timing').querySelector('svg.stat-icon circle')?.getAttribute('r'), '6');
    assert.equal(f.button('usage').querySelector('svg')?.getAttribute('aria-hidden'), 'true');
    assert.equal(f.panel('usage').querySelector('.stat-title strong')?.textContent, `${total.toLocaleString('en-US')} tok`);
    const clock = f.root.querySelector('time')!;
    assert.match(clock.textContent!, /^\d{2}:\d{2}$/);
    assert.ok(clock.title.includes(new Date(summary.completedAt).toISOString()));
  }
  assert.equal(fixture({...summary, runMs:80099}).button('timing').textContent, 'Ran for 1m 20s');
  for (const value of [undefined, null, [], 'usage']) assert.equal(fixture({usage:value}).button('usage'), null);
});
test('outside clicks dismiss independent disclosures and removal releases document listeners', async () => {
  const f = fixture(summary);
  f.button('usage').click(); f.button('timing').click();
  f.panel('usage').click(); assert.equal(f.panel('timing').hidden, false);
  f.dom.window.document.body.click();
  assert.equal(f.panel('usage').hidden, true); assert.equal(f.panel('timing').hidden, true);
  const document = f.dom.window.document;
  let removed = 0;
  const original = document.removeEventListener.bind(document);
  document.removeEventListener = ((...args: Parameters<Document['removeEventListener']>) => {
    if (args[0] === 'click') removed++;
    original(...args);
  }) as Document['removeEventListener'];
  f.button('usage').click(); f.root.remove();
  await Promise.resolve();
  assert.equal(removed, 1);
});
