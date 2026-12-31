import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { updateVolatile } from '@deepseek-ai/cosmokit';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import { createProfilePlugin, Config, OPENAI_COMPATIBLE_FAMILY_ID as FAMILY, apply, inject, name } from '../lib/index.js';
test('empty family, native CRUD, partial drafts, raw validation, rollback and disposal', async () => {
    const ctx = new Context();
    const settings = memorySettings({ instances: {}, retiredInstanceIds: [] });
    const credentials = memoryCredentials({});
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ data: [{ id: 'local' }] });
    ctx.provide('settings', settings);
    ctx.provide('credentials', credentials);
    ctx.provide('companionProviderCatalog', memoryCatalog());
    ctx.provide('companionModelPolicy', { isEnabled: () => true });
    await ctx.plugin(LlmRuntime);
    const fiber = mountProvider(ctx, settings);
    try {
        await fiber;
        assert.deepEqual(await ctx.llm.listProviderInstances(), []);
        assert.deepEqual(ctx.llm.listProviders(), []);
        const base = { displayName: 'Local', enabled: true, config: { baseURL: 'http://127.0.0.1:9999/v1', protocol: 'openai-responses', maxRequestImages: 4, imageOffloadCountQuantum: 2, requestImageBudgetCount: 6, requestImageMaxDimension: 800, models: [{ id: 'local', contextWindow: 32768, maxTokens: 4096 }] } };
        const first = await ctx.llm.saveProviderInstance(FAMILY, base);
        assert.equal(first.credential, 'not-required');
        const second = await ctx.llm.saveProviderInstance(FAMILY, { ...base, displayName: 'Keyed', credential: { kind: 'replace', value: 'secret-key' } });
        assert.notEqual(first.provider, second.provider);
        assert.equal(credentials.refs().length, 1);
        const renamed = await ctx.llm.saveProviderInstance(FAMILY, { instanceId: first.id, displayName: 'Renamed', enabled: true, config: {} });
        assert.equal(renamed.provider, first.provider);
        assert.equal(settings.get().instances[first.id].protocol, 'openai-responses');
        assert.equal(settings.get().instances[first.id].models[0].id, 'local');
        assert.equal(settings.get().instances[first.id].maxRequestImages, 4);
        assert.equal(settings.get().instances[first.id].imageOffloadCountQuantum, 2);
        assert.equal(settings.get().instances[first.id].requestImageBudgetCount, 6);
        assert.equal(settings.get().instances[first.id].requestImageMaxDimension, 800);
        for (const config of [{ requestImageBudgetCount: 0 }, { requestImageMaxDimension: -1 }, { maxRequestImageBytes: 23 }, { maxRequestImages: 2, imageOffloadCountQuantum: 3 }, { maxRequestImages: 0 }, { imageOffloadCountQuantum: 0 }, { protocol: 'auto' }, { models: [{ id: 'bad' }] }, { retryPolicy: { mode: 'typo' } }, { headers: { Authorization: 'secret' } }, { baseURL: 'http://user:password@localhost/v1' }])
            await assert.rejects(ctx.llm.saveProviderInstance(FAMILY, { instanceId: first.id, displayName: 'Invalid', enabled: true, config }));
        settings.failNextReplace(new Error('write failed'));
        await assert.rejects(ctx.llm.saveProviderInstance(FAMILY, { ...base, credential: { kind: 'replace', value: 'rollback-secret' } }));
        assert.equal(credentials.refs().length, 1);
        await ctx.llm.saveProviderInstance(FAMILY, { instanceId: second.id, displayName: 'No auth', enabled: true, config: {}, credential: { kind: 'remove' } });
        assert.equal(credentials.refs().length, 0);
        assert.ok(!JSON.stringify(await ctx.llm.listProviderInstances()).includes('secret-key'));
        await ctx.llm.deleteProviderInstance(FAMILY, first.id);
        assert.ok(settings.get().retiredInstanceIds.includes(first.id));
    }
    finally {
        globalThis.fetch = original;
        await fiber.dispose();
    }
    assert.deepEqual(ctx.llm?.listProviders() ?? [], []);
});
test('deleting a manually configured instance retains credentials still referenced by a sibling', async () => {
    const ref = 'DSH_COMPANION_OPENAI_COMPATIBLE_shared';
    const instance = { displayName: 'Shared', enabled: false, baseURL: 'http://127.0.0.1:9999/v1', protocol: 'openai-completions', apiKeyEnv: ref };
    const settings = memorySettings({ instances: {
        first: { ...instance, provider: 'openai-compatible-first' },
        second: { ...instance, provider: 'openai-compatible-second' },
    }, retiredInstanceIds: [] });
    const credentials = memoryCredentials({ [ref]: 'shared-test-key' });
    const ctx = new Context();
    ctx.provide('settings', settings);
    ctx.provide('credentials', credentials);
    ctx.provide('companionProviderCatalog', memoryCatalog());
    ctx.provide('companionModelPolicy', { isEnabled: () => true });
    await ctx.plugin(LlmRuntime);
    const fiber = mountProvider(ctx, settings);
    try {
        await fiber;
        await ctx.llm.deleteProviderInstance(FAMILY, 'first');
        assert.deepEqual(credentials.refs(), [ref]);
        await ctx.llm.deleteProviderInstance(FAMILY, 'second');
        assert.deepEqual(credentials.refs(), []);
    } finally { await fiber.dispose(); }
});

