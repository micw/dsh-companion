import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';

function fixture() {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    const errors: string[] = [];
    const presenter = new TranscriptPresenter(root, { markdown: { render: text => `<p>${text}</p>` }, manageScroll: false, onStatus: text => errors.push(text) });
    const event = (type: string, ...args: unknown[]) => presenter.event({ type, args });
    const process = (value: unknown) => event('process', value);
    const start = (turn = 1) => process({ type: 'turn-start', turn, time: 0 });
    const reasoning = (id: string, turn = 1) => process({ type: 'reasoning', turn, id, text: id, append: false });
    const tool = (callId: string, turn = 1) => process({ type: 'tool-call', turn, callId, name: 'read', detail: callId });
    const order = () => Array.from(root.children).map(node => node.classList.contains('turn-process') ? 'process' : node.classList.contains('assistant') ? 'text' : node.classList.contains('user') ? 'user' : node.classList.contains('error') ? 'error' : 'compaction');
    return { root, presenter, event, process, start, reasoning, tool, order, close: () => { assert.deepEqual(errors, []); presenter.dispose(); } };
}

test('canonical live reasoning/tool chunks announce identity without mounting a message or boundary', () => {
    const f = fixture(); f.start();
    f.event('assistantStart', 1, 2); f.reasoning('first'); f.reasoning('second'); f.tool('before-text');
    f.event('assistantDelta', ''); f.event('assistantSnapshot', '');
    assert.deepEqual(f.order(), ['process']); assert.equal(f.root.querySelector('article'), null);
    f.event('assistantDelta', 'visible'); f.presenter.flush();
    assert.deepEqual(f.order(), ['process', 'text']);
    assert.equal((f.root.querySelector('article') as HTMLElement).dataset.assistantStep, '2');
    f.event('assistantTime', 1000); f.tool('after-text');
    assert.deepEqual(f.order(), ['process', 'text', 'process']); f.close();
});

for (const live of [true, false]) test(`multiple visible intermediate messages split new rows in ${live ? 'live' : 'restore'} canonical sink order`, () => {
    const f = fixture(); f.start(); f.reasoning('first');
    for (let step = 1; step <= 3; step++) {
        if (live) { f.event('assistantStart', 1, step); f.event('assistantDelta', `reply ${step}`); f.event('assistantTime', step * 1000); }
        else f.event('history', 'assistant', `reply ${step}`, step * 1000);
        f.tool(`tool-${step}`);
    }
    assert.deepEqual(f.order(), ['process', 'text', 'process', 'text', 'process', 'text', 'process']);
    assert.deepEqual(Array.from(f.root.querySelectorAll('article')).map(node => node.dataset.turn), ['1', '1', '1']);
    f.process({ type: 'turn-summary', turn: 1, summary: { runMs: 1000, usage: { inputTokens: 12 } } });
    const footer = f.root.querySelector('article:last-of-type')!.lastElementChild;
    f.process({ type: 'turn-summary', turn: 1, summary: { runMs: 2000, usage: { inputTokens: 13 } } });
    assert.equal(f.root.querySelector('article:last-of-type')!.lastElementChild, footer);
    assert.deepEqual(f.order(), ['process', 'text', 'process', 'text', 'process', 'text', 'process']); f.close();
});

test('exact call and status updates keep original segment while new step rows split', () => {
    const f = fixture(); f.start(); f.tool('original');
    const status = (id: string, step: number, retroactive = false) => f.process({ type: 'status', turn: 1, id, step, retroactive, kind: 'reasoning-token-progress', basis: 'reported', totalTokens: 2 });
    status('step-one', 1); const original = f.root.firstElementChild!;
    f.event('history', 'assistant', 'first', 0, 1, 1); f.tool('second'); status('step-two', 2);
    const second = f.root.lastElementChild!;
    f.event('history', 'assistant', 'second', 0, 1, 2);
    f.process({ type: 'tool-result', turn: 1, callId: 'original', detail: 'result', isError: false }); status('step-two', 1, true);
    assert.equal(f.root.querySelector('[data-call-id="original"]')!.closest('.turn-process'), original);
    assert.equal(f.root.querySelector('[data-disclosure-id="turn:1:status:step-two"]')!.closest('.turn-process'), second);
    f.tool('third'); assert.deepEqual(f.order(), ['process', 'text', 'process', 'text', 'process']); f.close();
});

for (const unrelatedFirst of [true, false]) test(`abandonment repairs chronological adjacency with unrelated process ${unrelatedFirst ? 'before' : 'after'} later same-turn segment`, () => {
    const f = fixture(); f.start(); f.reasoning('before'); f.event('assistantStart', 1, 1); f.event('assistantDelta', 'discard');
    if (unrelatedFirst) f.reasoning('unrelated', 2);
    f.tool('between');
    if (!unrelatedFirst) f.reasoning('unrelated', 2);
    f.event('assistantAbandoned'); f.tool('after');
    assert.equal(f.root.querySelector('article'), null);
    assert.equal(f.root.querySelectorAll('.turn-process[data-turn="1"]').length, 2);
    assert.deepEqual(Array.from(f.root.querySelectorAll('.turn-process')).map(node => (node as HTMLElement).dataset.turn), ['1', '2', '1']);
    if (unrelatedFirst) assert.match(f.root.lastElementChild!.textContent!, /between.*after/);
    else { assert.match(f.root.firstElementChild!.textContent!, /before.*between/); assert.match(f.root.lastElementChild!.textContent!, /after/); } f.close();
});

