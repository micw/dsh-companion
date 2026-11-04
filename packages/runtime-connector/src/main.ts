import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exchangeLaunchUrl } from '../../../vscode/src/dshClient';
import { createAdapter } from './adapter';
// JavaScript transport/bootstrap modules are bundled alongside this host entry.
import { connectorConfig, startConnector } from './transport.mjs';
import { parseRuntimeState, readPrivateText } from './bootstrap.mjs';

/** Explicitly invoked connector; merely installing this package never enables remote access. */
export async function main() {
  const statePath = process.env.DSH_CONNECTOR_STATE_FILE;
  const gatewayUrl = process.env.DSH_CONNECTOR_GATEWAY_URL;
  const tokenPath = process.env.DSH_CONNECTOR_TOKEN_FILE;
  if (!statePath || !gatewayUrl || !tokenPath) throw new Error('Explicit connector configuration is required');
  const config = connectorConfig({ gatewayUrl, token: (await readPrivateText(tokenPath, 1024)).trim(),
    runtimeId: process.env.DSH_CONNECTOR_RUNTIME_ID, name: process.env.DSH_CONNECTOR_NAME });
  const state = parseRuntimeState(await readPrivateText(statePath));
  const clientId = `remote-${randomUUID()}`;
  const request = async (path: string, method = 'GET') => {
    const response = await fetch(new URL(path, state.controlOrigin), { method,
      headers: { authorization: `Bearer ${state.controlToken}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('Runtime supervisor unavailable');
    return response.status === 204 ? undefined : response.json();
  };
  const status = await request('/v1/status');
  if (status.instanceId !== state.instanceId || status.state !== 'ready' || status.origin !== state.runtime.origin) {
    throw new Error('Runtime ownership changed');
  }
  const bootstrap = await request('/v1/bootstrap');
  if (typeof bootstrap?.launchUrl !== 'string') throw new Error('Runtime authentication unavailable');
  const cookie = await exchangeLaunchUrl(bootstrap.launchUrl, state.runtime.origin);
  await request(`/v1/clients/${clientId}`, 'PUT');
  const connector = startConnector(config, async (emit: (clientId: string, channelId: string, event: { type: string; args: unknown[] }) => void) => createAdapter({ origin: state.runtime.origin,
    cookie, clientModule: state.runtime.clientModule, emit }));
  const lease = setInterval(() => {
    void request(`/v1/clients/${clientId}`, 'PUT').catch(() => { void stop(); });
  }, 15_000);
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    clearInterval(lease);
    try { await connector.stop(); }
    finally { await request(`/v1/clients/${clientId}`, 'DELETE').catch(() => {}); }
  })();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void stop(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('DSH remote connector could not start. Check private configuration.'); process.exitCode = 1; });
}
