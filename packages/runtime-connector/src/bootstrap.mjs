import { readFile, stat } from 'node:fs/promises';

/** Reads operator-managed secrets; permissions prevent accidental sharing with other host users. */
export async function readPrivateText(path, maxBytes = 65_536) {
  const info = await stat(path);
  if (!info.isFile() || info.size > maxBytes || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Connector configuration must be a bounded private file');
  }
  return readFile(path, 'utf8');
}

/** Only private loopback control authorities may bootstrap the canonical DSH client. */
export function parseRuntimeState(text) {
  const value = JSON.parse(text);
  const loopback = input => {
    const url = new URL(input);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/'
      || url.search || url.hash || url.username || url.password) throw new Error('Invalid runtime authority');
    return url.origin;
  };
  if (!value || value.version !== 2 || typeof value.instanceId !== 'string'
    || typeof value.controlToken !== 'string' || value.controlToken.length < 16
    || !value.runtime || value.runtime.state !== 'ready' || typeof value.runtime.clientModule !== 'string'
    || !value.runtime.clientModule.startsWith('/')) throw new Error('Runtime state is not ready');
  loopback(value.controlOrigin); loopback(value.runtime.origin);
  return value;
}