test('changed explicit models cannot restore a previous catalog identity after restart', async () => {
    const identities = [];
    const persisted = new Map();
    let failRefresh = false;
    const catalog = {
        register(source) {
            identities.push(source.identity);
            let current = persisted.get(source.identity);
            const handle = () => {};
            handle.current = () => current;
            handle.cancelRefresh = () => {};
            handle.replace = () => {};
            catalog.refresh = async () => {
                if (failRefresh) throw new Error('offline');
                current = { generation: 1, payload: await source.load() };
                persisted.set(source.identity, current);
            };
            return handle;
        },
    };
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ data: [{ id: 'local' }] });
    try {
        for (const maxTokens of [4096, 8192]) {
            const settings = memorySettings({ instances: { stable: {
                enabled: true, baseURL: 'http://localhost:9999/v1', protocol: 'openai-completions',
                models: [{ id: 'local', contextWindow: 32768, maxTokens }],
            } }, retiredInstanceIds: [] });
            const ctx = new Context();
            ctx.provide('settings', settings);
            ctx.provide('credentials', memoryCredentials({}));
            ctx.provide('companionProviderCatalog', catalog);
            ctx.provide('companionModelPolicy', { isEnabled: () => true });
            await ctx.plugin(LlmRuntime);
            const fiber = mountProvider(ctx, settings);
            await fiber;
            if (!failRefresh) await waitFor(() => ctx.llm.listProviders().length === 1);
            await fiber.dispose();
            if (failRefresh) assert.deepEqual(ctx.llm.listProviders(), []);
            failRefresh = true;
        }
        assert.equal(identities.length, 2);
        assert.notEqual(identities[0], identities[1]);
    } finally { globalThis.fetch = original; }
});

