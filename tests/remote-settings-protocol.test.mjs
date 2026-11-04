import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
const require = createRequire(import.meta.url);
const { parseRemoteSettingsRequest } = require('../vscode/out/remoteSettingsProtocol.js');
const request = command => ({ type: 'remoteSettingsRequest', requestId: 1, command });
test('Remote protocol is strict, bounded and never returns credential-bearing parse errors', () => {
  const save = { kind: 'save', revision: 0, enabled: true, gatewayUrl: 'https://gateway.example', displayName: 'host', token: 'private-token-01234567890123456789' };
  for (const command of [{ kind: 'load' }, { kind: 'disconnect', revision: 0 }, save, { ...save, token: undefined }]) assert.ok(parseRemoteSettingsRequest(request(command)));
  for (const command of [{ kind: 'load', token: 'secret' }, { kind: 'disconnect', revision: -1 }, { ...save, token: 'secret\n' }, { ...save, token: 'x'.repeat(4097) }, { ...save, revision: Number.MAX_SAFE_INTEGER + 1 }, { ...save, unknown: true }]) assert.equal(parseRemoteSettingsRequest(request(command)), undefined);
  assert.equal(parseRemoteSettingsRequest({ ...request(save), requestId: Infinity }), undefined);
});
