import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { OpenAICompatibleAdapter, OpenAICompatibleCatalogGeneration, decodeExplicitModels, decodeOpenAICompatibleCatalog, decodeOpenAICompatibleWireCatalog } from '../lib/index.js';
import { OpenAICompatibleClient } from '../lib/client.js';
const limits = { streamIdleTimeoutMs: 5000, maxRequestImageBytes: 1024 * 1024, requestImagePixelBudget: 1024 * 1024, requestImageMaxBytes: 1024 * 1024 };
const model = { id: 'local-model', contextWindow: 32768, maxTokens: 4096 };
async function server(t, handler) { const s = createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => { s.closeAllConnections(); s.close(r); })); return `http://127.0.0.1:${s.address().port}/v1`; }
test('catalog conservatively defaults unknown capabilities and validates explicit overrides', () => {
    assert.deepEqual(decodeOpenAICompatibleWireCatalog({ data: [{ id: 'local-model', reasoning: 'secret', contextWindow: -1 }] }).data, [{ ...model, reasoning: false, input: ['text'] }]);
    for (const value of [[{ ...model, maxTokens: 999999 }], [{ ...model, input: ['text', 'text'] }], [{ ...model, id: '' }], [{ ...model, headers: { Authorization: 'secret' } }]])
        assert.throws(() => decodeExplicitModels(value));
    assert.throws(() => decodeOpenAICompatibleWireCatalog({ data: [{ id: 'x' }, { id: 'x' }] }));
});
test('discovery respects auth, sanitizes errors and only falls back for unsupported discovery', async (t) => {
    let status = 404;
    const headers = [];
    const baseURL = await server(t, (req, res) => { headers.push(req.headers.authorization); res.writeHead(status); res.end('secret response body'); });
    const client = new OpenAICompatibleClient({ baseURL, apiKey: 'key-a', models: [model] });
    assert.deepEqual(await client.models(), { data: [model] });
    status = 401;
    await assert.rejects(client.models(), e => e.message === 'Endpoint model discovery failed (HTTP 401)');
    status = 403;
    await assert.rejects(client.models(), /HTTP 403/);
    assert.deepEqual(headers, ['Bearer key-a', 'Bearer key-a', 'Bearer key-a']);
});
test('actual PiAiAdapter text streaming isolates two authenticated routes and a no-auth route', async (t) => {
    const seen = [];
    const baseURL = await server(t, (req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const x of [{ choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }])
        res.write(`data: ${JSON.stringify(x)}\n\n`); res.end('data: [DONE]\n\n'); }); });
    for (const [route, key] of [['a', 'key-a'], ['b', 'key-b'], ['c', '']]) {
        const generation = new OpenAICompatibleCatalogGeneration({ data: [model] }, route, baseURL, 'openai-completions', key, limits);
        const adapter = new OpenAICompatibleAdapter({ provider: route, generation: async () => generation, limits: () => limits });
        const prepared = await adapter.prepareCall(route, model.id);
        const chunks = [];
        for await (const c of adapter.stream({ provider: route, model: model.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }] }))
            chunks.push(c);
        assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'hello'));
        assert.ok(chunks.some(c => c.type === 'usage'));
        assert.ok(prepared);
    }
    assert.deepEqual(seen, [{ url: '/v1/chat/completions', auth: 'Bearer key-a' }, { url: '/v1/chat/completions', auth: 'Bearer key-b' }, { url: '/v1/chat/completions', auth: undefined }]);
});

