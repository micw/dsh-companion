import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  DshSessionBrowser, type DshSessionListEntry,
} from './dshClient';
import { basename } from 'node:path';
import { sessionWorkspaceKind } from './sessionWorkspace';
import { RuntimeProgress, runtimePhaseText } from './runtimeProgress';

interface SidebarMessage {
  readonly type: 'ready' | 'newChat' | 'refresh' | 'openSession' | 'search' | 'outlineExpanded';
  readonly expanded?: boolean;
  readonly sessionId?: string;
  readonly query?: string;
  readonly requestId?: number;
  readonly allWorkspaces?: boolean;
}

/** Supplies the DSH-backed Session list and full-text search inside a sidebar Webview. */
export class SessionSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private browserPromise: Promise<DshSessionBrowser> | undefined;
  private browser: DshSessionBrowser | undefined;
  private view: vscode.WebviewView | undefined;
  private receive: vscode.Disposable | undefined;
  private activeSessionId: string | undefined;
  private readonly continuingGoals = new Set<string>();
  private readonly outlineRequests = new Map<string, { requestId: number; controller: AbortController }>();
  private searchRequest = 0;
  private searchController: AbortController | undefined;
  private refreshQueued = false;
  private disposed = false;
  private runtimePending = true;
  private readonly unsubscribeProgress: () => void;
  private readonly workspaceChange = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    this.post({ type: 'workspaceChanged' });
    void this.publish();
  });

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connect: (onDidChange: () => void) => Promise<DshSessionBrowser>,
    private readonly runtimeProgress?: RuntimeProgress,
    private readonly forkCut?: (sessionId: string) => number | undefined,
  ) {
    this.unsubscribeProgress = runtimeProgress?.subscribe(phase => {
      if (this.runtimePending && this.browser === undefined && !this.disposed) {
        this.post({ type: 'status', phase: 'connecting', text: runtimePhaseText[phase] });
      }
    }) ?? (() => {});
  }

  /** Switches from runtime startup to the DSH Session connection. */
  runtimeReady(success = true): void {
    this.runtimePending = false;
    this.unsubscribeProgress();
    if (success && this.browser === undefined && !this.disposed) {
      this.post({ type: 'status', phase: 'connecting', text: 'Connecting to DSH…' });
    }
  }

  /** Configures the sidebar surface and starts its list-only canonical Client graph. */
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.cancelOutlines();
    const mediaRoot = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    view.webview.html = sidebarHtml(
      view.webview,
      vscode.Uri.joinPath(mediaRoot, 'sessions.js'),
      vscode.Uri.joinPath(mediaRoot, 'sessions.css'),
    );
    this.receive?.dispose();
    this.receive = view.webview.onDidReceiveMessage((value: unknown) => {
      const message = parseSidebarMessage(value);
      if (message === undefined) return;
      if (message.type === 'ready') {
        this.cancelOutlines();
        void this.publish();
      }
      if (message.type === 'outlineExpanded') {
        const { sessionId, requestId, expanded } = message;
        if (expanded) void this.loadOutline(sessionId!, requestId!);
        else {
          const pending = this.outlineRequests.get(sessionId!);
          if (pending !== undefined && pending.requestId === requestId) {
            pending.controller.abort();
            this.outlineRequests.delete(sessionId!);
          }
        }
      }
      if (message.type === 'newChat') void vscode.commands.executeCommand('dshCompanion.newChatEditor');
      if (message.type === 'refresh') void this.refresh().catch(() => {});
      if (message.type === 'openSession' && message.sessionId !== undefined) {
        void vscode.commands.executeCommand('dshCompanion.openSession', message.sessionId);
      }
      if (message.type === 'search' && message.query !== undefined) void this.search(message.query, message.requestId!, message.allWorkspaces!);
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (this.view === view && !view.visible) this.cancelOutlines();
    });
    view.onDidDispose(() => {
      visibility.dispose();
      if (this.view !== view) return;
      this.receive?.dispose();
      this.receive = undefined;
      this.view = undefined;
      this.searchController?.abort();
      this.cancelOutlines();
    });
    void this.publish();
  }

  /** Re-pulls the Host-authoritative Session list and reports failures inside the view. */
  async refresh(): Promise<void> {
    this.post({ type: 'status', phase: 'refreshing', text: 'Refreshing sessions…' });
    try {
      await this.withViewProgress(async () => (await this.ensureBrowser()).refresh());
      await this.publish();
    } catch (error) {
      this.postError(error);
      throw error;
    }
  }

  /** Coalesces editor-originated list refreshes, including changes during initial connection. */
  requestRefresh(): void {
    if ((this.browser === undefined && this.browserPromise === undefined) || this.refreshQueued || this.disposed) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      if (this.disposed) return;
      const target = this.browser ?? this.browserPromise;
      if (target === undefined) return;
      void Promise.resolve(target).then(browser => browser.refresh()).then(
        () => this.publish(),
        error => { console.warn('DSH Session sidebar refresh failed', error); },
      );
    });
  }

  /** Keep an open editor's existing activity marker through gaps between autonomous rounds. */
  setGoalContinuing(sessionId: string, active: boolean): void {
    if (this.disposed || this.continuingGoals.has(sessionId) === active) return;
    if (active) this.continuingGoals.add(sessionId);
    else this.continuingGoals.delete(sessionId);
    if (this.view) void this.publish();
  }

  /** Marks the Session shown by the active Companion editor. */
  setActiveSession(sessionId: string | undefined): void {
    if (sessionId === this.activeSessionId) return;
    this.activeSessionId = sessionId;
    void this.publish();
  }

  private cancelOutlines(): void {
    for (const { controller } of this.outlineRequests.values()) controller.abort();
    this.outlineRequests.clear();
  }

  private async loadOutline(sessionId: string, requestId: number): Promise<void> {
    const send = (value: object) => this.post({ type: 'outline', sessionId, requestId, ...value });
    this.outlineRequests.get(sessionId)?.controller.abort();
    this.outlineRequests.delete(sessionId);
    if (this.outlineRequests.size >= 4) {
      send({ phase: 'busy' });
      return;
    }
    const controller = new AbortController();
    this.outlineRequests.set(sessionId, { requestId, controller });
    try {
      const browser = await this.ensureBrowser();
      controller.signal.throwIfAborted();
      const result = await browser.outline(sessionId, controller.signal, this.forkCut?.(sessionId));
      if (!controller.signal.aborted) send(result);
    } catch {
      if (!controller.signal.aborted) send({ phase: 'error' });
    } finally {
      if (this.outlineRequests.get(sessionId)?.controller === controller) this.outlineRequests.delete(sessionId);
    }
  }

  /** Focuses the persistent sidebar search field. */
  focusSearch(): void {
    this.post({ type: 'focusSearch' });
  }

  /** Releases the list-only canonical Client graph and Webview subscription. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.searchController?.abort();
    this.cancelOutlines();
    this.receive?.dispose();
    this.unsubscribeProgress();
    this.workspaceChange.dispose();
    const browser = this.browser;
    if (browser !== undefined) void browser.dispose();
    else void this.browserPromise?.then(value => value.dispose(), () => {});
  }

  private async publish(): Promise<void> {
    if (this.view === undefined || this.disposed) return;
    if (this.browser === undefined && this.browserPromise === undefined) {
      this.post({ type: 'status', phase: 'connecting', text: this.runtimePending && this.runtimeProgress
        ? runtimePhaseText[this.runtimeProgress.current] : 'Connecting to DSH…' });
    }
    try {
      const browser = this.browser ?? await this.withViewProgress(() => this.ensureBrowser());
      const snapshot = browser.snapshot();
      this.post({
        type: 'sessions',
        phase: snapshot.phase,
        activeSessionId: this.activeSessionId,
        sessions: snapshot.sessions.map(session => this.withWorkspace(session)),
      });
    } catch (error) {
      this.postError(error);
    }
  }

  private async search(value: string, requestId: number, allWorkspaces: boolean): Promise<void> {
    const query = value.trim();
    const request = ++this.searchRequest;
    this.searchController?.abort();
    if (query.length === 0) {
      this.post({ type: 'searchResults', query, requestId, items: [], hasMore: false, indexing: false });
      return;
    }
    const controller = new AbortController();
    this.searchController = controller;
    this.post({ type: 'searching', query, requestId });
    try {
      const browser = await this.ensureBrowser();
      if (request !== this.searchRequest || controller.signal.aborted) return;
      const result = await this.withViewProgress(() => browser.search(query, allWorkspaces ? undefined : vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [], controller.signal));
      if (request !== this.searchRequest || controller.signal.aborted) return;
      this.post({ type: 'searchResults', query, requestId, ...result, items: result.items.map(item => this.withWorkspace(item)) });
    } catch (error) {
      if (request !== this.searchRequest || controller.signal.aborted) return;
      this.post({
        type: 'searchFailed', query, requestId,
        text: 'Session discovery is unavailable. Try again or check the runtime configuration.',
      });
    }
  }

  private withWorkspace<T extends DshSessionListEntry>(session: T): T & { workspaceKind: 'local' | 'foreign' | 'unknown'; workspaceLabel?: string } {
    const roots = vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [];
    return {
      ...session,
      ...(this.continuingGoals.has(session.sessionId) ? { backgroundRunning: true } : {}),
      workspaceKind: sessionWorkspaceKind(session.cwd, roots),
      ...(session.cwd === undefined ? {} : { workspaceLabel: basename(session.cwd) || session.cwd }),
    };
  }

  private async ensureBrowser(): Promise<DshSessionBrowser> {
    if (this.disposed) throw new Error('The DSH Session browser is closed');
    if (this.browser !== undefined) return this.browser;
    if (this.browserPromise === undefined) {
      const pending = this.connect(() => { void this.publish(); });
      this.browserPromise = pending;
      void pending.catch(() => {
        if (this.browserPromise === pending) this.browserPromise = undefined;
      });
    }
    const browser = await this.browserPromise;
    if (this.disposed) {
      await browser.dispose();
      throw new Error('The DSH Session browser is closed');
    }
    this.browser = browser;
    return browser;
  }

  private post(message: object): void {
    void this.view?.webview.postMessage(message);
  }

  private withViewProgress<T>(task: () => Promise<T>): Promise<T> {
    return Promise.resolve(vscode.window.withProgress({ location: { viewId: 'dshCompanion.sessions' } }, task));
  }

  private postError(error: unknown): void {
    this.post({
      type: 'status', phase: 'error',
      text: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseSidebarMessage(value: unknown): SidebarMessage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const type = Reflect.get(value, 'type');
  if (!['ready', 'newChat', 'refresh', 'openSession', 'search', 'outlineExpanded'].includes(String(type))) return undefined;
  const keys = Object.keys(value);
  if (type === 'outlineExpanded') {
    const expanded = Reflect.get(value, 'expanded');
    const sessionId = Reflect.get(value, 'sessionId');
    const requestId = Reflect.get(value, 'requestId');
    return keys.length === 4 && typeof expanded === 'boolean' && typeof sessionId === 'string'
      && sessionId.length > 0 && sessionId.length <= 256 && typeof requestId === 'number'
      && Number.isSafeInteger(requestId) && requestId > 0 ? { type, expanded, sessionId, requestId } : undefined;
  }
  if (type === 'openSession') {
    const sessionId = Reflect.get(value, 'sessionId');
    return keys.length === 2 && typeof sessionId === 'string' && sessionId.length > 0
      ? { type, sessionId }
      : undefined;
  }
  if (type === 'search') {
    const query = Reflect.get(value, 'query');
    const requestId = Reflect.get(value, 'requestId');
    const allWorkspaces = Reflect.get(value, 'allWorkspaces');
    return keys.length === 4 && typeof query === 'string' && query.length <= 500
      && typeof requestId === 'number' && Number.isSafeInteger(requestId) && requestId > 0 && typeof allWorkspaces === 'boolean'
      ? { type, query, requestId, allWorkspaces }
      : undefined;
  }
  return keys.length === 1 ? { type: type as 'ready' | 'newChat' | 'refresh' } : undefined;
}

function sidebarHtml(webview: vscode.Webview, script: vscode.Uri, style: vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${webview.asWebviewUri(style)}">
  <title>DSH Sessions</title>
</head>
<body>
  <div id="search-wrap"><input id="search" type="search" maxlength="500" aria-label="Search session titles, questions, and answers" placeholder="Search titles, questions, and answers…"><label id="all-workspaces-label"><input id="all-workspaces" type="checkbox"> Search all workspaces</label></div>
  <div id="status" role="status">Checking DSH runtime…</div>
  <main id="sessions" aria-label="DSH Sessions"></main>
  <script nonce="${nonce}" src="${webview.asWebviewUri(script)}"></script>
</body>
</html>`;
}
