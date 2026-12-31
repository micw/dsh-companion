import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import type * as vscode from 'vscode';

const HEARTBEAT_MS = 15_000;
const CONTROL_TIMEOUT_MS = 5_000;

interface RuntimeState {
  readonly version: 2;
  readonly instanceId: string;
  readonly supervisorPid: number;
  readonly controlOrigin: string;
  readonly controlToken: string;
  readonly runtime: {
    readonly state: 'starting' | 'ready' | 'stopped';
    readonly origin: string;
    readonly runtimeId?: string;
    readonly deploymentId?: string;
    readonly clientModule?: string;
    readonly pid?: number;
    readonly startedAt?: string;
  };
}

/** Lifecycle-only connection to the independently owned development runtime supervisor. */
export class RuntimeControl implements vscode.Disposable {
  private readonly clientId = randomUUID();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  private constructor(private readonly state: RuntimeState) {}

  /** Discovers the development supervisor next to the multi-repository workspace. */
  static async discover(extensionUri: vscode.Uri): Promise<RuntimeControl | undefined> {
    return RuntimeControl.fromStateFile(developmentRuntimePath(extensionUri));
  }

  /** Connects to a supervisor; absent or proven abandoned records do not claim runtime ownership. */
  static async fromStateFile(path: string): Promise<RuntimeControl | undefined> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isFileNotFound(error)) return undefined;
      throw error;
    }
    const value: unknown = JSON.parse(text);
    if (!isRuntimeState(value)) throw new Error('Invalid DSH runtime supervisor state');
    const control = new RuntimeControl(value);
    let status: unknown;
    try {
      status = await control.request('/v1/status');
    } catch (error) {
      if (!isRecord(error) || !isRecord(error.cause) || error.cause.code !== 'ECONNREFUSED'
        || !processAbsent(value.supervisorPid)
        || (value.runtime.deploymentId !== undefined && (typeof value.runtime.deploymentId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value.runtime.deploymentId)))
    || (value.runtime.pid !== undefined && !processAbsent(value.runtime.pid))
        || !await runtimePortRefused(value.runtime.origin)) throw error;
      // Discovery never removes state: the manager lock serializes replacement by a new supervisor.
      try {
        if (await readFile(path, 'utf8') !== text) throw new Error('DSH runtime owner changed; retry connection');
      } catch (readError) {
        if (!isFileNotFound(readError)) throw readError;
      }
      return undefined;
    }
    if (!isStatus(status) || status.instanceId !== value.instanceId
      || status.origin !== value.runtime.origin || status.state !== 'ready'
      || status.deploymentId !== value.runtime.deploymentId) {
      throw new Error('DSH runtime supervisor is not ready');
    }
    await control.renew();
    control.heartbeat = setInterval(() => {
      void control.renew().catch(() => {
        // DSH transport recovery reports the user-visible loss; this lease expires independently.
      });
    }, HEARTBEAT_MS);
    return control;
  }

  /** Match the child this manager actually spawned, never an owner that replaced its rendezvous. */
  matchesStartupOwner(supervisorPid: number, runtimeId: string, clientModule: string, origin: string): boolean {
    return this.state.supervisorPid === supervisorPid && this.runtimeId === runtimeId
      && this.clientModule === clientModule && this.origin === origin;
  }

  /** Cancel only an authenticated starting/ready supervisor belonging to this exact spawn attempt. */
  static async stopStartingSupervisor(path: string, expected: {
    supervisorPid: number; runtimeId: string; clientModule: string; origin: string; exited?: boolean;
  }): Promise<void> {
    const text = await readFile(path, 'utf8').catch(async (error: unknown) => {
      if (isFileNotFound(error) && expected.exited && await runtimePortRefused(expected.origin)) return undefined;
      throw error;
    });
    if (text === undefined) return;
    const value: unknown = JSON.parse(text);
    if (!isRuntimeState(value)) throw new Error('Cannot safely cancel an invalid startup owner');
    const control = new RuntimeControl(value);
    if (!control.matchesStartupOwner(expected.supervisorPid, expected.runtimeId, expected.clientModule, expected.origin)) {
      throw new Error('Startup owner was replaced; refusing to stop another supervisor');
    }
    const status = await control.request('/v1/status');
    if (!isStatus(status) || status.instanceId !== value.instanceId || status.origin !== expected.origin
      || !['starting', 'ready'].includes(status.state)) {
      throw new Error('Cannot authenticate the expected startup supervisor');
    }
    if (await readFile(path, 'utf8') !== text) throw new Error('Startup owner changed during cancellation');
    // The endpoint and credential remain bound to the authenticated old instance even if the file changes now.
    await control.stop();
  }

  get origin(): string {
    return this.state.runtime.origin;
  }

  get clientModule(): string | undefined {
    return this.state.runtime.clientModule;
  }

  get runtimeId(): string | undefined {
    return this.state.runtime.runtimeId;
  }

  get deploymentId(): string | undefined {
    return this.state.runtime.deploymentId;
  }

  /** Stop this exact owner and confirm both processes exited before transferring ownership. */
  async stopAndVerifyExit(stateFile: string): Promise<void> {
    const runtimePid = this.state.runtime.pid;
    if (this.deploymentId === undefined || runtimePid === undefined) {
      throw new Error('Cannot verify the DSH planned handover source incarnation');
    }
    await this.stop();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const absent = await readFile(stateFile).then(() => false, (error: unknown) => {
        if (isFileNotFound(error)) return true;
        throw error;
      });
      if (absent && processAbsent(this.state.supervisorPid) && processAbsent(runtimePid)
        && await runtimePortRefused(this.origin)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Cannot verify that the DSH planned handover source stopped');
  }

  /** Reads the version string published for the supervised DSH backend. */
  async backendVersion(): Promise<string> {
    const value = await this.request('/v1/backend-version', {}, true);
    if (value === undefined) return 'Unavailable';
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('Invalid DSH backend version response');
    }
    return value;
  }

  /** Returns a process-memory launch URL without persisting the launch token in runtime state. */
  async bootstrapUrl(): Promise<string> {
    const value = await this.request('/v1/bootstrap');
    if (!isBootstrap(value)) throw new Error('Invalid DSH runtime bootstrap response');
    const url = new URL(value.launchUrl);
    if (url.origin !== this.origin) throw new Error('DSH runtime bootstrap authority does not match its state');
    return url.href;
  }

  /** Requests complete managed-runtime shutdown. */
  async stop(): Promise<void> {
    await this.request('/v1/stop', { method: 'POST' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    void this.request(`/v1/clients/${this.clientId}`, { method: 'DELETE' }).catch(() => {
      // A stopped supervisor has already released the lease with its process state.
    });
  }

  private async renew(): Promise<void> {
    if (this.disposed) return;
    const value = await this.request(`/v1/clients/${this.clientId}`, { method: 'PUT' });
    if (!isLease(value)) throw new Error('Invalid DSH runtime lease response');
  }

  private async request(path: string, init: RequestInit = {}, allowNotFound = false): Promise<unknown> {
    const response = await fetch(new URL(path, this.state.controlOrigin), {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      headers: {
        ...init.headers,
        authorization: `Bearer ${this.state.controlToken}`,
      },
    });
    if (allowNotFound && response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`DSH runtime supervisor request failed with HTTP ${String(response.status)}`);
    }
    if (response.status === 204) return undefined;
    return response.json();
  }
}