test('actual adapter streams tools and honors an already-aborted request', async t => {
 const baseURL = await server(t, (req,res) => {
  req.resume(); req.on('end', () => {
   res.writeHead(200, {'content-type':'text/event-stream'})
   const events=[{choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call-1',type:'function',function:{name:'weather',arguments:'{"city":"Berlin"}'}}]},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:4,completion_tokens:3,total_tokens:7}}]
   for(const e of events)res.write(`data: ${JSON.stringify(e)}\n\n`)
   res.end('data: [DONE]\n\n')
  })
 })
 const generation=new OpenAICompatibleCatalogGeneration({data:[model]},'tools',baseURL,'openai-completions','',limits)
 const adapter=new OpenAICompatibleAdapter({provider:'tools',generation:async signal=>{signal?.throwIfAborted();return generation},limits:()=>limits})
 const chunks=[]
 for await(const c of adapter.stream({provider:'tools',model:model.id,messages:[{role:'user',content:[{type:'text',text:'Weather?'}]}],tools:[{name:'weather',description:'Weather',parameters:{type:'object',properties:{city:{type:'string'}},required:['city']}}]}))chunks.push(c)
 assert.ok(chunks.some(c=>c.type==='tool-call-delta' && c.name==='weather'))
 const signal=AbortSignal.abort(new Error('cancelled'))
 await assert.rejects(async()=>{for await(const c of adapter.stream({provider:'tools',model:model.id,messages:[],signal})){}},/cancelled/)
})

test('wire capabilities stay conservative while normalized explicit catalogs survive restore', () => {
 const wire = decodeOpenAICompatibleWireCatalog({ data: [{ id: 'local-model', contextWindow: 999999999, maxTokens: 99999999, reasoning: true, input: ['image'] }] })
 assert.deepEqual(wire.data, [{ ...model, reasoning: false, input: ['text'] }])
 const explicit = { data: [{ id: 'configured', contextWindow: 100000, maxTokens: 8000, reasoning: true, input: ['text', 'image'] }] }
 assert.deepEqual(decodeOpenAICompatibleCatalog(JSON.parse(JSON.stringify(explicit))), explicit)
})


test('TensorX prepared calls pin model prices and account cache hits exactly once', async t => {
 const baseURL = await server(t, (req, res) => {
  req.resume(); req.on('end', () => {
   res.writeHead(200, {'content-type': 'text/event-stream'});
   res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:'hi'},finish_reason:null}]})}\n\n`);
   res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,prompt_tokens_details:{cached_tokens:80}}})}\n\n`);
   res.end('data: [DONE]\n\n');
  });
 });
 const pricing = {source:'tensorx-model-info',currency:'USD',input:5e-7,output:1.5e-6,cacheRead:1.25e-7};
 let generation = new OpenAICompatibleCatalogGeneration({data:[{...model,pricing}]}, 'tensorx-test', baseURL, 'openai-completions', 'test-key', limits);
 const adapter = new OpenAICompatibleAdapter({provider:'tensorx-test',generation:async()=>generation,limits:()=>limits});
 const pinned = await adapter.prepareCall('tensorx-test',model.id);
 generation = new OpenAICompatibleCatalogGeneration({data:[{...model,pricing:{...pricing,input:1}}]},'tensorx-test',baseURL,'openai-completions','test-key',limits);
 const request = {provider:'tensorx-test',model:model.id,messages:[{role:'user',content:[{type:'text',text:'Hello'}]}]};
 const chunks = [];
 for await(const chunk of pinned.stream(request)) chunks.push(chunk);
 const usage = chunks.filter(chunk=>chunk.type==='usage');
 assert.equal(usage.length,1);
 assert.equal(usage[0].usage.inputTokens,20);
 assert.equal(usage[0].usage.cacheReadTokens,80);
 assert.deepEqual(usage[0].accounting,{scope:'call',costs:[{kind:'estimated',source:'tensorx-model-info',amount:{currency:'USD',nanos:35000}}]});
 const next = [];
 for await(const chunk of adapter.stream(request)) next.push(chunk);
 assert.equal(next.find(chunk=>chunk.type==='usage').accounting.costs[0].amount.nanos,20000025000);
});


test('TensorX SDK default zeros never manufacture free calls on HTTP or missing-usage responses', async t => {
 let status = 401;
 const baseURL = await server(t, (req,res) => {
  req.resume(); req.on('end',()=>{
   if(status!==200){res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'test error'}}));return}
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:'hi'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
 });
 const pricing={source:'tensorx-model-info',currency:'USD',input:0,output:0};
 const generation=new OpenAICompatibleCatalogGeneration({data:[{...model,pricing}]},'tensorx-errors',baseURL,'openai-completions','key',limits);
 const adapter=new OpenAICompatibleAdapter({provider:'tensorx-errors',generation:async()=>generation,limits:()=>limits});
 for(const responseStatus of [401,500,200]){
  status=responseStatus;
  const chunks=[];
  for await(const c of adapter.stream({provider:'tensorx-errors',model:model.id,messages:[{role:'user',content:[{type:'text',text:'hi'}]}]}))chunks.push(c);
  assert.equal(chunks.some(c=>c.accounting!==undefined),false);
 }
});
