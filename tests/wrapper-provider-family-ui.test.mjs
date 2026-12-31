import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient, providerFamilyRows } from '../vscode/out/dshClient.js';

function fixture() {
  const families = ['claude-wrapper-advanced', 'codex-wrapper-advanced'].map(id => ({ id, displayName: id, maxInstances: null, settingsNs: `dsh-companion-provider-${id}`, instancesPath: ['instances'] }));
  const instances = families.flatMap(family => [
    { id: 'existing', familyId: family.id, provider: family.id, displayName: 'Existing', enabled: true, active: true, credential: 'configured', settingsPath: ['instances', 'existing'] },
    { id: 'work', familyId: family.id, provider: `${family.id}-work`, displayName: 'Work', enabled: false, active: false, credential: 'missing', settingsPath: ['instances', 'work'] },
  ]);
  const settings = { writable: true, namespaces: new Map(families.map(family => [family.settingsNs, { revision: 3, value: { instances: { existing: { baseURL: 'https://existing.example', apiKeyEnv: 'KEEP_EXISTING_REF' }, work: { baseURL: 'https://work.example', apiKeyEnv: 'SEPARATE_WORK_REF' } } } }])) };
  settings.namespaces.set('dsh-companion-model-policy', { revision: 2, value: { defaultModelState: 'enabled', providers: { 'codex-wrapper-advanced': { defaultModelState: 'disabled' } } } });
  const catalogs = new Map(instances.map(instance => [instance.provider, { provider: instance.provider, models: [{ id: 'model', name: 'Model', hidden: false }] }]));
  return { families, instances, settings, catalogs };
}

test('both wrapper families project zero or multiple independent instances without singleton rows', () => {
  const f = fixture();
  assert.deepEqual(providerFamilyRows(f.settings, f.catalogs, f.families, []), []);
  const rows = providerFamilyRows(f.settings, f.catalogs, f.families, f.instances);
  assert.equal(rows.length, 4);
  for (const family of f.families) {
    const existing = rows.find(row => row.id === family.id), work = rows.find(row => row.id === `${family.id}-work`);
    assert.equal(existing.instanceId, 'existing'); assert.equal(existing.familyId, family.id);
    assert.equal(existing.baseURL, 'https://existing.example'); assert.equal(existing.credential.configured, true);
    assert.equal(work.baseURL, 'https://work.example'); assert.equal(work.credential.configured, false);
    assert.equal(existing.kind, 'dynamic'); assert.equal(work.kind, 'dynamic');
    assert.equal(JSON.stringify(existing).includes('KEEP_EXISTING_REF'), false);
  }
  assert.equal(rows.find(row => row.id === 'codex-wrapper-advanced-work').models[0].enabled, false);
});

test('provider settings use canonical families only and saving a wrapper instance never mutates flat settings', async () => {
  const f = fixture(); const calls = [];
  const remote = {
    settings: { describe: async () => ({ ok: true, value: { writable: true, namespaces: [...f.settings.namespaces].map(([ns, data]) => ({ ns, ...data, schema: {} })) } }) },
    companionProviderCatalog: { list: async () => ({ ok: true, value: [...f.catalogs.values()] }) },
    llm: {
      listProviderFamilies: async () => ({ ok: true, value: f.families }),
      listProviderInstances: async () => ({ ok: true, value: f.instances }),
      saveProviderInstance: async (...args) => { calls.push(args); return { ok: true, value: f.instances[0] }; },
    },
  };
  // Family projection above exercises the real parser-facing row shape. The save
  // test injects that canonical snapshot, retaining the real mutation operation.
  const client = Reflect.construct(DshClient, [undefined, { status() {} }, { default: { provider: 'test', model: 'test' }, groups: [], routableProviders: [], failures: [] }, { graph: { remote, connection: { state: { getSnapshot: () => 'connected', subscribe: () => () => {} } } }, disposers: [], requestAliases: new Map() }]);
  client.providerSettings = async () => ({ writable: true, families: f.families.map(family => ({ id: family.id, name: family.displayName, maxInstances: null, instanceCount: 2 })), providers: providerFamilyRows(f.settings, f.catalogs, f.families, f.instances) });
  client.refreshModelCatalog = async () => {}; client.publishProviderAccounts = async () => {};
  await client.updateProviderSettings({ provider: 'claude-wrapper-advanced', enabled: true, revision: 3 });
  assert.deepEqual(calls, [['claude-wrapper-advanced', { instanceId: 'existing', displayName: 'Existing', enabled: true, config: { baseURL: 'https://existing.example' } }]]);
  await assert.rejects(client.updateProviderSettings({ provider: 'unconfigured-wrapper', enabled: true, revision: 3 }), /not available|unavailable|instance/i);
  assert.equal(calls.length, 1);
});

test('provider write is acknowledged separately from a failed settings reload', async () => {
  let writes = 0, reads = 0;
  const client = Object.create(DshClient.prototype);
  client.requireCanonical = () => ({ graph: { remote: { llm: {
    saveProviderInstance: async () => { writes++; return { ok: true, value: fixture().instances[0] }; },
  } } } });
  client.providerSettings = async () => {
    if (++reads > 1) throw Error('private upstream details');
    return { families: [{ id: 'openrouter', maxInstances: null }] };
  };
  client.refreshModelCatalog = client.publishProviderAccounts = async () => {};
  const { settingsFailureText } = await import('../vscode/out/providerFailure.js');
  await assert.rejects(client.createProviderInstance('openrouter', { displayName: 'Work', enabled: true }), error => {
    const text = settingsFailureText('createProvider', error);
    assert.match(text, /Provider saved, but the refresh failed/);
    assert.doesNotMatch(text, /private upstream details/);
    return true;
  });
  assert.equal(writes, 1);
});
