import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { OpenAICompatibleAdapter, OpenAICompatibleCatalogGeneration } from '../lib/index.js';

const limits = { streamIdleTimeoutMs: 5000, maxRequestImageBytes: 1048576, requestImagePixelBudget: 1048576, requestImageMaxBytes: 1048576 };
const model = { id: 'responses-local', contextWindow: 32768, maxTokens: 4096 };
const message = { id: 'msg_local', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
const part = { type: 'output_text', text: '', annotations: [] };
const response = { id: 'resp_local', object: 'response', created_at: 1, model: model.id, status: 'in_progress', output: [] };

function emit(res, type, fields) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}
function start(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    emit(res, 'response.created', { response });
    emit(res, 'response.output_item.added', { output_index: 0, item: message });
    emit(res, 'response.content_part.added', { item_id: message.id, output_index: 0, content_index: 0, part });
    emit(res, 'response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: 'Hello' });
}
function complete(res) {
    const donePart = { ...part, text: 'Hello responses' };
    const doneMessage = { ...message, status: 'completed', content: [donePart] };
    emit(res, 'response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: ' responses' });
    emit(res, 'response.output_text.done', { item_id: message.id, output_index: 0, content_index: 0, text: donePart.text });
    emit(res, 'response.content_part.done', { item_id: message.id, output_index: 0, content_index: 0, part: donePart });
    emit(res, 'response.output_item.done', { output_index: 0, item: doneMessage });
    emit(res, 'response.completed', { response: { ...response, status: 'completed', output: [doneMessage], usage: { input_tokens: 7, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 10 } } });
    res.end();
}
async function endpoint(t, handler) {
    const server = createServer(handler);
    const sockets = new Set();
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    t.after(async () => {
        const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        for (const socket of sockets) socket.destroy();
        await closed;
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return `http://127.0.0.1:${server.address().port}/v1`;
}
function adapter(baseURL, provider, apiKey) {
    const generation = new OpenAICompatibleCatalogGeneration({ data: [model] }, provider, baseURL, 'openai-responses', apiKey, limits);
    return new OpenAICompatibleAdapter({ provider, generation: async () => generation, limits: () => limits });
}
function request(provider, signal) {
    return { provider, model: model.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }], ...(signal ? { signal } : {}) };
}
function authorization(req) {
    return req.rawHeaders.flatMap((header, index) => index % 2 === 0 && header.toLowerCase() === 'authorization' ? [req.rawHeaders[index + 1]] : []);
}

test('actual PiAiAdapter Responses text, usage and stop isolate endpoint credentials and no-auth', { timeout: 15000 }, async t => {
    const seen = [];
    const baseURL = await endpoint(t, (req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => { seen.push({ method: req.method, url: req.url, auth: authorization(req), body: JSON.parse(body) }); start(res); complete(res); });
    });
    for (const [provider, key] of [['responses-a', 'test-endpoint-a'], ['responses-b', 'test-endpoint-b'], ['responses-no-auth', '']]) {
        const chunks = [];
        for await (const chunk of adapter(baseURL, provider, key).stream(request(provider))) chunks.push(chunk);
        assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Hello responses');
        const usage = chunks.filter(c => c.type === 'usage');
        assert.equal(usage.length, 1);
        assert.equal(usage[0].usage.inputTokens, 7);
        assert.equal(usage[0].usage.outputTokens, 3);
        assert.equal(usage[0].usage.totalTokens, 10);
        assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), ['stop']);
        assert.equal(chunks.at(-1).type, 'finish');
    }
    assert.equal(seen.length, 3);
    assert.deepEqual(seen.map(r => r.auth), [['Bearer test-endpoint-a'], ['Bearer test-endpoint-b'], []]);
    for (const received of seen) {
        assert.equal(received.method, 'POST');
        assert.equal(received.url, '/v1/responses');
        assert.equal(received.body.model, model.id);
        assert.equal(received.body.stream, true);
    }
});

test('actual PiAiAdapter Responses abort after consumed delta finishes aborted and closes transport', { timeout: 15000 }, async t => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    let received;
    const baseURL = await endpoint(t, (req, res) => {
        received = { url: req.url, auth: authorization(req) };
        res.on('close', () => resolveClosed({ ended: res.writableEnded }));
        req.resume();
        req.on('end', () => { start(res); res.flushHeaders(); });
    });
    const chunks = [];
    let consumed = false;
    for await (const chunk of adapter(baseURL, 'responses-abort', 'test-abort-key').stream(request('responses-abort', controller.signal))) {
        chunks.push(chunk);
        if (chunk.type === 'text-delta') {
            assert.equal(chunk.text, 'Hello');
            assert.equal(controller.signal.aborted, false);
            consumed = true;
            controller.abort();
        }
    }
    assert.equal(consumed, true);
    assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), ['aborted']);
    assert.equal(chunks.at(-1).type, 'finish');
    let timer;
    try {
        const transport = await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Aborted response transport remained open')), 3000); })]);
        assert.equal(transport.ended, false);
    } finally {
        clearTimeout(timer);
    }
    assert.deepEqual(received, { url: '/v1/responses', auth: ['Bearer test-abort-key'] });
});
