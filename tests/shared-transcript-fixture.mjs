import { createRequire } from 'node:module';
import { TranscriptPresenter, createMarkdownRenderer } from '../ui/chat/lib/index.js';
const require = createRequire(new URL('../ui/chat/package.json', import.meta.url));
const { JSDOM } = require('jsdom');

/** Exercise the actual browser presenter, not functions extracted from the VS Code shell. */
export function sharedTranscriptFixture(host = {}) {
  const dom = new JSDOM('<!doctype html><body><main id="output"></main></body>', { pretendToBeVisual: true });
  const root = dom.window.document.getElementById('output');
  const view = new TranscriptPresenter(root, { markdown: createMarkdownRenderer(), host, manageScroll: false });
  const process = event => view.event({ type: 'process', args: [event] });
  return { dom, root, view, process, row: id => root.querySelector(`[data-disclosure-id="${id}"]`),
    close() { view.dispose(); dom.window.close(); } };
}
