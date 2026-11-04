import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedTranscriptFixture } from './shared-transcript-fixture.mjs';

const waiting = { type: 'retry', turn: 1, id: 'retry-1', step: 1, retry: 2, maxRetries: 4,
  state: 'waiting', delayMs: 1500, failure: '<b>Connection lost</b>' };

test('live and restored retry reuse one row and preserve literal failure through start', () => {
  for (const replay of [false, true]) {
    const f = sharedTranscriptFixture();
    try {
      f.process({ ...waiting, replay });
      const row = f.root.querySelector('.process-row');
      assert.match(row.querySelector('summary').textContent, /Retry 2 of 4.*waiting.*1.5s/);
      f.process({ type:'retry',turn:1,id:waiting.id,step:1,retry:2,state:'started',replay });
      assert.equal(f.root.querySelectorAll('.process-row').length, 1);
      assert.equal(row.querySelector('pre').textContent, waiting.failure);
      assert.equal(row.querySelector('b'), null, 'failure is literal text, not markup');
      assert.match(row.querySelector('summary').textContent, /Retry 2 of 4.*started/);
    } finally { f.close(); }
  }
});

test('retry terminal states settle the row and malformed input does not create rows', () => {
  for (const [type,reason,state] of [
    ['turn-end','completed','completed'],['turn-end','cancelled','cancelled'],
    ['turn-end','error','failed'],['turn-incomplete',undefined,'interrupted'],
  ]) {
    const f = sharedTranscriptFixture();
    try {
      f.process(waiting);
      f.process({type,turn:1,time:2000,reason});
      const row = f.root.querySelector('.process-row');
      assert.equal(row.dataset.state,state);
      assert.match(row.querySelector('summary').textContent,new RegExp(`${state}$`));
    } finally { f.close(); }
  }
  const f = sharedTranscriptFixture();
  try {
    for (const invalid of [{...waiting,retry:0},{...waiting,delayMs:Infinity},
      {...waiting,failure:{}},{...waiting,maxRetries:1}]) f.process(invalid);
    assert.equal(f.root.querySelectorAll('.process-row').length,0);
  } finally { f.close(); }
});