function mountProvider(ctx, settings, plugin = { Config, name, inject, apply }) {
    const config = plugin.Config(settings.get());
    let ownerContext;
    const entry = { get fiber() { return ownerContext?.fiber; } };
    ctx.provide('configEditor', {
        entries: () => ownerContext === undefined ? [] : [entry],
        async edit(_entry, change) {
            const next = change(settings.get(), {});
            await settings.replace(next);
            const candidate = Config(next);
            updateVolatile(config.instances, candidate.instances);
            updateVolatile(config.retiredInstanceIds, candidate.retiredInstanceIds);
            ownerContext.emit('loader/volatile-update', [['instances'], ['retiredInstanceIds']]);
        },
    });
    return ctx.plugin({
        name: plugin.name,
        inject: plugin.inject,
        apply(child) {
            ownerContext = child;
            return plugin.apply(child, config);
        },
    });
}
function memorySettings(initial) {
    let current = structuredClone(initial);
    let replaceFailure;
    const watchers = new Set();
    return {
        get: () => current,
        failNextReplace: (error) => { replaceFailure = error; },
        configure: () => () => { },
        async replace(section) {
            if (replaceFailure !== undefined) {
                const error = replaceFailure;
                replaceFailure = undefined;
                throw error;
            }
            current = structuredClone(section);
            await Promise.all([...watchers].map(callback => callback(current, undefined)));
        },
        register() {
            return {
                get: () => current,
                watch(callback) { watchers.add(callback); return () => watchers.delete(callback); },
                async update(patch) {
                    current = { ...current, ...structuredClone(patch) };
                    await Promise.all([...watchers].map(callback => callback(current, undefined)));
                },
                async replace(section) {
                    if (replaceFailure !== undefined) {
                        const error = replaceFailure;
                        replaceFailure = undefined;
                        throw error;
                    }
                    current = structuredClone(section);
                    await Promise.all([...watchers].map(callback => callback(current, undefined)));
                },
            };
        },
    };
}
function memoryCredentials(initial) {
    const values = new Map(Object.entries(initial));
    return {
        refs: () => [...values.keys()],
        resolve: async (ref) => values.has(String(ref)) ? { value: values.get(String(ref)), source: 'test' } : undefined,
        describe: async (ref) => ({ configured: values.has(String(ref)), writable: true }),
        set: async (ref, value) => { values.set(String(ref), value); },
        unset: async (ref) => { values.delete(String(ref)); },
    };
}
function memoryCatalog() {
    const entries = new Map();
    const snapshots = new Map();
    return {
        register(source) {
            let current;
            const entry = { source, setCurrent: value => { current = value; } };
            entries.set(source.provider, entry);
            const registration = () => {
                entries.delete(source.provider);
                snapshots.delete(source.provider);
                current = undefined;
            };
            registration.replace = next => {
                entry.source = next;
                current = undefined;
            };
            registration.current = () => current;
            registration.cancelRefresh = () => { };
            return registration;
        },
        async refresh(provider) {
            const entry = entries.get(provider);
            if (entry === undefined)
                throw new Error('missing source');
            const source = entry.source;
            const payload = await source.load(new AbortController().signal);
            const snapshot = {
                ...source.project(payload),
                status: 'ready', generation: 1, refreshedAt: 1, refreshing: false,
            };
            snapshots.set(provider, snapshot);
            entry.setCurrent({ generation: 1, payload });
            return snapshot;
        },
        snapshot: provider => snapshots.get(provider),
    };
}
async function waitFor(predicate) {
    const deadline = Date.now() + 1000;
    while (!await predicate()) {
        if (Date.now() >= deadline)
            throw new Error('timed out waiting for provider state');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}


test('catalog TTL refreshes on demand and failed refresh retains models without stale prices', async t => {
 let now = 1000000;
 t.mock.method(Date, 'now', () => now);
 let calls = 0;
 let fail = false;
 let rate = 5e-7;
 const plugin = createProfilePlugin({id:'tensorx',displayName:'TensorX',settingsNamespace:'test-tensorx',defaultProtocol:'openai-completions',defaultCatalogTtlMs:3600000,createClient:({apiKey})=>({apiKey,async models(){
  calls++;
  if(fail) throw new Error('offline');
  return {fetchedAt:now,data:[{id:'m',contextWindow:32768,maxTokens:4096,pricing:{source:'tensorx-model-info',currency:'USD',input:rate,output:1.5e-6}}]};
 }})});
 const settings = memorySettings({instances:{test:{enabled:true,baseURL:'http://localhost:9999/v1',catalogTtlMs:1000}},retiredInstanceIds:[]});
 const ctx = new Context();
 ctx.provide('settings',settings);
 ctx.provide('credentials',memoryCredentials({}));
 ctx.provide('companionProviderCatalog',memoryCatalog());
 ctx.provide('companionModelPolicy',{isEnabled:()=>true});
 await ctx.plugin(LlmRuntime);
 let adapter;
 const register = ctx.llm.registerAdapter.bind(ctx.llm);
 t.mock.method(ctx.llm,'registerAdapter',(routes,value)=>{adapter=value;return register(routes,value)});
 t.mock.method(globalThis,'fetch',async()=>new Response('data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:'hi'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:0,total_tokens:1}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}));
 const fiber = mountProvider(ctx,settings,plugin);
 try {
  await fiber;
  await waitFor(()=>ctx.llm.listProviders().length===1);
  assert.equal(calls,1);
  await adapter.listModels('tensorx-test');
  assert.equal(calls,1);
  const first = await adapter.prepareCall('tensorx-test','m');
  now+=1000; rate=1e-6;
  await adapter.listModels('tensorx-test');
  assert.equal(calls,2);
  const request = {provider:'tensorx-test',model:'m',messages:[{role:'user',content:[{type:'text',text:'hi'}]}]};
  const collect = async stream => {const chunks=[];for await(const c of stream)chunks.push(c);return chunks.find(c=>c.type==='usage')};
  assert.equal((await collect(first.stream(request))).accounting.costs[0].amount.nanos,500);
  assert.equal((await collect(adapter.stream(request))).accounting.costs[0].amount.nanos,1000);
  now+=1000; fail=true;
  const stale = await collect(adapter.stream(request));
  assert.equal(stale.accounting,undefined);
  assert.equal(stale.usage.inputTokens,1);
  assert.equal(calls,3);
  fail=false;
  assert.equal((await collect(adapter.stream(request))).accounting.costs[0].amount.nanos,1000);
  assert.equal(calls,4);
 } finally { await fiber.dispose() }
});
