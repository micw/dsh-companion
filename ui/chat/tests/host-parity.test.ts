import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createMarkdownRenderer } from '../src/markdown';
import { TranscriptPresenter } from '../src/transcript';

/** Both shells use the same presenter; only host actions, theme and scroll ownership differ. */
test('VS Code and PWA project the same canonical live/restore transcript into equivalent content', () => {
  const dom = new JSDOM('<main id="editor"></main><main id="mobile"></main>');
  const editor = dom.window.document.getElementById('editor')!;
  const mobile = dom.window.document.getElementById('mobile')!;
  const a = new TranscriptPresenter(editor, { markdown: createMarkdownRenderer(), manageScroll: false });
  const b = new TranscriptPresenter(mobile, { markdown: createMarkdownRenderer(), manageScroll: true });
  const sequence = [
    { type: 'reset', args: [] },
    { type: 'process', args: [{ type: 'turn-start', turn: 1, time: 1 }] },
    { type: 'history', args: ['user', 'literal **prompt**', 2, 1, 1] },
    { type: 'process', args: [{ type: 'tool-call', turn: 1, callId: 'one', name: 'read', summary: 'Read source', detail: '{"file_path":"src/a.ts"}' }] },
    { type: 'process', args: [{ type: 'tool-result', turn: 1, callId: 'one', detail: 'Safe source result', isError: false }] },
    { type: 'history', args: ['assistant', '## Answer\n\n| A | B |\n|---|---|\n| x | y |', 3, 1, 1] },
    { type: 'process', args: [{ type: 'turn-summary', turn: 1, summary: { completedAt: 4, runMs: 1000, reason: 'completed', usage: { uncachedInputTokens: 10, outputTokens: 2, totalTokens: 12 } } }] },
    { type: 'process', args: [{ type: 'turn-end', turn: 1, time: 4, reason: 'completed', replay: true, seq: 5 }] },
  ];
  try {
    for (const event of sequence) { a.event(event); b.event(event); }
    a.flush(); b.flush();
    const content = (root: HTMLElement) => [...root.children].map(node => ({ tag: node.tagName, role: (node as HTMLElement).dataset.role, text: node.textContent }));
    assert.deepEqual(content(editor), content(mobile));
    assert.equal(editor.querySelector('.message.user .role')?.textContent, 'You');
    assert.match(editor.querySelector('.message.user .body')!.textContent!, /\*\*prompt\*\*/);
    assert.equal(editor.querySelectorAll('.tool-result').length, 1);
    assert.equal(editor.querySelectorAll('table').length, 1);
    assert.equal(editor.querySelectorAll('.turn-summary-footer').length, 1);
  } finally { a.dispose(); b.dispose(); dom.window.close(); }
});
