import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';

function fixture(state: Record<string, boolean> = {}) {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    const errors: string[] = [], changes: Record<string, boolean>[] = [];
    const presenter = new TranscriptPresenter(root, { markdown: { render: text => text }, manageScroll: false, onStatus: text => errors.push(text), onViewState: state => changes.push(state) });
    presenter.viewingState = state;
    const event = (type: string, ...args: unknown[]) => presenter.event({ type, args });
    const process = (value: unknown) => event('process', value);
    const note = (id: string, turn = 1) => process({ type: 'reasoning', turn, id, text: id, append: false });
    const panels = () => [...root.querySelectorAll<HTMLDetailsElement>('.turn-process')];
    const close = () => { assert.deepEqual(errors, []); presenter.dispose(); dom.window.close(); };
    return { root, presenter, event, process, note, panels, changes, close };
}

for (const history of [false, true]) test(`visible text alone collapses preceding segment (${history ? 'history' : 'live'})`, async () => {
    const f = fixture(); f.note('first');
    const first = f.panels()[0];
    // Native toggle delivery for the initial default-open must not become a choice.
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(f.presenter.viewingState, {});
    f.event('assistantStart', 1, 1); f.event('assistantSnapshot', '');
    f.event('assistantDelta', ' \n');
    assert.equal(first.open, true);
    if (history) f.event('history', 'assistant', 'Visible', 0, 1, 1);
    else f.event('assistantDelta', 'Visible');
    assert.equal(first.open, false);
    f.event('assistantTime', 1000); f.note('second');
    const second = f.panels()[1]; assert.equal(second.open, true);
    f.event('assistantStart', 1, 2); f.event('assistantDelta', 'Next');
    assert.equal(second.open, false); assert.equal(first.open, false);
    assert.equal(f.panels()[0], first);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(f.presenter.viewingState, {}); assert.deepEqual(f.changes, []);
    f.close();
});

