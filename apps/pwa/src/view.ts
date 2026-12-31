import { createMarkdownRenderer } from '../../../ui/chat/src/markdown';
import { TranscriptPresenter } from '../../../ui/chat/src/transcript';
import type { ApprovalOutcome } from '../../../ui/chat/src/host';
import { SessionInsights, ReadonlyQueue } from '../../../ui/chat/src/insights';
import { record } from './protocol';
const markdown = createMarkdownRenderer('browser');
export function renderMarkdown(element: HTMLElement, text: string) { element.innerHTML = markdown.render(text); }

/** PWA shell adapter; all transcript display is shared with the VS Code webview. */
export class ChatView extends TranscriptPresenter {
  private insights?: SessionInsights;
  private queueView?: ReadonlyQueue;
  private queueItems: unknown[] = [];
  constructor(root: HTMLElement, approve: (token: string, outcome: ApprovalOutcome) => Promise<boolean | { accepted: boolean }>,
    running: (value: boolean) => void, status: (text: string) => void, history?: (hasMore: boolean) => void, onMutation?: () => void, interactiveQueue = false) {
    const copy = async (text: string) => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Unavailable');
        await navigator.clipboard.writeText(text);
      } catch { status('Clipboard unavailable. Select and copy the text manually.'); }
    };
    super(root, {
      markdown,
      host: {
        answerApproval: approve,
        copy,
        copyHtml: async (html, source) => {
          if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
            await copy(source); status('HTML clipboard is unavailable; Markdown copy was attempted.'); return;
          }
          try { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([source], { type: 'text/plain' }) })]); }
          catch { status('Clipboard access denied. Select and copy the text manually.'); }
        },
        openExternal: async url => { window.open(url, '_blank', 'noopener,noreferrer'); },
      },
      onRunning: running, onStatus: status, onHistoryState: history, onMutation,
      optionalTheme: () => 'default',
      loadMermaid: async () => (await import(new URL('./mermaid.js', document.baseURI).href)).default,
      loadMath: async () => (await import(new URL('./math.js', document.baseURI).href)).default,
    });
    const extras = root.ownerDocument.getElementById('session-extras');
    const queueRoot = root.ownerDocument.getElementById('queue-preview');
    if (extras) {
      this.insights = new SessionInsights(extras);
      const details = extras.querySelector('details');
      if (details) details.open = true;
    }
    if (queueRoot && !interactiveQueue) this.queueView = new ReadonlyQueue(queueRoot);
  }
  override event(value: unknown): void {
    super.event(value);
    this.insights?.event(value);
    if (record(value) && value.type === 'queue' && Array.isArray(value.args) && Array.isArray(value.args[0])) this.queueItems = value.args[0];
    this.queueView?.update(this.queueItems, this.pendingContextIds);
  }
  override reset(): void { super.reset(); this.queueItems = []; this.insights?.reset(); this.queueView?.reset(); }
  override dispose(): void { super.dispose(); this.insights?.dispose(); this.queueView?.dispose(); }
}
