import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';
import { createMarkdownRenderer } from '../src/markdown';

function fixture() {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    const statuses: string[] = [];
    const presenter = new TranscriptPresenter(root, {
        markdown: createMarkdownRenderer('browser'),
        host: { copy: async () => {}, copyHtml: async () => {} },
        onStatus: value => statuses.push(value),
    });
    const event = (type: string, ...args: unknown[]) => presenter.event({ type, args });
    return { root, presenter, statuses, event };
}

test('running state updates between cumulative snapshots preserve one assistant and its final timestamp', () => {
    const f = fixture();
    try {
        f.event('assistantStart', 1, 1);
        f.event('assistantSnapshot', 'Shared prefix');
        const article = f.root.querySelector('article.assistant');
        for (const text of ['Shared prefix one', 'Shared prefix one two', 'Shared prefix one two three']) {
            f.event('running', false);
            f.event('assistantSnapshot', text);
        }
        f.event('running', false);
        f.event('assistantTime', 1234567890000);
        assert.equal(f.root.querySelectorAll('article.assistant').length, 1);
        assert.equal(f.root.querySelector('article.assistant'), article);
        assert.equal(article?.querySelector('.body')?.textContent?.trim(), 'Shared prefix one two three');
        assert.equal(article?.querySelector('time')?.dateTime, new Date(1234567890000).toISOString());
        assert.equal(article?.querySelectorAll('.message-copy-actions').length, 1);
        assert.equal(article?.hasAttribute('data-live-assistant'), false);
        assert.deepEqual(f.statuses, []);
    } finally { f.presenter.dispose(); }
});

test('canonical settlement and explicit starts keep repeated answers in distinct turns and steps', () => {
    const f = fixture();
    try {
        for (const [turn, step] of [[1, 1], [1, 2], [2, 1]]) {
            f.event('assistantStart', turn, step);
            f.event('assistantSnapshot', 'Identical answer');
            f.event('assistantTime', turn * 1000 + step);
            f.event('running', false);
        }
        assert.equal(f.root.querySelectorAll('article.assistant').length, 3);
        assert.deepEqual([...f.root.querySelectorAll<HTMLElement>('article.assistant')].map(node => [node.dataset.turn, node.dataset.assistantStep]), [['1', '1'], ['1', '2'], ['2', '1']]);
        assert.deepEqual(f.statuses, []);
    } finally { f.presenter.dispose(); }
});

test('explicit starts at the same turn and step isolate attempts without text heuristics', () => {
    const f = fixture();
    try {
        for (let attempt = 0; attempt < 2; attempt++) {
            f.event('assistantStart', 1, 1);
            f.event('assistantSnapshot', 'Same text');
        }
        f.presenter.flush();
        assert.equal(f.root.querySelectorAll('article.assistant').length, 2);
    } finally { f.presenter.dispose(); }
});

test('abandonment after a running state projection removes only the provisional retry', () => {
    const f = fixture();
    try {
        f.event('assistantStart', 1, 1);
        f.event('assistantSnapshot', 'First attempt');
        f.event('running', false);
        f.event('assistantAbandoned');
        f.event('assistantStart', 1, 1);
        f.event('assistantSnapshot', 'Replacement attempt');
        f.event('assistantTime', 1000);
        assert.equal(f.root.querySelectorAll('article.assistant').length, 1);
        assert.equal(f.root.querySelector('.assistant .body')?.textContent?.trim(), 'Replacement attempt');
        assert.deepEqual(f.statuses, []);
    } finally { f.presenter.dispose(); }
});

for (const boundary of ['turn-end', 'turn-incomplete', 'turn-start']) {
    test(`${boundary} separates an unsettled assistant from a later implicit stream`, () => {
        const f = fixture();
        try {
            f.event('process', { type: 'turn-start', turn: 1, time: 0 });
            f.event('assistantStart', 1, 1);
            f.event('assistantSnapshot', 'Unsettled answer');
            f.event('running', false);
            f.event('process', { type: boundary, turn: boundary === 'turn-start' ? 2 : 1, time: 1000, reason: 'error' });
            if (boundary !== 'turn-start') f.event('process', { type: 'turn-start', turn: 2, time: 1001 });
            f.event('assistantSnapshot', 'Next answer');
            f.event('assistantTime', 2000);
            const articles = [...f.root.querySelectorAll<HTMLElement>('article.assistant')];
            assert.equal(articles.length, 2);
            assert.deepEqual(articles.map(node => node.dataset.turn), ['1', '2']);
            assert.deepEqual(articles.map(node => node.querySelector('.body')?.textContent?.trim()), ['Unsettled answer', 'Next answer']);
            assert.deepEqual(f.statuses, []);
        } finally { f.presenter.dispose(); }
    });
}

test('history prepend preserves the live tail through running state projections', () => {
    const f = fixture();
    try {
        f.event('assistantStart', 2, 1);
        f.event('assistantSnapshot', 'Tail');
        const tail = f.root.querySelector('article.assistant');
        f.event('running', false);
        f.event('historyPrependStart');
        f.event('history', 'assistant', 'Earlier answer', 1000, 1, 1);
        f.event('running', false);
        f.event('historyPrependEnd');
        f.event('assistantSnapshot', 'Tail complete');
        f.event('assistantTime', 2000);
        assert.equal(f.root.querySelectorAll('article.assistant').length, 2);
        assert.equal(f.root.querySelector('article.assistant[data-turn="2"]'), tail);
        assert.equal(tail?.querySelector('.body')?.textContent?.trim(), 'Tail complete');
        assert.deepEqual(f.statuses, []);
    } finally { f.presenter.dispose(); }
});
