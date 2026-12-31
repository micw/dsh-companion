import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const model = 'planned-handover-smoke';
const providerName = 'Isolated planned handover smoke';
const prompt = 'Planned handover smoke original request';
const denied = 'Planned handover smoke forbidden while starting';
const answer = 'Planned handover continuation succeeded.';
const sink = new Proxy({}, { get: () => () => {} });
const hasText = (content, text) => content === text || (Array.isArray(content)
  && content.some(block => block.type === 'text' && block.text === text));

export async function createFixture() {
  const calls = [];
  let stage = 'source';
  let interrupted = false;
  let committingRecord;
  let providerId;
  let modelError;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, undefined, 'Loopback fixture must not receive provider credentials');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2_000_000) throw new Error('Unexpected loopback model payload size');
      }
      const request = JSON.parse(body);
      const agent = Array.isArray(request.tools) && request.tools.length > 0;
      const original = request.messages.some(message => message.role === 'user' && hasText(message.content, prompt));
      const forbidden = request.messages.some(message => message.role === 'user' && hasText(message.content, denied));
      assert.ok(!forbidden, 'A gated prompt reached the model');
      if (agent) {
        if (stage === 'candidate') {
          assert.ok(committingRecord, 'Candidate reached the model before commit setup');
          assert.ok((await stat(committingRecord)).isFile(), 'Candidate reached the model before durable commit began');
        }
        calls.push({ stage, original });
        assert.ok(original, 'Unexpected agent request in isolated fixture');
        assert.ok(calls.length <= 2, 'An agent request was repeated');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: model,
        object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      if (agent && stage === 'source') {
        res.once('close', () => { interrupted = true; });
        chunk({ role: 'assistant' });
        return;
      }
      chunk({ role: 'assistant', content: agent ? answer : 'Planned handover smoke' });
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    } catch (error) {
      modelError ??= error;
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Isolated model fixture failed' } }));
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  async function until(predicate) {
    const deadline = Date.now() + 20_000;
    while (!predicate() && Date.now() < deadline) {
      if (modelError) throw modelError;
      await delay(50);
    }
    if (modelError) throw modelError;
    assert.ok(predicate(), 'Timed out waiting for the isolated Session fixture');
  }
  const originalRequest = [{ stage: 'source', original: true }];
  return {
    expectCandidateCommit(path) { committingRecord = path; },
    async seed({ connect, connectGraph, cwd }) {
      const client = await connect(sink);
      let graph;
      let reference;
      try {
        const settings = await client.createProviderInstance('openai-compatible', {
          displayName: providerName, enabled: true, baseURL: `http://127.0.0.1:${server.address().port}/v1`,
          protocol: 'openai-completions',
          modelOverrides: [{ id: model, contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text'] }],
        });
        const provider = settings.providers.find(item => item.name === providerName);
        assert.ok(provider);
        providerId = provider.id;
        graph = await connectGraph();
        await awaitSmokeRoute(graph, client, { provider: provider.id, model });
        const sessionId = await graph.sessions.create({ sessionId: randomUUID(), cwd });
        reference = graph.sessions.retain(sessionId, { source: 'planned-handover-smoke' });
        const { session } = await reference.ready;
        const selected = await graph.remote.session.selectModel({ sessionId, provider: provider.id, model });
        assert.equal(selected.ok, true);
        assert.equal((await session.prompt([{ type: 'text', text: prompt }], 'queue')).ok, true);
        await until(() => calls.length === 1);
        assert.deepEqual(calls, originalRequest);
        assert.equal(interrupted, false);
        stage = 'candidate';
        return { sessionId };
      } finally {
        reference?.release();
        await graph?.dispose();
        client.dispose();
      }
    },
    async assertStartupClosed({ connect, connectGraph, sessionId }) {
      await until(() => interrupted);
      assert.deepEqual(calls, originalRequest, 'No candidate model call before active publication');
      const graph = await connectGraph();
      const reference = graph.sessions.retain(sessionId, { source: 'planned-handover-smoke' });
      try {
        const { session } = await reference.ready;
        const client = await connect(sink);
        try {
          const settings = await client.providerSettings();
          assert.ok(settings.providers.some(item => item.id === providerId), 'The exact provider must survive startup');
          const deadline = Date.now() + 10_000;
          let ready = false;
          while (!ready && Date.now() < deadline) {
            const catalog = await graph.remote.models.catalog();
            ready = catalog.ok && catalog.value.routableProviders.includes(providerId)
              && catalog.value.groups.some(group => group.id === providerId && group.models.some(item => item.id === model));
            if (!ready) await delay(100);
          }
          assert.ok(ready, 'The original provider and exact model must be routable before commit');
        } finally { client.dispose(); }
        const result = await session.prompt([{ type: 'text', text: denied }], 'queue');
        assert.equal(result.ok, false, 'Ordinary admission must be refused at candidate startup');
      } finally {
        reference.release();
        await graph.dispose();
      }
      if (modelError) throw modelError;
      assert.deepEqual(calls, originalRequest, 'Refused work must not reach the model');
    },
    async assertRecovered({ connectGraph, sessionId }) {
      const graph = await connectGraph();
      const reference = graph.sessions.retain(sessionId, { source: 'planned-handover-smoke' });
      try {
        const { eventSource } = await reference.ready;
        const events = () => eventSource.getSnapshot().entries.map(entry => entry.event);
        const admissions = () => events().filter(event => event.type === 'agent/handover-admitted');
        const completed = () => events().filter(event => event.type === 'turn/end' && event.seq > admissions()[0]?.seq);
        await until(() => calls.length === 2 && completed().length > 0);
        assert.deepEqual(calls, [...originalRequest, { stage: 'candidate', original: true }]);
        assert.equal(admissions().length, 1, 'Exactly one durable recovery admission');
        assert.equal(completed().length, 1, 'Exactly one recovered turn ended');
        assert.equal(completed()[0].data.reason.kind, 'completed', 'The recovered turn completed successfully');
        const messages = events().filter(event => event.type === 'user/message');
        assert.equal(messages.filter(event => hasText(event.data.content, prompt)).length, 1);
        assert.equal(messages.filter(event => hasText(event.data.content, denied)).length, 0);
      } finally {
        reference.release();
        await graph.dispose();
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
