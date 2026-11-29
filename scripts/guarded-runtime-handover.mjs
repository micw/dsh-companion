#!/usr/bin/env node
/** Independent systemd-user handover. Never execute the restart as a child of the runtime being stopped. */
import { readFile, writeFile, chmod, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { activatePayload, verifyPayload } from '../vscode/src/runtimeInstaller.ts';
import { RuntimeControl } from '../vscode/src/runtimeControl.ts';
import { DshClient, DshSessionBrowser, exchangeLaunchUrl } from '../vscode/src/dshClient.ts';

const { values } = parseArgs({ options: { config: { type: 'string' }, check: { type: 'boolean', default: false } }, strict: true });
if (!values.config) throw new Error('Provide --config <private handover config>');
const config = JSON.parse(await readFile(values.config, 'utf8'));
const required = ['payload', 'storage', 'version', 'ownerRoot', 'dataHome', 'origin', 'expectedRuntimeId', 'expectedInstanceId', 'result', 'sessionId', 'adapterModule'];
if (required.some(key => typeof config[key] !== 'string' || !config[key]) || !/^[a-f0-9]{64}$/.test(config.expectedRuntimeId)) throw new Error('Invalid handover config');
for (const key of ['payload', 'storage', 'ownerRoot', 'dataHome', 'result']) if (resolve(config[key]) !== config[key]) throw new Error('Absolute handover paths required');
if (!values.check && process.env.DSH_COMPANION_INDEPENDENT_HANDOVER !== '1') throw new Error('Restart requires independent service ownership');
const { createAdapter } = await import(pathToFileURL(resolve(config.adapterModule)).href);
if (typeof createAdapter !== 'function') throw new Error('Handover adapter module must export createAdapter');
const manifest = await verifyPayload(config.payload);
if (manifest.runtimeId !== config.expectedRuntimeId) throw new Error('Verified payload identity mismatch');
const stateFile = `${config.ownerRoot}/runtime.json`;
const state = JSON.parse(await readFile(stateFile, 'utf8'));
if (state.instanceId !== config.expectedInstanceId || state.runtime.origin !== config.origin) throw new Error('Runtime ownership changed before handover');
let control = await RuntimeControl.fromStateFile(stateFile);
if (!control) throw new Error('Current runtime unavailable');
let browser;
const result = async value => {
  await mkdir(dirname(config.result), { recursive: true, mode: 0o700 });
  await writeFile(config.result, `${JSON.stringify({ ...value, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  await chmod(config.result, 0o600);
};
try {
  const cookie = await exchangeLaunchUrl(await control.bootstrapUrl(), control.origin);
  browser = await DshSessionBrowser.connect(cookie, state.runtime.clientModule, () => {}, control.origin);
  await browser.refresh();
  const current = browser.snapshot().sessions;
  if (!current.some(session => session.sessionId === config.sessionId)) throw new Error('Current agent Session is absent from canonical list');
  if (values.check) {
    console.log(JSON.stringify({ verified: true, currentRuntimeId: control.runtimeId, nextRuntimeId: config.expectedRuntimeId, runningSessions: current.filter(session => session.running).length, independentServiceRequired: true }));
  } else {
    await result({ state: 'waiting-for-idle', runtimeId: config.expectedRuntimeId });
    const deadline = Date.now() + 15 * 60_000;
    let idleSince;
    while (Date.now() < deadline) {
      await browser.refresh();
      const response = await fetch(new URL('/api/session/list', control.origin), {
        method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ type: 'client-request', rpcId: 'handover-idle-check', method: 'session/list', payload: { args: { _request: {} } } }),
        signal: AbortSignal.timeout(10_000),
      });
      const envelope = await response.json();
      const items = envelope?.result?.value?.items;
      if (!response.ok || envelope?.result?.ok !== true || !Array.isArray(items) || items.some(item => typeof item?.running !== 'boolean')) throw new Error('Cannot verify complete canonical Session quiescence');
      // Root-only browser projection intentionally excludes subagents; lifecycle safety must include them.
      if (items.some(session => session.running) || browser.snapshot().sessions.some(session => session.running)) idleSince = undefined;
      else idleSince ??= Date.now();
      if (idleSince && Date.now() - idleSince >= 20_000) break;
      await new Promise(done => setTimeout(done, 2000));
    }
    if (!idleSince || Date.now() - idleSince < 20_000) throw new Error('Runtime remains busy; restart safely skipped');
    if (JSON.parse(await readFile(stateFile, 'utf8')).instanceId !== config.expectedInstanceId) throw new Error('Runtime ownership changed while waiting');
    await browser.dispose(); browser = undefined; control.dispose(); control = undefined;
    await result({ state: 'activating', runtimeId: config.expectedRuntimeId });
    // Installer owns the manager lock; executable retention is not data rollback.
    control = await activatePayload(config.payload, config.storage, config.version, config.ownerRoot, config.dataHome, config.origin);
    if (control.runtimeId !== `runtime-${config.expectedRuntimeId}-linux-x64`) throw new Error('Replacement runtime identity mismatch');
    const replacementState = JSON.parse(await readFile(stateFile, 'utf8'));
    const replacementCookie = await exchangeLaunchUrl(await control.bootstrapUrl(), control.origin);
    browser = await DshSessionBrowser.connect(replacementCookie, replacementState.runtime.clientModule, () => {}, control.origin);
    await browser.refresh();
    if (!browser.snapshot().sessions.some(session => session.sessionId === config.sessionId)) throw new Error('Current Session did not survive runtime replacement');
    const shell = await fetch(control.origin, { headers: { cookie: replacementCookie }, signal: AbortSignal.timeout(15_000) });
    if (!shell.ok) throw new Error('Replacement authenticated Web shell unavailable');
    const frames = [];
    const adapter = createAdapter({ origin: control.origin, cookie: replacementCookie, clientModule: replacementState.runtime.clientModule, emit: (_client, _channel, event) => frames.push(event) });
    try {
      await adapter.execute('handover-check', 'session.attach', { sessionId: config.sessionId, channelId: 'capability-check' });
      if (!frames.some(event => event.type === 'remoteCapabilities' && event.args[0]?.modelSelection === true)) throw new Error('Replacement connector omitted model-selection capability');
      if (config.requireQueue && !frames.some(event => event.type === 'remoteCapabilities' && event.args[0]?.queue === true && event.args[0]?.steering === true && event.args[0]?.stopClearsQueue === true)) throw new Error('Replacement connector omitted queue/steering capabilities');
      await adapter.execute('handover-check', 'session.detach', { channelId: 'capability-check' });
    } finally { await adapter.dispose(); }
    if (config.requireWrapperInstances || config.requireCompatibleFamily) {
      const client = await DshClient.connect(replacementCookie, undefined, new Proxy({}, { get: () => () => {} }), config.sessionId, replacementState.runtime.clientModule, control.origin);
      try {
        const snapshot = await client.providerSettings();
        if (config.requireCompatibleFamily) {
          const family = snapshot.families.find(family => family.id === 'openai-compatible');
          if (!family || family.maxInstances !== null) throw new Error('OpenAI-compatible provider family unavailable');
        }
        for (const id of config.requireWrapperInstances ? ['claude-wrapper-advanced', 'codex-wrapper-advanced'] : []) {
          const family = snapshot.families.find(family => family.id === id);
          const existing = snapshot.providers.find(provider => provider.id === id && provider.familyId === id && provider.instanceId === 'existing');
          if (!family || family.maxInstances !== null || !existing?.enabled || !existing.active || !existing.credential.configured) throw new Error('Existing wrapper instance did not retain its route and credentials');
        }
      } finally { client.dispose(); }
    }
    await result({ state: 'ready', runtimeId: config.expectedRuntimeId, origin: config.origin, sessionPreserved: true, wrapperInstancesVerified: config.requireWrapperInstances === true, compatibleFamilyVerified: config.requireCompatibleFamily === true, recovery: 'Authenticated launch remains available through the supervisor; reopen the existing session.' });
    console.log('Managed runtime ready; existing Session preserved.');
    if (config.ipcHook) {
      // Deliver the fresh launch URL only through the local VS Code IPC socket, never argv or logs.
      const { request } = await import('node:http');
      const launchUrl = await control.bootstrapUrl();
      await new Promise(resolve => {
        const req = request({ socketPath: config.ipcHook, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, response => { response.resume(); response.on('end', resolve); });
        req.on('error', resolve); req.setTimeout(5000, () => { req.destroy(); resolve(); });
        req.end(JSON.stringify({ type: 'openExternal', uris: [launchUrl] }));
      });
    }
  }
} catch {
  await result({ state: 'failed', runtimeId: config.expectedRuntimeId, recovery: 'Check the active supervisor state. Retained executables do not restore data; use an explicitly prepared and verified snapshot if data restoration is needed. No credentials are recorded here.' });
  console.error('Guarded runtime handover failed or was skipped. Inspect the private result file and supervisor state.');
  process.exitCode = 1;
} finally { await browser?.dispose(); control?.dispose(); }
