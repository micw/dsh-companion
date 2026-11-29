import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { QueueController } from '../src/queue';
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = (id: string) => ({ id, requestId: `r-${id}`, text: '<img src=x onerror=alert(1)>', sourceKind: 'user', placement: 'queued' });
function fixture(request: (op: string, payload: Record<string, unknown>) => Promise<unknown>) {
  const dom = new JSDOM('<div></div><textarea></textarea>'), root = dom.window.document.querySelector('div')!, composer = dom.window.document.querySelector('textarea')!;
  const statuses: string[] = [];
  const queue = new QueueController(root, composer, { request, status: text => statuses.push(text), draftChanged() {} });
  queue.connection(true); queue.event({ type: 'remoteCapabilities', args: [{ queue: true, steering: true, stopClearsQueue: true }] });
  const event = (items: unknown[]) => queue.event({ type: 'queue', args: [items] });
  const click = (label: string) => { const button = [...root.querySelectorAll('button')].find(b => b.textContent === label); assert.ok(button); button.click(); };
  return { queue, root, composer, statuses, event, click };
}
test('literal queue text, only last text-only takeback, successful removals suppress stale echoes', async () => {
  const f = fixture(async (_op, payload) => item(String(payload.itemId)));
  f.event([item('one'), item('two'), { ...item('image'), hasImages: true }]);
  assert.equal(f.root.querySelector('img'), null); assert.equal([...f.root.querySelectorAll('button')].filter(b => b.textContent === 'Take back').length, 0);
  f.event([item('one'), item('two')]); assert.equal([...f.root.querySelectorAll('button')].filter(b => b.textContent === 'Take back').length, 1);
  f.click('Remove'); await tick(); f.event([item('one'), item('two')]); assert.equal(f.root.querySelectorAll('.queue-item').length, 1);
  f.queue.accepted('new', 'next', 'queue'); assert.equal(f.root.querySelectorAll('.queue-item').length, 2);
});
test('takeback preflight protects draft and changes while awaiting retain recoverable text', async () => {
  let resolve!: (v: unknown) => void, calls = 0;
  const f = fixture(async () => { calls++; return await new Promise(r => { resolve = r; }); }); f.event([item('one')]);
  f.composer.value = 'draft'; f.click('Take back'); assert.equal(calls, 0);
  f.composer.value = ''; f.click('Take back'); f.composer.value = 'new draft'; resolve(item('one')); await tick();
  assert.equal(f.composer.value, 'new draft'); assert.ok(f.root.textContent?.includes('Append withdrawn text')); f.click('Append withdrawn text'); assert.equal(f.composer.value, 'new draft\n'+item('one').text);
});
test('disconnect disables pending actions and never replays them', async () => {
  let resolve!: (v: unknown) => void, calls = 0;
  const f = fixture(async () => { calls++; return await new Promise(r => { resolve = r; }); }); f.event([item('one')]); f.click('Remove');
  assert.equal(f.queue.pending, 1); f.queue.connection(false); assert.ok([...f.root.querySelectorAll('button')].every(b => b.disabled)); resolve(item('one')); await tick(); f.queue.connection(true);
  assert.equal(calls, 1); assert.equal(f.root.querySelectorAll('.queue-item').length, 1);
});
test('early userCommitted retires receipt; stop partial removal suppresses echo until canonical reset', async () => {
  const f = fixture(async () => ({ removed: [item('one')], failed: 1, cancelFailed: false }));
  f.queue.event({ type: 'userCommitted', args: ['early', 'text'] }); f.queue.accepted('early', 'text', 'queue'); assert.equal(f.queue.hasQueue, false);
  f.event([item('one'), item('two')]); await f.queue.stop(); f.event([item('one'), item('two')]); assert.equal(f.root.querySelectorAll('.queue-item').length, 1); assert.match(f.statuses.at(-1)!, /partially failed/);
  f.queue.reset(); f.event([item('one')]); assert.equal(f.root.querySelectorAll('.queue-item').length, 1);
});
test('malformed stop acknowledgement cannot claim cleared or hide rows', async () => {
  const f = fixture(async () => ({ removed: [item('one')], failed: '0', cancelFailed: false })); f.event([item('one')]); await f.queue.stop();
  assert.match(f.statuses.at(-1)!, /indeterminate/); assert.equal(f.root.querySelectorAll('.queue-item').length, 1);
});
test('canonical reset retains capabilities; bounded invalid queue rows and transcript context stay hidden', () => {
  const f = fixture(async () => ({})); f.queue.event({ type: 'reset', args: [] }); assert.equal(f.queue.capabilities.queue, true);
  f.event([item('one'), { ...item('bad'), text: {} }]); f.queue.suppressContext(new Set(['one'])); assert.equal(f.root.querySelectorAll('.queue-item').length, 0);
});
test('rejected removal never hides backend-confirmed queue rows', async () => {
  const f = fixture(async () => { throw new Error('Removal rejected'); }); f.event([item('one')]); f.click('Remove'); await tick();
  assert.equal(f.root.querySelectorAll('.queue-item').length, 1); assert.equal(f.statuses.at(-1), 'Removal rejected');
});
test('human steering renders above queued prompts and has only Remove', async () => {
  const calls: unknown[] = [];
  const steering = { ...item('steer'), text: 'pending steering', placement: 'steering' };
  const f = fixture(async (op, payload) => { calls.push({ op, payload }); return steering; });
  f.queue.runningState(true);
  f.event([item('queued'), steering]);
  assert.deepEqual([...f.root.querySelectorAll('.queue-item span')].map(row => row.textContent), [
    'Steering: pending steering', `Queued: ${item('queued').text}`,
  ]);
  const actions = [...f.root.querySelectorAll('.queue-item')].map(row =>
    [...row.querySelectorAll('button')].map(button => button.textContent));
  assert.deepEqual(actions, [['Remove'], ['Remove', 'Take back', 'Steer']]);
  f.click('Remove');
  await tick();
  assert.deepEqual(calls, [{ op: 'session.queue.remove', payload: { itemId: 'steer', takeBack: false } }]);
  f.event([item('queued'), steering]);
  assert.equal(f.root.querySelectorAll('.queue-item').length, 1);
});

test('Steer on a queued prompt uses its existing item ID and waits for canonical updates', async () => {
  const calls: unknown[] = [];
  const queued = item('one');
  const f = fixture(async (op, payload) => { calls.push({ op, payload }); return { accepted: true }; });
  const labels = () => [...f.root.querySelectorAll('.queue-item button')].map(button => button.textContent);
  f.event([queued]);
  assert.deepEqual(labels(), ['Remove', 'Take back']);
  f.queue.runningState(true);
  f.click('Steer');
  await tick();
  assert.deepEqual(calls, [{ op: 'session.queue.steer', payload: { itemId: queued.id } }]);
  assert.equal(f.root.querySelector('.queue-item span')?.textContent, `Queued: ${queued.text}`);
  const steering = { ...queued, placement: 'steering' };
  f.event([steering]);
  assert.equal(f.root.querySelector('.queue-item span')?.textContent, `Steering: ${queued.text}`);
  assert.deepEqual(labels(), ['Remove']);
  f.queue.event({ type: 'userCommitted', args: [queued.requestId, queued.text] });
  f.event([steering]);
  assert.equal(f.queue.hasQueue, false);
});
