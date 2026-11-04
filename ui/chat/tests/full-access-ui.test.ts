import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TranscriptPresenter } from '../src/transcript';
import type { FullAccessApprovalStatus } from '../src/host';
function fixture() {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main')!;
    let capable = true;
    let resolve!: (result: { status: FullAccessApprovalStatus }) => void;
    const presenter = new TranscriptPresenter(root, { markdown: { render: s => s }, host: {
        answerApproval: async () => true,
        canApproveWithFullAccess: () => capable,
        approveWithFullAccess: () => new Promise(r => { resolve = r; }),
    } });
    const process = (event: unknown) => presenter.event({ type: 'process', args: [event] });
    const asked = () => process({ type: 'approval-asked', turn: 1, id: 'a', toolName: 'edit', callId: 'c' });
    const pending = () => process({ type: 'approval-pending', turn: 1, token: 't', toolName: 'edit', callId: 'c', state: 'answerable' });
    return { root, presenter, process, asked, pending, capability: (v: boolean) => { capable = v; presenter.refreshHostCapabilities(); }, finish: (status: FullAccessApprovalStatus) => resolve({ status }), button: () => [...root.querySelectorAll('button')].find(b => b.textContent!.startsWith('Full Access'))! };
}
test('full access cancellation restores only live request and refresh preserves existing holders', async () => {
    const f = fixture(); f.asked();
    assert.equal((f.root.querySelector('.approval-panel') as HTMLElement).hidden, true);
    f.capability(false); f.pending(); assert.equal(f.button(), undefined);
    f.capability(true); const button = f.button(); button.click();
    assert.ok([...f.root.querySelectorAll('button')].every(b => b.disabled));
    f.finish('cancelled'); await Promise.resolve();
    assert.equal(f.button(), button); assert.equal(button.disabled, false);
    assert.equal(f.root.querySelector('.approval-badge')!.textContent, 'Waiting for approval');
    f.capability(false); assert.equal(button.hidden, true);
    f.presenter.dispose();
});
test('accepted stays pending until canonical decision and late results never overwrite it', async () => {
    for (const before of [false, true]) {
        const f = fixture(); f.asked(); f.pending(); f.button().click();
        if (before) f.process({ type: 'approval-decided', turn: 1, id: 'a', outcome: 'rejected' });
        f.finish(before ? 'cancelled' : 'accepted'); await Promise.resolve();
        assert.equal(f.root.querySelector('.approval-badge')!.textContent, before ? 'Rejected' : 'Decision pending…');
        if (!before) f.process({ type: 'approval-decided', turn: 1, id: 'a', outcome: 'allowed-once' });
        assert.equal((f.root.querySelector('.approval-panel') as HTMLElement).hidden, true);
        f.presenter.dispose();
    }
});
test('reset ignores late result and closed panels retain subject and badge without empty box', async () => {
    const f = fixture(); f.asked(); f.pending(); f.button().click(); f.presenter.reset();
    f.finish('cancelled'); await Promise.resolve(); assert.equal(f.root.children.length, 0);
    f.asked(); f.pending(); f.process({ type: 'approval-pending', turn: 1, token: 't', toolName: 'edit', callId: 'c', state: 'closed' });
    assert.equal((f.root.querySelector('.approval-panel') as HTMLElement).hidden, true);
    assert.match(f.root.textContent!, /Edit file/); assert.ok(f.root.querySelector('.approval-badge'));
    f.presenter.dispose();
});
