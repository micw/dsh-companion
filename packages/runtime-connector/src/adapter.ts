import { randomUUID } from 'node:crypto';
import { DshClient, DshSessionBrowser, type DshOutputSink } from '../../../vscode/src/dshClient';

/** Connector-owned projection adapter; DSH remains the authoritative state owner. */
export interface AdapterOptions {
  origin: string;
  cookie: string;
  clientModule: string;
  emit(clientId: string, channelId: string, event: { type: string; args: unknown[] }): void;
}

interface Chat {
  prompt(text: string, requestId: string): Promise<void>;
  cancel(): Promise<void>;
  loadOlder(): Promise<void>;
  answerApproval(token: string, outcome: 'allowed-once' | 'rejected'): boolean;
  dispose(): void;
}
interface Browser {
  snapshot(): unknown;
  refresh(): Promise<void>;
  dispose(): Promise<void>;
}
/** Injectable construction seam for keyless connector tests. */
export interface AdapterClients {
  browser(options: AdapterOptions): Promise<Browser>;
  chat(options: AdapterOptions, sessionId: string, sink: DshOutputSink): Promise<Chat>;
}
const clients: AdapterClients = {
  browser: options => DshSessionBrowser.connect(options.cookie, options.clientModule, () => {}, options.origin),
  chat: (options, sessionId, sink) => DshClient.connect(options.cookie, undefined, sink,
    sessionId, options.clientModule, options.origin),
};

const sinkMethods = ['sessionCreated', 'sessionSummary', 'branchTitle', 'reset', 'history',
  'historyPrependStart', 'historyPrependEnd', 'historyState', 'modelCatalog', 'modelSelection',
  'contextPressure', 'sessionCost', 'providerAccounts', 'permissionSelection', 'compactAvailable',
  'compaction', 'compacting', 'assistantStart', 'assistantDelta', 'assistantAbandoned', 'assistantTime',
  'process', 'queue', 'running', 'status', 'submissionObserved', 'userCommitted'] as const;

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid operation payload');
  return value as Record<string, unknown>;
}
function string(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new Error(`Invalid ${name}`);
  return value;
}
function fields(payload: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(payload).some(key => !allowed.includes(key))) throw new Error('Unexpected operation field');
}

/** Creates a lazy adapter. Construction alone never connects to DSH. */
export function createAdapter(options: AdapterOptions, constructors: AdapterClients = clients) {
  const channels = new Map<string, Map<string, { active: boolean; chat: Promise<Chat>; released: boolean }>>();
  const closedClients = new Set<string>();
  function release(entry: { chat: Promise<Chat>; released: boolean }): void {
    if (entry.released) return;
    entry.released = true;
    void entry.chat.then(chat => chat.dispose(), () => {}).catch(() => {
      // Reference cleanup is best effort after its owner has disconnected.
    });
  }
  let browser: Promise<Browser> | undefined;
  let disposed = false;
  const list = () => {
    if (browser !== undefined) return browser;
    const attempt = Promise.resolve().then(() => constructors.browser(options));
    browser = attempt;
    void attempt.then(() => {}, () => {
      if (browser === attempt) browser = undefined;
    });
    return attempt;
  };
  function requireActive(clientId: string): void {
    if (disposed) throw new Error('Connector adapter is disposed');
    if (closedClients.has(clientId)) throw new Error('Connector client is closed');
  }
  async function activeChat(clientId: string, entry: { active: boolean; chat: Promise<Chat> }): Promise<Chat> {
    const chat = await entry.chat;
    requireActive(clientId);
    if (!entry.active) throw new Error('Session channel is not attached');
    return chat;
  }
  function channel(clientId: string, channelId: string) {
    const entry = channels.get(clientId)?.get(channelId);
    if (entry === undefined || !entry.active) throw new Error('Session channel is not attached');
    return entry;
  }
  function closeClient(clientId: string): void {
    closedClients.add(clientId);
    const owned = channels.get(clientId);
    channels.delete(clientId);
    for (const entry of owned?.values() ?? []) {
      entry.active = false;
      release(entry);
    }
  }
  return {
    async execute(clientId: string, operation: string, value: unknown): Promise<unknown> {
      if (disposed) throw new Error('Connector adapter is disposed');
      string(clientId, 'clientId');
      requireActive(clientId);
      const payload = record(value);
      if (operation === 'sessions.list') {
        fields(payload, []);
        const current = await list();
        requireActive(clientId);
        await current.refresh();
        requireActive(clientId);
        return current.snapshot();
      }
      if (operation === 'session.attach') {
        fields(payload, ['sessionId', 'channelId']);
        const sessionId = string(payload.sessionId, 'sessionId');
        const channelId = string(payload.channelId, 'channelId');
        let owned = channels.get(clientId);
        if (owned === undefined) channels.set(clientId, owned = new Map());
        if (owned.has(channelId)) throw new Error('Session channel is already attached');
        if (owned.size >= 8) throw new Error('Session channel limit reached');
        const entry = { active: true, released: false, chat: new Promise<Chat>(() => {}) };
        owned.set(channelId, entry);
        const sink = Object.fromEntries(sinkMethods.map(type => [type, (...args: unknown[]) => {
          if (entry.active && !disposed) options.emit(clientId, channelId, { type, args });
        }])) as unknown as DshOutputSink;
        entry.chat = Promise.resolve().then(() => constructors.chat(options, sessionId, sink));
        try {
          await entry.chat;
          if (!entry.active || disposed) { release(entry); throw new Error('Session attachment was closed'); }
          return { channelId, sessionId };
        } catch (error) {
          entry.active = false;
          if (owned.get(channelId) === entry) owned.delete(channelId);
          throw error;
        }
      }
      if (!['session.detach', 'session.send', 'session.stop', 'session.history', 'session.approval'].includes(operation)) {
        throw new Error('Unsupported connector operation');
      }
      fields(payload, operation === 'session.send' ? ['channelId', 'text']
        : operation === 'session.approval' ? ['channelId', 'token', 'outcome'] : ['channelId']);
      const channelId = string(payload.channelId, 'channelId');
      const entry = channel(clientId, channelId);
      if (operation === 'session.detach') {
        entry.active = false;
        channels.get(clientId)?.delete(channelId);
        release(entry);
        return {};
      }
      if (operation === 'session.send') {
        const text = string(payload.text, 'text', 64 * 1024);
        if (!text.trim()) throw new Error('Prompt text must not be blank');
        const requestId = randomUUID();
        await (await activeChat(clientId, entry)).prompt(text, requestId);
        return { requestId };
      }
      if (operation === 'session.approval') {
        const token = string(payload.token, 'token');
        if (payload.outcome !== 'allowed-once' && payload.outcome !== 'rejected') throw new Error('Invalid approval outcome');
        return { accepted: (await activeChat(clientId, entry)).answerApproval(token, payload.outcome) };
      }
      const chat = await activeChat(clientId, entry);
      if (operation === 'session.stop') await chat.cancel();
      else await chat.loadOlder();
      return {};
    },
    closeClient,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const clientId of [...channels.keys()]) closeClient(clientId);
      if (browser !== undefined) void browser.then(current => current.dispose(), () => {}).catch(() => {
        // Disposal must not wait for an unavailable Host or failed construction.
      });
    },
  };
}
