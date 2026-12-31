import { randomUUID } from 'node:crypto';
import { DshClient, DshSessionBrowser, isGoalCommand, type DshCommandResult, type DshQueuedPrompt, type DshOutputSink } from '../../../vscode/src/dshClient';

/** Connector-owned projection adapter; DSH remains the authoritative state owner. */
export interface AdapterOptions {
  origin: string;
  cookie: string;
  clientModule: string;
  emit(clientId: string, channelId: string, event: { type: string; args: unknown[] }): void;
}

interface Chat {
  executeGoalCommand?(line: string): Promise<DshCommandResult>;
  prompt(text: string, requestId: string, mode?: 'queue' | 'steer'): Promise<void>;
  removeQueued?(itemId: string, takeBack: boolean): Promise<DshQueuedPrompt>;
  steerQueued?(itemId: string): Promise<void>;
  stopAndClearQueue?(): Promise<{ removed: DshQueuedPrompt[]; failed: number; cancelFailed: boolean }>;
  cancel(): Promise<void>;
  loadOlder(): Promise<void>;
  selectModel(selection: { provider: string; model: string; reasoningEffort?: string }): Promise<void>;
  answerApproval(token: string, outcome: 'allowed-once' | 'rejected'): boolean;
  dispose(): void;
}
interface Browser {
  snapshot(): unknown;
  search?(query: string, workspace: undefined, signal: AbortSignal): Promise<unknown>;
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

function selectionString(value: unknown, name: string): string {
  const result = string(value, name);
  if (!result.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(result)) throw new Error(`Invalid ${name}`);
  return result;
}

/** Whitelisted wire projection excludes restored image data and arbitrary backend fields. */
function safeQueueItem(item: DshQueuedPrompt) {
  const bounded = (value: string, max = 256) => value.slice(0, max);
  return { id: bounded(item.id),
    ...(item.requestId === undefined ? {} : { requestId: bounded(item.requestId) }),
    sourceKind: item.sourceKind,
    ...(item.contextLabel === undefined ? {} : { contextLabel: bounded(item.contextLabel) }),
    text: bounded(item.text, 64 * 1024), textOnly: item.textOnly,
    takeBackAvailable: item.takeBackAvailable && item.images.length === 0, placement: item.placement,
    images: item.images.slice(0, 64).map(image => ({ attachmentId: bounded(image.attachmentId),
      mediaType: image.mediaType, bytes: image.bytes, width: image.width, height: image.height,
      ...(image.name === undefined ? {} : { name: bounded(image.name) }) })),
  };
}

/** Browser hits include full session metadata; only forward the fields needed to render matches. */
function searchResult(value: unknown) {
  const { items, hasMore, indexing } = record(value);
  if (!Array.isArray(items) || items.length > 40 || typeof hasMore !== 'boolean' || typeof indexing !== 'boolean') {
    throw new Error('Invalid session search result');
  }
  const hits = items.map(item => {
    const { sessionId, snippet, titleMatch } = record(item);
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || typeof snippet !== 'string' || snippet.length > 480 || typeof titleMatch !== 'boolean') {
      throw new Error('Invalid session search hit');
    }
    return { sessionId, snippet, titleMatch };
  });
  return { items: hits, hasMore, indexing };
}