function developmentRuntimePath(extensionUri: vscode.Uri): string {
  return resolve(extensionUri.fsPath, '..', '..', '.dev', 'dsh-companion', 'runtime.json');
}

function isRuntimeState(value: unknown): value is RuntimeState {
  if (!isRecord(value) || value.version !== 2 || typeof value.instanceId !== 'string'
    || !isPid(value.supervisorPid) || typeof value.controlOrigin !== 'string'
    || typeof value.controlToken !== 'string' || !isRecord(value.runtime)
    || (value.runtime.deploymentId !== undefined && (typeof value.runtime.deploymentId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value.runtime.deploymentId)))
    || (value.runtime.pid !== undefined && !isPid(value.runtime.pid))
    || !['starting', 'ready', 'stopped'].includes(String(value.runtime.state))
    || typeof value.runtime.origin !== 'string'
    || (value.runtime.runtimeId !== undefined && (typeof value.runtime.runtimeId !== 'string'
      || !/^(?:source|\d+\.\d+\.\d+-linux-x64|runtime-[0-9a-f]{64}-linux-x64)$/u.test(value.runtime.runtimeId)))
    || (value.runtime.clientModule !== undefined && typeof value.runtime.clientModule !== 'string')) return false;
  try {
    const control = new URL(value.controlOrigin);
    const runtime = new URL(value.runtime.origin);
    return control.protocol === 'http:' && control.hostname === '127.0.0.1'
      && runtime.protocol === 'http:' && runtime.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

function isStatus(value: unknown): value is { instanceId: string; origin: string; state: string; deploymentId?: string } {
  return isRecord(value) && value.version === 1 && typeof value.instanceId === 'string'
    && typeof value.origin === 'string' && typeof value.state === 'string';
}

function isBootstrap(value: unknown): value is { readonly launchUrl: string } {
  return isRecord(value) && value.version === 1 && typeof value.launchUrl === 'string';
}

function isLease(value: unknown): value is { readonly expiresInMs: number } {
  return isRecord(value) && value.version === 1 && Number.isSafeInteger(value.expiresInMs)
    && Number(value.expiresInMs) > HEARTBEAT_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function isPid(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2_147_483_647;
}

function processAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission failures and reused PIDs are not evidence of an abandoned owner.
    return isRecord(error) && error.code === 'ESRCH';
  }
}

function runtimePortRefused(origin: string): Promise<boolean> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port || 80) });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error) => { socket.destroy(); resolve(isRecord(error) && error.code === 'ECONNREFUSED'); });
    socket.setTimeout(CONTROL_TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error('Timed out checking DSH runtime ownership'));
    });
  });
}
