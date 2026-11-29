import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';
import { decodeTranscriptEvent } from '../src/contracts';

function fixture() {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    const presenter = new TranscriptPresenter(root, { markdown: { render: text => text } });
    const event = (type: string, ...args: unknown[]) => presenter.event({ type, args });
    const process = (type: string, turn = 1) => event('process', { type, turn, time: 0 });
    return { root, presenter, event, process };
}
const prompt = (id: string, placement = 'steering') => ({ id, placement, sourceKind: 'user', text: '<b>Human prompt</b>', images: [] });

test('human steering stays out of the transcript until it commits in canonical order', () => {
    const f = fixture();
    f.process('turn-start');
    f.event('history', 'user', 'Initial prompt', 0, 1, 1, [], 'initial');
    f.event('assistantStart', 1, 1);
    f.event('assistantDelta', 'Ongoing response');
    f.event('queue', [prompt('human')]);
    assert.equal(f.root.querySelector('[data-message-id="human"]'), null);
    assert.equal(f.presenter.activePrompt, 'Initial prompt');
    f.event('assistantDelta', ' continues');
    f.event('queue', []);
    assert.equal(f.root.querySelector('[data-message-id="human"]'), null);
    f.event('assistantTime', 1);
    const answer = f.root.querySelector('.assistant');
    f.event('userCommitted', undefined, '<b>Edited human prompt</b>', 1, 1, 2, [], 'human');
    const committed = f.root.querySelector('[data-message-id="human"]');
    f.event('assistantStart', 1, 2);
    f.event('assistantDelta', 'Following response');
    assert.equal(answer?.nextElementSibling, committed);
    assert.ok(committed?.nextElementSibling?.classList.contains('assistant'));
    assert.equal(committed?.querySelector('.body')?.textContent, '<b>Edited human prompt</b>');
    assert.equal(committed?.querySelector('b'), null);
    assert.equal(committed?.getAttribute('data-state'), null);
    assert.equal(f.presenter.pendingContextIds.has('human'), true);
    f.event('queue', [prompt('human')]);
    f.event('userCommitted', undefined, 'Edited human prompt', 1, 1, 2, [], 'human');
    assert.equal(f.root.querySelectorAll('[data-message-id="human"]').length, 1);
    f.presenter.dispose();
});

test('restore suppresses only committed human identities without relying on request IDs or text', () => {
    const f = fixture();
    f.process('turn-start');
    f.event('history', 'assistant', 'Ongoing response', 0, 1, 1);
    f.event('history', 'user', 'Same text', 1, 1, 2, [], 'consumed');
    f.event('queue', [{ ...prompt('consumed'), text: 'Same text' }, { ...prompt('other'), text: 'Same text' }]);
    assert.equal(f.root.querySelectorAll('.user').length, 1);
    assert.equal(f.root.querySelector('[data-message-id="consumed"]')?.getAttribute('data-state'), null);
    assert.deepEqual([...f.presenter.pendingContextIds], ['consumed']);
    f.presenter.dispose();
});

test('consumed step-one steering stays after the existing answer in live and restore', () => {
    for (const live of [true, false]) {
        const f = fixture();
        f.process('turn-start');
        f.event('history', 'user', 'Initial prompt', 0, 1, 1, [], 'initial');
        f.event('history', 'assistant', 'Existing answer', 0, 1, 1);
        const answer = f.root.querySelector('.assistant')!;
        if (live) f.event('queue', [prompt('steer')]);
        assert.equal(f.root.querySelector('[data-message-id="steer"]'), null);
        f.event(live ? 'userCommitted' : 'history', live ? undefined : 'user', 'Steering prompt', 1, 1, 1, [], 'steer');
        const steering = f.root.querySelector('[data-message-id="steer"]');
        assert.equal(answer.nextElementSibling, steering);
        assert.equal(f.root.firstElementChild?.getAttribute('data-message-id'), 'initial');
        f.event('process', { type: 'tool-call', turn: 1, callId: 'after-steer', name: 'working_directory', detail: '{}' });
        assert.equal(answer.nextElementSibling, steering);
        assert.equal(steering?.nextElementSibling?.classList.contains('turn-process'), true);
        f.presenter.dispose();
    }
});

test('step-one steering before visible output follows the initial human prompt and process', () => {
    const f = fixture();
    f.process('turn-start');
    f.event('history', 'user', 'Initial prompt', 0, 1, 1, [], 'initial');
    const process = f.root.querySelector('.turn-process');
    f.event('history', 'user', 'Steering prompt', 1, 1, 1, [], 'steer');
    assert.equal(f.root.firstElementChild?.getAttribute('data-message-id'), 'initial');
    assert.equal(process?.nextElementSibling?.getAttribute('data-message-id'), 'steer');
    f.presenter.dispose();
});

test('canonical message identity is optional for old messages and validated when provided', () => {
    assert.equal(decodeTranscriptEvent({ type: 'history', args: ['user', 'old'] })?.type, 'history');
    for (const messageId of ['', 1, {}, null]) {
        assert.throws(() => decodeTranscriptEvent({ type: 'history', args: ['user', 'text', undefined, undefined, undefined, undefined, messageId] }));
    }
});