/** Creates a lazy adapter. Construction alone never connects to DSH. */
export function createAdapter(options: AdapterOptions, constructors: AdapterClients = clients) {
  const channels = new Map<string, Map<string, { active: boolean; chat: Promise<Chat>; released: boolean; running: boolean; compacting: boolean; queue: Map<string, boolean> | undefined }>>();
  const closedClients = new Set<string>();
  const searches = new Map<string, AbortController>();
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
    searches.get(clientId)?.abort();
    searches.delete(clientId);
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
        const snapshot = current.snapshot();
        return typeof current.search === 'function' ? { ...record(snapshot), sessionSearch: true } : snapshot;
      }
      if (operation === 'sessions.search') {
        fields(payload, ['query']);
        const query = string(payload.query, 'query', 500);
        if (!query.trim() || query.includes('\0')) throw new Error('Invalid query');
        searches.get(clientId)?.abort();
        const controller = new AbortController();
        searches.set(clientId, controller);
        try {
          const current = await list();
          controller.signal.throwIfAborted();
          if (typeof current.search !== 'function') throw new Error('Session search is unsupported by this runtime');
          const result = await current.search(query, undefined, controller.signal);
          controller.signal.throwIfAborted();
          return searchResult(result);
        } finally {
          if (searches.get(clientId) === controller) searches.delete(clientId);
        }
      }
      if (operation === 'session.attach') {
        fields(payload, ['sessionId', 'channelId']);
        const sessionId = string(payload.sessionId, 'sessionId');
        const channelId = string(payload.channelId, 'channelId');
        let owned = channels.get(clientId);
        if (owned === undefined) channels.set(clientId, owned = new Map());
        if (owned.has(channelId)) throw new Error('Session channel is already attached');
        if (owned.size >= 8) throw new Error('Session channel limit reached');
        const entry = { active: true, released: false, running: false, compacting: false,
          queue: undefined as Map<string, boolean> | undefined, chat: new Promise<Chat>(() => {}) };
        owned.set(channelId, entry);
        const sink = Object.fromEntries(sinkMethods.map(type => [type, (...args: unknown[]) => {
          if (!entry.active || disposed) return;
          if (type === 'reset') entry.queue = undefined;
           if (type === 'queue') {
             const items = args[0] as readonly DshQueuedPrompt[];
             entry.queue = new Map(items.map(item => [item.id, !item.textOnly || item.images.length > 0]));
           }
           if (type === 'running') entry.running = args[0] === true;
          if (type === 'compacting') entry.compacting = args[0] === true;
          options.emit(clientId, channelId, { type, args });
        }])) as unknown as DshOutputSink;
        entry.chat = Promise.resolve().then(() => constructors.chat(options, sessionId, sink));
        try {
          const chat = await entry.chat;
          if (!entry.active || disposed) { release(entry); throw new Error('Session attachment was closed'); }
          const queueSupported = [chat.removeQueued, chat.steerQueued, chat.stopAndClearQueue]
            .every(method => typeof method === 'function');
          options.emit(clientId, channelId, { type: 'remoteCapabilities', args: [{
            modelSelection: typeof chat.selectModel === 'function', queue: queueSupported,
            steering: queueSupported, stopClearsQueue: queueSupported,
            goalCommand: typeof chat.executeGoalCommand === 'function',
          }] });
          return { channelId, sessionId };
        } catch (error) {
          entry.active = false;
          if (owned.get(channelId) === entry) owned.delete(channelId);
          throw error;
        }
      }
      if (!['session.detach', 'session.send', 'session.stop', 'session.history', 'session.approval',
        'session.model.select', 'session.queue.remove', 'session.queue.steer'].includes(operation)) {
        throw new Error('Unsupported connector operation');
      }
      fields(payload, operation === 'session.send' ? ['channelId', 'text', 'mode']
        : operation === 'session.queue.remove' ? ['channelId', 'itemId', 'takeBack']
          : operation === 'session.queue.steer' ? ['channelId', 'itemId']
        : operation === 'session.approval' ? ['channelId', 'token', 'outcome']
          : operation === 'session.model.select' ? ['channelId', 'provider', 'model', 'reasoningEffort'] : ['channelId']);
      const channelId = string(payload.channelId, 'channelId');
      const entry = channel(clientId, channelId);
      if (operation === 'session.detach') {
        entry.active = false;
        channels.get(clientId)?.delete(channelId);
        release(entry);
        return {};
      }
      if (operation === 'session.model.select') {
        const selection = { provider: selectionString(payload.provider, 'provider'),
          model: selectionString(payload.model, 'model'),
          ...(Object.hasOwn(payload, 'reasoningEffort')
            ? { reasoningEffort: selectionString(payload.reasoningEffort, 'reasoningEffort') } : {}) };
        const chat = await activeChat(clientId, entry);
        if (typeof chat.selectModel !== 'function') throw new Error('Model selection is unsupported by this runtime');
        if (entry.running || entry.compacting) throw new Error('Cannot select a model while the session is running or compacting');
        await chat.selectModel(selection);
        return { accepted: true };
      }
      if (operation === 'session.send') {
        const text = string(payload.text, 'text', 64 * 1024);
        const line = text.trim();
        if (!line) throw new Error('Prompt text must not be blank');
        const mode = Object.hasOwn(payload, 'mode') ? payload.mode : 'queue';
        // Both signals are required: legacy senders must neither mutate goals nor prompt the model.
        if (mode === 'goal' || isGoalCommand(line)) {
          if (mode !== 'goal' || !isGoalCommand(line)) throw new Error('Expected explicit /goal command mode and text');
          const chat = await activeChat(clientId, entry);
          if (typeof chat.executeGoalCommand !== 'function') throw new Error('/goal is unsupported by this runtime');
          const result = record(await chat.executeGoalCommand(line));
          if ((result.kind !== 'success' && result.kind !== 'error') ||
            (result.text !== undefined && (typeof result.text !== 'string' || result.text.length > 64 * 1024))) {
            throw new Error('Invalid /goal result');
          }
          return { kind: result.kind, ...(result.text === undefined ? {} : { text: result.text }) };
        }
        if (mode !== 'queue' && mode !== 'steer') throw new Error('Invalid prompt mode');
        const chat = await activeChat(clientId, entry);
        const requestId = randomUUID();
        await chat.prompt(text, requestId, mode);
        return { requestId };
      }
      if (operation === 'session.approval') {
        const token = string(payload.token, 'token');
        if (payload.outcome !== 'allowed-once' && payload.outcome !== 'rejected') throw new Error('Invalid approval outcome');
        return { accepted: (await activeChat(clientId, entry)).answerApproval(token, payload.outcome) };
      }
      const chat = await activeChat(clientId, entry);
      if (operation === 'session.queue.remove') {
        const itemId = string(payload.itemId, 'itemId');
        if (Object.hasOwn(payload, 'takeBack') && typeof payload.takeBack !== 'boolean') throw new Error('Invalid takeBack');
        const takeBack = payload.takeBack === true;
        if (typeof chat.removeQueued !== 'function') throw new Error('Queue removal is unsupported by this runtime');
        // Projection cache only guards unsupported image restoration; DshClient owns queue eligibility.
        if (takeBack && entry.queue?.get(itemId) !== false) {
          throw new Error('Text-only take-back requires a known queued message without images');
        }
        return safeQueueItem(await chat.removeQueued(itemId, takeBack));
      }
      if (operation === 'session.queue.steer') {
        const itemId = string(payload.itemId, 'itemId');
        if (typeof chat.steerQueued !== 'function') throw new Error('Queue steering is unsupported by this runtime');
        if (!entry.running) throw new Error('Queue steering requires a running session');
        await chat.steerQueued(itemId);
        return { accepted: true };
      }
      if (operation === 'session.stop') {
        if (typeof chat.stopAndClearQueue === 'function') {
          const result = await chat.stopAndClearQueue();
          return { removed: result.removed.map(safeQueueItem), failed: result.failed, cancelFailed: result.cancelFailed };
        }
        await chat.cancel();
      }
      else await chat.loadOlder();
      return {};
    },
    closeClient,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const clientId of new Set([...channels.keys(), ...searches.keys()])) closeClient(clientId);
      if (browser !== undefined) void browser.then(current => current.dispose(), () => {}).catch(() => {
        // Disposal must not wait for an unavailable Host or failed construction.
      });
    },
  };
}
