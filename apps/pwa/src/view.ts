import MarkdownIt from 'markdown-it';
import { record } from './protocol';
const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false });
// Remote images are not loaded: avoid leaking session text or browser identity to third parties.
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
export function renderMarkdown(element: HTMLElement, text: string) {
  // Only the maintained parser's escaped, HTML-disabled output reaches this sink.
  element.innerHTML = markdown.render(text);
  for (const a of element.querySelectorAll('a')) { a.setAttribute('rel', 'noopener noreferrer'); a.setAttribute('target', '_blank'); }
}
export class ChatView {
  private stream?: HTMLElement;
  private prepend = false;
  private prefix: HTMLElement[] = [];
  private approvals = new Map<string, HTMLElement>();
  private streamText = '';
  constructor(private root: HTMLElement, private approve: (token: string, outcome: 'allowed-once' | 'rejected') => void, private running: (v: boolean) => void, private status: (s: string) => void) {}
  reset() { this.root.replaceChildren(); this.stream = undefined; this.streamText = ''; this.prepend = false; this.prefix = []; this.approvals.clear(); this.running(false); }
  private preserve(update: () => void) {
    const top = this.root.scrollTop, height = this.root.scrollHeight;
    const bottom = height - top - this.root.clientHeight < 48;
    update();
    this.root.scrollTop = bottom ? this.root.scrollHeight : top;
  }
  private message(role: string, text: string) {
    const article = document.createElement('article'); article.className = role;
    const label = document.createElement('strong'); label.textContent = role;
    const body = document.createElement('div'); renderMarkdown(body, text); article.append(label, body);
    if (this.prepend) this.prefix.push(article); else this.preserve(() => this.root.append(article));
    return body;
  }
  event(value: unknown) {
    if (!record(value) || typeof value.type !== 'string' || !Array.isArray(value.args)) { this.status('Invalid session event'); return; }
    const a = value.args;
    switch (value.type) {
      case 'reset': this.reset(); break;
      case 'history': if (['user','assistant','error'].includes(String(a[0])) && typeof a[1] === 'string') this.message(String(a[0]), a[1]); break;
      case 'userCommitted': if (typeof a[1] === 'string') this.message('user', a[1]); break;
      case 'historyPrependStart': this.prepend = true; this.prefix = []; break;
      case 'historyPrependEnd': { const top = this.root.scrollTop, height = this.root.scrollHeight; this.root.prepend(...this.prefix); this.root.scrollTop = top + this.root.scrollHeight - height; this.prefix = []; this.prepend = false; break; }
      case 'assistantStart': this.streamText = ''; this.stream = this.message('assistant', ''); break;
      case 'assistantDelta': if (typeof a[0] === 'string') { this.stream ??= this.message('assistant', ''); this.streamText += a[0]; this.preserve(() => renderMarkdown(this.stream!, this.streamText)); } break;
      case 'assistantAbandoned': this.stream?.parentElement?.remove(); this.stream = undefined; this.streamText = ''; break;
      case 'running': if (typeof a[0] === 'boolean') this.running(a[0]); break;
      case 'status': if (typeof a[0] === 'string') this.status(a[0]); break;
      case 'process': this.process(a[0]); break;
      case 'queue': if (Array.isArray(a[0])) this.status(`${a[0].length} queued prompt(s)`); break;
    }
  }
  private process(v: unknown) {
    if (!record(v)) return;
    if (v.type === 'approval-decided' && typeof v.id === 'string') { this.approvals.get(v.id)?.remove(); this.approvals.delete(v.id); }
    if (v.type === 'approval-pending' && typeof v.token === 'string') {
      this.approvals.get(v.token)?.remove(); this.approvals.delete(v.token);
      if (v.state !== 'answerable') return;
      const box = document.createElement('article'); box.className = 'approval';
      const label = document.createElement('p'); label.textContent = `Approval: ${typeof v.toolName === 'string' ? v.toolName : 'tool'} — ${typeof v.reason === 'string' ? v.reason : 'Review before allowing'}`; box.append(label);
      for (const [text, outcome] of [['Allow once','allowed-once'],['Reject','rejected']] as const) {
        const button = document.createElement('button'); button.textContent = text;
        button.onclick = () => { for (const b of box.querySelectorAll('button')) b.disabled = true; this.approve(v.token as string, outcome); }; box.append(button);
      }
      this.approvals.set(v.token, box); this.preserve(() => this.root.append(box));
    } else if (['tool-call', 'tool-result', 'reasoning'].includes(String(v.type))) {
      const text = typeof v.detail === 'string' ? v.detail : typeof v.text === 'string' ? v.text : typeof v.summary === 'string' ? v.summary : '';
      // Process detail is plain text, never HTML or a command.
      const details = document.createElement('details'), summary = document.createElement('summary'), body = document.createElement('pre');
      summary.textContent = typeof v.name === 'string' ? v.name : String(v.type); body.textContent = text; details.append(summary, body); this.preserve(() => this.root.append(details));
    }
  }
}