test('summary activation alone persists explicit choices and JSON restoration wins defaults', async () => {
    const f = fixture(); f.note('first');
    const panel = f.panels()[0];
    panel.querySelector('summary')!.click();
    assert.equal(panel.open, false);
    f.note('more'); assert.equal(panel.open, false);
    f.event('assistantDelta', 'Visible');
    panel.querySelector('summary')!.click(); assert.equal(panel.open, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const state = JSON.parse(JSON.stringify(f.presenter.viewingState));
    assert.deepEqual(state, { 'turn:1': true }); assert.equal(f.changes.length, 2);
    const restored = fixture(state); restored.note('first'); restored.event('history', 'assistant', 'Visible', 0, 1, 1);
    assert.equal(restored.panels()[0].open, true);
    restored.presenter.viewingState = {}; assert.equal(restored.panels()[0].open, false);
    const active = fixture(); active.note('active'); active.presenter.viewingState = {};
    assert.equal(active.panels()[0].open, true);
    active.close(); restored.close(); f.close();
});

test('prepend and abandoned provisional text derive defaults without recording manual state', () => {
    const f = fixture(); f.note('tail', 2);
    f.event('historyPrependStart'); f.note('old'); f.event('history', 'assistant', 'Old visible', 0, 1, 1); f.event('historyPrependEnd');
    assert.deepEqual(f.panels().map(panel => panel.open), [false, true]);
    f.event('assistantStart', 2, 1); f.event('assistantDelta', 'Provisional');
    assert.equal(f.panels()[1].open, false);
    f.event('assistantAbandoned'); assert.equal(f.panels()[1].open, true);
    assert.deepEqual(f.presenter.viewingState, {}); f.close();
});

test('manual tail choice follows rekeying when an earlier same-turn segment is prepended', () => {
    const f = fixture(); f.note('tail');
    const tail = f.panels()[0];
    tail.querySelector('summary')!.click(); tail.querySelector('summary')!.click();
    f.event('historyPrependStart'); f.note('older'); f.event('history', 'assistant', 'Older reply', 0, 1, 1); f.event('historyPrependEnd');
    assert.equal(f.panels()[1], tail);
    assert.equal(f.panels()[0].open, false);
    assert.deepEqual(f.presenter.viewingState, { 'turn:1:process:1': true });
    f.event('assistantStart', 1, 2); f.event('assistantDelta', 'New reply');
    assert.equal(tail.open, true); f.close();
});

test('answerable approval remains accessible after text, while explicit closure and failure facts remain visible', () => {
    const f = fixture(); f.note('work');
    f.process({ type: 'tool-call', turn: 1, callId: 'a', name: 'write', detail: 'file' });
    f.process({ type: 'approval-pending', turn: 1, token: 'pending', toolName: 'write', callId: 'a', state: 'answerable' });
    f.event('assistantDelta', 'Late visible text');
    const panel = f.panels()[0]; assert.equal(panel.open, true);
    assert.match(panel.querySelector('summary')!.textContent!, /1 approval pending/);
    assert.doesNotMatch(panel.querySelector('summary')!.textContent!, /running/);
    panel.querySelector('summary')!.click(); f.event('assistantDelta', ' more');
    assert.equal(panel.open, false);
    f.process({ type: 'tool-result', turn: 1, callId: 'a', detail: 'failed', isError: true });
    assert.match(panel.querySelector('summary')!.textContent!, /1 failed/); f.close();
});

test('user/error boundaries and timing do not auto-collapse work; zero tokens are explicit facts', () => {
    const f = fixture(); f.note('work');
    f.event('history', 'user', 'Follow-up', 0, 1, 2);
    f.event('history', 'error', 'Failure', 0, 1, 2);
    f.event('assistantStart', 1, 2); f.event('assistantTime', 1000);
    assert.equal(f.panels()[0].open, true);
    assert.doesNotMatch(f.panels()[0].querySelector('summary')!.textContent!, /tokens/);
    f.process({ type: 'status', turn: 1, id: 'zero', step: 2, kind: 'reasoning-token-progress', basis: 'reported', totalTokens: 0 });
    assert.match(f.panels()[1].querySelector('summary')!.textContent!, /0 reported tokens/);
    assert.deepEqual(f.presenter.viewingState, {}); f.close();
});

test('same-step usage is selected across segments but remains independent across turns', () => {
    const f = fixture();
    const status = (turn: number, id: string, basis: string, totalTokens: number) => f.process({ type: 'status', turn, id, step: 1, kind: 'reasoning-token-progress', basis, totalTokens });
    status(1, 'estimate', 'estimated', 200);
    f.event('history', 'assistant', 'Intermediate reply', 0, 1, 1);
    status(1, 'reported', 'reported', 516);
    assert.equal(f.panels().length, 2);
    assert.doesNotMatch(f.panels()[0].querySelector('summary')!.textContent!, /tokens/);
    assert.match(f.panels()[1].querySelector('summary')!.textContent!, /516 reported tokens/);
    status(2, 'other-turn', 'reported', 42);
    assert.match(f.panels()[1].querySelector('summary')!.textContent!, /516 reported tokens/);
    assert.match(f.panels()[2].querySelector('summary')!.textContent!, /42 reported tokens/);
    assert.equal(f.root.querySelectorAll('.process-status-row').length, 3);
    f.close();
});

test('segment headers select reported totals per step, count notes and preserve retroactive placement', () => {
    const f = fixture(); f.note('one'); f.note('two');
    const status = (id: string, step: number, basis: string, counts: object, retroactive = false) => f.process({ type: 'status', turn: 1, id, step, basis, kind: 'reasoning-token-progress', retroactive, ...counts });
    status('estimate', 1, 'estimated', { deltaTokens: 100 });
    status('estimate', 1, 'estimated', { deltaTokens: 20 });
    assert.match(f.panels()[0].querySelector('summary')!.textContent!, /~120 estimated tokens · 2 notes/);
    f.event('history', 'assistant', 'Answer', 0, 1, 1);
    status('reported', 1, 'reported', { totalTokens: 516 }, true);
    assert.match(f.panels()[0].querySelector('summary')!.textContent!, /516 reported tokens · 2 notes/);
    assert.equal(f.panels().length, 1);
    status('estimate', 1, 'estimated', { deltaTokens: 40 });
    assert.match(f.panels()[0].querySelector('summary')!.textContent!, /516 reported tokens/);
    f.process({ type: 'tool-call', turn: 1, callId: 'a', name: 'read', detail: 'file' });
    assert.match(f.panels()[1].querySelector('summary')!.textContent!, /1 tool call · 1 running/);
    assert.doesNotMatch(f.panels()[1].querySelector('summary')!.textContent!, /tokens/);
    f.process({ type: 'tool-result', turn: 1, callId: 'a', detail: 'done', isError: false });
    assert.doesNotMatch(f.panels()[1].querySelector('summary')!.textContent!, /running/);
    f.close();
});
