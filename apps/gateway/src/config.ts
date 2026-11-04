import { readFileSync, statSync } from 'node:fs';
import type { AttentionConfig } from './attention.js';
import { DAY_MS, validateAuthConfig } from './auth-sessions.js';
function tokenFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 4098) throw new Error('Invalid token file');
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}
export interface GatewayConfig {
  token: string; publicUrl?: string; host?: string; port?: number; staticDir?: string;
  runtimeIds?: string[]; requestTimeoutMs?: number; registrationTimeoutMs?: number;
  heartbeatMs?: number; maxPending?: number; maxSessions?: number; maxClients?: number;
  maxRuntimes?: number; maxBufferedBytes?: number; loginLimit?: number;
  ntfy?: AttentionConfig;
  authStateFile?: string; browserSessionTtlMs?: number;
}
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
export function publicAddress(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid PUBLIC_URL');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('HTTP requires a loopback PUBLIC_URL');
  if (!/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(url.pathname) || value !== url.origin + url.pathname) throw new Error('PUBLIC_URL must have a canonical origin and path');
  return url;
}
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const token = env.DSH_GATEWAY_TOKEN_FILE ? tokenFile(env.DSH_GATEWAY_TOKEN_FILE) : env.DSH_GATEWAY_TOKEN ?? '';
  const port = Number(env.PORT ?? '8080');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  const runtimeIds = env.DSH_GATEWAY_RUNTIME_IDS?.split(',').map(id => id.trim());
  if (runtimeIds?.some(id => !validId(id))) throw new Error('Invalid runtime allowlist');
  const publicUrl = env.DSH_GATEWAY_PUBLIC_URL ?? 'http://localhost:8080/dsh';
  if (env.NODE_ENV === 'production' && publicAddress(publicUrl).protocol !== 'https:') throw new Error('Production PUBLIC_URL requires HTTPS');
  const ntfy = env.DSH_GATEWAY_NTFY_URL ? { url: env.DSH_GATEWAY_NTFY_URL, token: env.DSH_GATEWAY_NTFY_TOKEN_FILE ? tokenFile(env.DSH_GATEWAY_NTFY_TOKEN_FILE) : undefined } : undefined;
  if (ntfy && env.NODE_ENV === 'production' && publicAddress(ntfy.url).protocol !== 'https:') throw new Error('Production ntfy URL requires HTTPS');
  const daysText = env.DSH_GATEWAY_BROWSER_SESSION_DAYS ?? '30';
  if (!/^(?:[1-9]|[1-8][0-9]|90)$/.test(daysText)) throw new Error('Invalid browser session days');
  const browserSessionTtlMs = Number(daysText) * DAY_MS;
  const authStateFile = env.DSH_GATEWAY_AUTH_STATE_FILE;
  validateAuthConfig(authStateFile, browserSessionTtlMs, 1024);
  return { token, publicUrl, authStateFile, browserSessionTtlMs, host: env.DSH_GATEWAY_HOST ?? '0.0.0.0', port, staticDir: env.DSH_GATEWAY_STATIC_DIR, runtimeIds, ntfy };
}
