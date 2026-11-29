import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';

function fixture() {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    const presenter = new TranscriptPresenter(root, { markdown: { render: text => text } });
    return { root, presenter, process: (event: unknown) => presenter.event({ type: 'process', args: [event] }) };
}

test('editor process summaries retain rich counts after completed and failed turns', () => {
    for (const reason of ['completed', 'error']) {
        const f = fixture();
        f.process({ type: 'reasoning', turn: 1, id: 'r', text: 'First line\nAnother line', append: false });
        const segment = f.root.querySelector<HTMLDetailsElement>('.turn-process')!;
        assert.equal(segment.open, true);
        assert.ok(segment.querySelector(':scope > summary > .chevron'));
        const reasoning = segment.querySelector('.think')!;
        assert.equal(reasoning.querySelector('.row-icon')!.textContent, '⌘');
        assert.equal(reasoning.querySelector('.row-summary')!.textContent, 'First line');
        f.process({ type: 'reasoning', turn: 1, id: 'r', text: '\nLatest line', append: true });
        assert.equal(reasoning.querySelector('.row-summary')!.textContent, 'Latest line');
        f.process({ type: 'tool-call', turn: 1, callId: 'call', name: 'bash', summary: 'Inspect workspace', detail: 'pwd' });
        const tool = segment.querySelector('.tool')!;
        assert.equal(tool.querySelector('.row-title')!.textContent, 'Bash');
        assert.equal(tool.querySelector('.row-summary')!.textContent, 'Inspect workspace');
        assert.equal(tool.querySelector('.row-detail')!.textContent, 'pwd');
        f.process({ type: 'context', turn: 1, id: 'ctx', label: 'Background job', summary: 'Job finished', detail: 'source command' });
        const context = segment.querySelector('.context')!;
        assert.equal(context.querySelector('.row-icon')!.textContent, '↧');
        assert.equal(context.querySelector('.row-title')!.textContent, 'Background job');
        assert.equal(context.querySelector('.row-summary')!.textContent, 'Job finished');
        f.process({ type: 'turn-end', turn: 1, reason, time: 1000 });
        assert.equal(segment.open, false);
        assert.equal(segment.querySelector(':scope > summary')!.textContent, 'Reasoning · 1 note · 1 tool call · 1 context injection');
        f.presenter.dispose();
    }
});

test('reasoning-token progress is a stable informational row, not a disclosure', () => {
    const f = fixture();
    const status = { type: 'status', turn: 1, id: 'tokens', step: 1, kind: 'reasoning-token-progress', basis: 'estimated' };
    f.process({ ...status, deltaTokens: 1200 });
    const row = f.root.querySelector('.process-status-row')!;
    assert.equal(row.tagName, 'DIV');
    assert.equal(row.querySelector('summary'), null);
    assert.equal(row.querySelector('.row-icon')!.textContent, '◌');
    assert.equal(row.querySelector('.row-title')!.textContent, 'Thinking');
    assert.equal(row.querySelector('.row-summary')!.textContent, '~1,200 reasoning tokens');
    assert.equal(f.root.querySelector('.turn-process > summary')!.textContent, 'Thinking · ~1,200 estimated tokens…');
    f.process({ ...status, basis: 'reported', totalTokens: 1400 });
    assert.equal(f.root.querySelector('.process-status-row'), row);
    assert.equal(row.querySelector('.row-summary')!.textContent, '1,400 reasoning tokens');
    f.presenter.dispose();
});

test('counts stay local to chronological segments and recompute after prepend joins', () => {
    const f = fixture();
    f.process({ type: 'tool-call', turn: 1, callId: 'tail', name: 'bash', detail: 'tail' });
    const retained = f.root.querySelector('.turn-process');
    f.presenter.event({ type: 'historyPrependStart', args: [] });
    f.process({ type: 'tool-call', turn: 1, callId: 'older', name: 'read', detail: 'older' });
    f.presenter.event({ type: 'historyPrependEnd', args: [] });
    assert.equal(f.root.querySelector('.turn-process'), retained);
    assert.equal(retained!.querySelector('summary')!.textContent, '2 tool calls · 2 running…');
    f.presenter.event({ type: 'history', args: ['assistant', 'Intermediate reply', 0, 1, 1] });
    f.process({ type: 'context', turn: 1, id: 'ctx', label: 'Context', summary: 'Delivered', detail: 'body' });
    const segments = f.root.querySelectorAll('.turn-process');
    assert.equal(segments.length, 2);
    assert.equal(segments[0].querySelector('summary')!.textContent, '2 tool calls');
    assert.equal(segments[1].querySelector('summary')!.textContent, '1 context injection…');
    f.presenter.dispose();
});

test('restored process disclosure choice survives completion without replacing rich header nodes', () => {
    const f = fixture();
    f.presenter.viewingState = { 'turn:1': true };
    f.process({ type: 'reasoning', turn: 1, id: 'r', append: false, text: 'Reason' });
    const root = f.root.querySelector<HTMLDetailsElement>('.turn-process')!;
    const chevron = root.querySelector('.chevron');
    f.process({ type: 'turn-end', turn: 1, reason: 'completed', time: 1000 });
    assert.equal(root.open, true);
    assert.equal(root.querySelector('.chevron'), chevron);
    assert.equal(root.querySelector('summary')!.textContent, 'Reasoning · 1 note');
    f.presenter.dispose();
});

test('rich row previews and bodies always treat source text literally', () => {
    const f = fixture();
    f.process({ type: 'tool-call', turn: 1, callId: 'call', name: 'bash', summary: '<img src=x onerror=alert(1)>', detail: '<script>bad()</script>' });
    assert.equal(f.root.querySelector('img,script'), null);
    assert.equal(f.root.querySelector('.row-summary')!.textContent, '<img src=x onerror=alert(1)>');
    f.presenter.dispose();
});
