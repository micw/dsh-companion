import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeImageCommand, decodeImageSnapshot } from '../lib/protocol.js'

test('settings commands reject unknown fields, duplicate IDs and arbitrary URLs', () => {
  assert.deepEqual(decodeImageCommand({ kind: 'configure', routes: ['account'] }), { kind: 'configure', routes: ['account'] })
  for (const input of [null, { kind: 'list', routes: [] }, { kind: 'configure', routes: ['a', 'a'] }, { kind: 'configure', routes: ['a'], endpoint: 'https://elsewhere.example' }, { kind: 'configure', routes: [42] }]) {
    assert.throws(() => decodeImageCommand(input))
  }
})
test('snapshot validates route capabilities but retains temporarily unavailable selected IDs', () => {
  const route = { id: 'a', displayName: 'Account', accountProvider: 'a', model: 'gpt-image-2', operations: ['generate', 'edit'] }
  assert.deepEqual(decodeImageSnapshot({ routes: [route], enabledRoutes: ['absent', 'a'] }).enabledRoutes, ['absent', 'a'])
  for (const input of [{ routes: [{ ...route, model: 'chat-model' }], enabledRoutes: [] }, { routes: [{ ...route, secret: 'no' }], enabledRoutes: [] }, { routes: [route, route], enabledRoutes: [] }, { routes: [{ ...route, operations: ['execute'] }], enabledRoutes: [] }]) {
    assert.throws(() => decodeImageSnapshot(input))
  }
})
