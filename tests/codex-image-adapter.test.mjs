import assert from 'node:assert/strict'
import test from 'node:test'
import { CodexImageAdapter, ImageRequestError } from '../packages/providers/codex-wrapper-advanced/lib/image.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64')
const request = { operation: 'generate', model: 'gpt-image-2', prompt: 'A small tree' }
const response = () => Response.json({ data: [{ b64_json: png.toString('base64') }] })
const signal = () => new AbortController().signal
function adapter(fetch, connection = async () => ({ baseURL: 'https://example.test/v1', apiKey: 'secret-test-key' })) {
  return new CodexImageAdapter({ fetch, connection })
}

test('generation resolves connection per operation and sends canonical JSON once', async () => {
  let connections = 0
  let calls = 0
  const client = adapter(async (url, init) => {
    calls++
    assert.equal(url, 'https://example.test/v1/images/generations')
    assert.equal(init.headers.authorization, 'Bearer secret-test-key')
    assert.equal(init.headers['content-type'], 'application/json')
    assert.equal(init.redirect, 'error')
    assert.deepEqual(JSON.parse(init.body), { model: 'gpt-image-2', prompt: request.prompt, n: 1, quality: 'auto', size: 'auto', background: 'auto', response_format: 'b64_json' })
    return response()
  }, async () => { connections++; return { baseURL: 'https://example.test/', apiKey: 'secret-test-key' } })
  for (let i = 0; i < 2; i++) {
    const result = await client.run(request, signal())
    assert.equal(result.length, 1)
    assert.equal(result[0].mediaType, 'image/png')
    assert.deepEqual(result[0].data, Uint8Array.from(png))
  }
  assert.equal(connections, 2)
  assert.equal(calls, 2)
})

test('edits use binary multipart image arrays and safe ordinal filenames', async () => {
  const client = adapter(async (url, init) => {
    assert.equal(url, 'https://example.test/v1/images/edits')
    assert.equal(init.headers['content-type'], undefined)
    assert.equal(init.headers.authorization, undefined)
    assert.ok(init.body instanceof FormData)
    assert.equal(init.body.get('n'), '1')
    assert.equal(init.body.get('response_format'), 'b64_json')
    const files = init.body.getAll('image[]')
    assert.equal(files.length, 2)
    for (const [i, file] of files.entries()) {
      assert.equal(file.name, `reference-${i + 1}.png`)
      assert.equal(file.type, 'image/png')
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), png)
    }
    return response()
  }, async () => ({ baseURL: 'https://example.test/v1/' }))
  await client.run({ ...request, operation: 'edit', images: Array.from({ length: 2 }, () => ({ data: png, mediaType: 'image/png' })) }, signal())
})

test('invalid requests never resolve connections or dispatch', async () => {
  let connections = 0
  const client = adapter(() => { throw new Error('must not fetch') }, async () => { connections++; throw new Error('must not connect') })
  const image = { data: png, mediaType: 'image/png' }
  for (const bad of [
    { size: 'large' }, { quality: null }, { background: 'green' }, { model: 'other' }, { prompt: '' }, { prompt: 'x'.repeat(32001) }, { operation: 'unknown' },
    { images: [image] }, { operation: 'edit' }, { operation: 'edit', images: Array(6).fill(image) },
    { operation: 'edit', images: [{ data: png, mediaType: 'image/jpeg' }] },
    { operation: 'edit', images: [{ data: new Uint8Array(21 * 1024 * 1024), mediaType: 'image/png' }] },
  ]) await assert.rejects(client.run({ ...request, ...bad }, signal()), error => error instanceof ImageRequestError && !error.dispatched)
  assert.equal(connections, 0)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(client.run(request, aborted.signal), { name: 'AbortError' })
  assert.equal(connections, 0)
})

test('errors are sanitized and never retried, including transport and HTTP errors', async () => {
  for (const fail of [() => { throw new Error('secret-test-key https://private.test') }, () => new Response('secret-test-key', { status: 429 })]) {
    let calls = 0
    const client = adapter(async () => { calls++; return fail() })
    await assert.rejects(client.run(request, signal()), error => {
      assert.ok(error instanceof ImageRequestError)
      assert.equal(error.dispatched, true)
      assert.equal(error.outcomeUnknown, true)
      assert.doesNotMatch(JSON.stringify(error) + error.stack, /secret-test-key|private\.test/)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('rejects invalid envelopes, URLs, base64 and unsupported image content', async () => {
  for (const data of [[], [{ url: 'https://private.test/image' }], [{ b64_json: '!!!!' }], [{ b64_json: 'Zh==' }], [{ b64_json: Buffer.from('<svg/>').toString('base64') }], [{ b64_json: png.toString('base64') }, { b64_json: png.toString('base64') }]]) {
    await assert.rejects(adapter(async () => Response.json({ data })).run(request, signal()), ImageRequestError)
  }
})

test('bounds declared and chunked response bodies before parsing and cancels streams', async () => {
  for (const declared of [true, false]) {
    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    const client = adapter(async () => new Response(stream, { headers: { 'content-type': 'application/json', ...(declared ? { 'content-length': String(33 * 1024 * 1024) } : {}) } }))
    await assert.rejects(client.run(request, signal()), error => error.code === 'RESPONSE_TOO_LARGE')
    assert.equal(cancelled, true)
    assert.equal(pulls, declared ? 0 : 33)
  }
})

test('caller cancellation interrupts a pending body without retries', async () => {
  const controller = new AbortController()
  let calls = 0
  const client = adapter(async () => {
    calls++
    return new Response(new ReadableStream({ pull() { controller.abort() } }), { headers: { 'content-type': 'application/json' } })
  })
  await assert.rejects(client.run(request, controller.signal), error => error.code === 'ABORTED' && error.dispatched)
  assert.equal(calls, 1)
})


test('explicit options propagate to JSON and multipart with n fixed to one', async () => {
  for (const operation of ['generate', 'edit']) {
    const client = adapter(async (_url, init) => {
      const fields = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body)
      assert.equal(fields.size, '1024x1536'); assert.equal(fields.quality, 'high'); assert.equal(fields.background, 'transparent'); assert.equal(String(fields.n), '1')
      return response()
    })
    await client.run({ ...request, operation, size: '1024x1536', quality: 'high', background: 'transparent', ...(operation === 'edit' ? { images: [{ data: png, mediaType: 'image/png' }] } : {}) }, signal())
  }
})