for (const boundary of ['none', 'assistant', 'user', 'error', 'compaction']) test(`prepend never joins across another retained turn, retaining tail identity (${boundary})`, () => {
    const f = fixture(); f.reasoning('other', 2); f.start(3); f.reasoning('tail', 3);
    const tail = f.root.lastElementChild!;
    f.event('historyPrependStart'); f.reasoning('older-other', 2); f.start(3); f.reasoning('older', 3);
    if (boundary === 'assistant') f.event('history', 'assistant', 'reply');
    if (boundary === 'user') f.event('history', 'user', '<literal>', 0, 3, 2);
    if (boundary === 'error') f.event('history', 'error', 'error');
    if (boundary === 'compaction') f.event('compaction', { type: 'start', id: 'compact' });
    f.event('historyPrependEnd');
    const segments = f.root.querySelectorAll('.turn-process[data-turn="3"]');
    assert.equal(segments.length, 2); assert.equal(segments[segments.length - 1], tail);
    assert.doesNotMatch(tail.textContent!, /older/);
    assert.deepEqual(Array.from(f.root.querySelectorAll('.turn-process')).map(node => (node as HTMLElement).dataset.turn), ['2', '3', '2', '3']);
    if (boundary === 'user') assert.equal(f.root.querySelector('.user .body')!.textContent, '<literal>');
    assert.equal(f.presenter.activeTurn, 3); f.close();
});

for (const boundary of ['assistant', 'user', 'error', 'compaction']) test(`prepend preserves adjacent same-turn ${boundary} boundary`, () => {
    const f = fixture(); f.start(3); f.reasoning('tail', 3); const tail = f.root.lastElementChild;
    f.event('historyPrependStart'); f.start(2); f.reasoning('other', 2); f.start(3); f.reasoning('older', 3);
    if (boundary === 'compaction') f.event('compaction', { type: 'start', id: 'compact' });
    else f.event('history', boundary, 'visible', 0, 3, 2);
    f.event('historyPrependEnd');
    assert.equal(f.root.querySelectorAll('.turn-process[data-turn="3"]').length, 2);
    assert.equal(f.root.lastElementChild, tail); assert.doesNotMatch(tail!.textContent!, /older/); f.close();
});

test('prepend joins adjacent same-turn segments even when another prefixed turn precedes them', () => {
    const f = fixture(); f.start(3); f.reasoning('tail', 3); const tail = f.root.lastElementChild;
    f.event('historyPrependStart'); f.start(2); f.reasoning('other', 2); f.start(3); f.reasoning('older', 3); f.event('historyPrependEnd');
    assert.equal(f.root.querySelectorAll('.turn-process[data-turn="3"]').length, 1);
    assert.equal(f.root.lastElementChild, tail); assert.match(tail!.textContent!, /older.*tail/); f.close();
});

test('bounded restore work establishes turn scope without a turn-start and old updates do not steal it', () => {
    const f = fixture(); f.tool('before', 4); f.event('history', 'assistant', 'reply'); f.tool('after', 4);
    assert.deepEqual(f.order(), ['process', 'text', 'process']);
    assert.equal((f.root.querySelector('article') as HTMLElement).dataset.turn, '4');
    f.reasoning('old', 2); f.event('history', 'error', 'current error');
    assert.equal((f.root.querySelector('.error') as HTMLElement).dataset.turn, '4'); f.close();
});

test('older page does not consume active live identity, prompt or provisional context', () => {
    const f = fixture(); f.start(5); f.event('history', 'user', 'active prompt', 0, 5, 1); f.event('assistantStart', 5, 4);
    f.presenter.setPendingContext([{ id: 'pending', sourceKind: 'agent-message', placement: 'steering', text: 'preview' }]);
    const pending = f.root.querySelector('[data-state="pending"]');
    f.event('historyPrependStart'); f.start(1); f.event('history', 'user', 'old prompt', 0, 1, 1);
    f.reasoning('old', 1); f.process({ type: 'turn-end', turn: 1, time: 1, reason: 'completed' }); f.event('historyPrependEnd');
    assert.equal(f.presenter.activeTurn, 5); assert.equal(f.presenter.activePrompt, 'active prompt');
    assert.deepEqual([...f.presenter.pendingContextIds], ['pending']); assert.equal(f.root.querySelector('[data-state="pending"]'), pending);
    f.event('assistantDelta', 'active reply'); f.event('assistantTime', 1000);
    const reply = f.root.querySelector('article.assistant') as HTMLElement;
    assert.equal(reply.dataset.turn, '5'); assert.equal(reply.dataset.assistantStep, '4');
    f.event('history', 'error', 'active error'); f.tool('after', 5);
    assert.equal((f.root.querySelector('.error') as HTMLElement).dataset.turn, '5'); f.close();
});

test('older page preserves already visible live body and updates continue on its node', () => {
    const f = fixture(); f.start(5); f.event('assistantStart', 5, 2); f.event('assistantDelta', 'one');
    const live = f.root.querySelector('article');
    f.event('historyPrependStart'); f.start(1); f.event('history', 'assistant', 'old'); f.event('historyPrependEnd');
    f.event('assistantDelta', 'two'); f.event('assistantTime', 1000);
    assert.equal(f.root.querySelector('article[data-turn="5"]'), live); assert.match(live!.textContent!, /onetwo/); f.close();
});
