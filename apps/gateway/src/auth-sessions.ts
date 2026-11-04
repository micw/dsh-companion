import { createHash, createHmac, randomBytes } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, parse } from 'node:path';

export const DAY_MS = 86400000;
export const DEFAULT_SESSION_TTL_MS = 30 * DAY_MS;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const nonce = () => randomBytes(32).toString('base64url');
const digest = (id: string) => createHash('sha256').update(id).digest('hex');
export interface BrowserSession { csrf: string; expires: number; lastRenewed: number }
export function validateAuthConfig(file: string | undefined, ttl: number, max: number): void {
  if (file !== undefined && (typeof file !== 'string' || !isAbsolute(file) || dirname(file) === parse(file).root || resolve(file) !== file || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(basename(file)))) throw new Error('Invalid auth state path');
  if (!Number.isSafeInteger(ttl) || ttl < DAY_MS || ttl > 90 * DAY_MS || !Number.isSafeInteger(max) || max < 1 || max > 100000) throw new Error('Invalid browser session limit');
}
/** Single-process durable opaque sessions. Mutations publish only after an atomic, synced write. */
export class SessionStore {
  private entries = new Map<string, BrowserSession>();
  private readonly fingerprint: string;
  readonly ttlMs: number;
  private readonly max: number;
  private readonly file?: string;
  private readonly now: () => number;
  constructor(options: { token: string; authStateFile?: string; browserSessionTtlMs?: number; maxSessions?: number; now?: () => number }) {
    this.ttlMs = options.browserSessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.max = options.maxSessions ?? 1024; this.file = options.authStateFile; this.now = options.now ?? (() => Date.now());
    validateAuthConfig(this.file, this.ttlMs, this.max);
    this.fingerprint = createHmac('sha256', options.token).update('dsh-companion/gateway/browser-session-generation/v1').digest('hex');
    if (!this.file) return;
    try {
      this.prepareDirectory();
      let exists = true;
      try { this.checkFile(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else throw error; }
      if (exists) {
        const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
        let data: unknown;
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.size > MAX_STATE_BYTES || (stat.mode & 0o777) !== 0o600) throw new Error('Invalid state file');
          const content = readFileSync(fd, 'utf8');
          if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new Error('Invalid state file');
          data = JSON.parse(content);
        } finally { closeSync(fd); }
        this.load(data);
      }
      this.persist(this.pruned());
    } catch { throw new Error('Cannot initialize browser auth state'); }
  }
  private prepareDirectory(): void {
    const directory = dirname(this.file!); let current = parse(directory).root;
    for (const part of directory.slice(current.length).split('/').filter(Boolean)) {
      current = join(current, part);
      try { const stat = lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid directory'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; mkdirSync(current, { mode: 0o700 }); }
    }
    chmodSync(directory, 0o700);
  }
  private checkFile(): void {
    const stat = lstatSync(this.file!);
    // Kubernetes fsGroup may re-add group rw on remount. Only repair our owned file
    // inside the already-private directory; never read a file owned by another UID.
    if (stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o660 && stat.uid === process.getuid?.()) {
      chmodSync(this.file!, 0o600);
      return this.checkFile();
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES || (stat.mode & 0o777) !== 0o600) throw new Error('Invalid state file');
  }
  private load(data: unknown): void {
    const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys.sort().join(',');
    if (!exact(data, ['version', 'tokenGenerationFingerprint', 'sessions']) || data.version !== 1 || typeof data.tokenGenerationFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(data.tokenGenerationFingerprint) || !Array.isArray(data.sessions) || data.sessions.length > this.max) throw new Error('Invalid state');
    const loaded = new Map<string, BrowserSession>();
    for (const entry of data.sessions) {
      if (!exact(entry, ['hash', 'csrf', 'expires', 'lastRenewed']) || typeof entry.hash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.hash) || loaded.has(entry.hash) || typeof entry.csrf !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(entry.csrf) || typeof entry.expires !== 'number' || !Number.isSafeInteger(entry.expires) || typeof entry.lastRenewed !== 'number' || !Number.isSafeInteger(entry.lastRenewed) || entry.lastRenewed < 0 || entry.expires <= entry.lastRenewed || entry.expires - entry.lastRenewed > 90 * DAY_MS || entry.expires > this.now() + 90 * DAY_MS) throw new Error('Invalid session');
      loaded.set(entry.hash, { csrf: entry.csrf, expires: entry.expires, lastRenewed: entry.lastRenewed });
    }
    if (data.tokenGenerationFingerprint === this.fingerprint) this.entries = loaded;
  }
  private pruned(): Map<string, BrowserSession> { return new Map([...this.entries].filter(([, value]) => value.expires > this.now())); }
  private persist(next: Map<string, BrowserSession>): void {
    if (this.file) {
      const temp = join(dirname(this.file), `.${basename(this.file)}.${nonce()}.tmp`); let fd: number | undefined;
      try {
        this.prepareDirectory();
        try { this.checkFile(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const content = JSON.stringify({ version: 1, tokenGenerationFingerprint: this.fingerprint, sessions: [...next].map(([hash, value]) => ({ hash, ...value })) });
        if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new Error('State too large');
        fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        fchmodSync(fd, 0o600); writeFileSync(fd, content); fsyncSync(fd); closeSync(fd); fd = undefined;
        renameSync(temp, this.file);
        const directoryFd = openSync(dirname(this.file), constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      } catch {
        if (fd !== undefined) closeSync(fd);
        // The generated temporary path is always inside the validated state directory.
        if (isAbsolute(temp) && dirname(temp) === dirname(this.file) && basename(temp).startsWith(`.${basename(this.file)}.`) && basename(temp).endsWith('.tmp')) {
          try { unlinkSync(temp); } catch { /* No temporary file remains after rename. */ }
        }
        throw new Error('Cannot persist browser auth state');
      }
    }
    this.entries = next;
  }
  get(rawId: string): BrowserSession | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(rawId)) return undefined;
    const value = this.entries.get(digest(rawId)); return value && value.expires > this.now() ? { ...value } : undefined;
  }
  issue(): { id: string; session: BrowserSession } | undefined {
    const next = this.pruned(); if (next.size >= this.max) return undefined;
    const id = nonce(), now = this.now(), session = { csrf: nonce(), expires: now + this.ttlMs, lastRenewed: now };
    next.set(digest(id), session); this.persist(next); return { id, session: { ...session } };
  }
  renew(rawId: string): BrowserSession | undefined {
    const value = this.get(rawId); if (!value) return undefined;
    const now = this.now(); if (now - value.lastRenewed < DAY_MS && value.expires - now > Math.min(DAY_MS, this.ttlMs / 4)) return undefined;
    const next = this.pruned(), renewed = { ...value, expires: now + this.ttlMs, lastRenewed: now };
    next.set(digest(rawId), renewed); this.persist(next); return { ...renewed };
  }
  delete(rawId: string): boolean {
    const key = digest(rawId); if (!this.entries.has(key)) return false;
    const next = new Map(this.entries); next.delete(key); this.persist(next); return true;
  }
  prune(): void { const next = this.pruned(); if (next.size !== this.entries.size) this.persist(next); }
  get size(): number { return this.entries.size; }
  [Symbol.iterator](): IterableIterator<[string, BrowserSession]> { return this.entries[Symbol.iterator](); }
}
