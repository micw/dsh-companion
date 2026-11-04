import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
const signal = () => new AbortController().signal

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'companion-images-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'cordis.yml')
  await writeFile(file, JSON.stringify([{ id: 'images', name: new URL('../lib/index.js', import.meta.url).pathname }]))
  const tools = new Map(); const saved = []; const calls = []
  const sourcePixels = Buffer.from(Array.from({ length: 4 * 3 }, (_, index) => [index * 10, index * 5, 255 - index * 10]).flat())
  const sourcePng = await sharp(sourcePixels, { raw: { width: 4, height: 3, channels: 3 } }).png().toBuffer()
  const ctx = await boot('companion-images-test', file, [], ctx => {
    ctx.provide('tools', { get: name => tools.get(name), register(tool) { assert.equal(tools.has(tool.name), false); tools.set(tool.name, tool); return () => tools.delete(tool.name) } })
    ctx.provide('attachments', {
      saveImages: async inputs => {
        saved.push(...inputs)
        return Promise.all(inputs.map(async (image, index) => {
          // Legacy provider fixtures deliberately return opaque one-byte payloads.
          if (image.data.length === 1) return { attachmentId: `saved-${index}`, mediaType: image.mediaType, width: 1, height: 1, bytes: 1 }
          const { width, height } = await sharp(image.data).metadata()
          return { attachmentId: `sha256:${createHash('sha256').update(image.data).digest('hex')}`, mediaType: image.mediaType, width, height, bytes: image.data.length }
        }))
      },
      readImage: async ref => { calls.push(ref); return { ref, data: sourcePng } },
    })
    ctx.provide('configEditor', { edit: async (entry, change) => { await entry.update({ config: change(structuredClone(entry.options.config ?? {})) }) } })
  })
  t.after(() => ctx.fiber.dispose())
  const provider = (id, run = async () => [{ data: Uint8Array.of(1), mediaType: 'image/png' }]) => ({ id, displayName: id, accountProvider: id, model: 'gpt-image-2', operations: ['generate', 'edit'], run })
  const sourceRef = { attachmentId: `sha256:${createHash('sha256').update(sourcePng).digest('hex')}`, mediaType: 'image/png', width: 4, height: 3, bytes: sourcePng.length }
  return { ctx, tools, saved, calls, provider, sourceRef, sourcePixels }
}

test('Loader composition explicitly enables ordered routes and withdraws tools on disposal', async t => {
  const { ctx, tools, provider, saved } = await fixture(t)
  const service = ctx.companionImages; const calls = []
  const removeA = service.register(provider('a', async () => { calls.push('a'); return [{ data: Uint8Array.of(2), mediaType: 'image/png' }] }))
  const removeB = service.register(provider('b', async () => { calls.push('b'); throw new Error('quota') }))
  assert.equal(tools.get('generate_image'), undefined)
  assert.equal(tools.get('edit_image'), undefined)
  assert.ok(tools.get('process_image'))
  await service.manage({ kind: 'configure', routes: ['b', 'a'] }, signal())
  assert.deepEqual([...tools.keys()], ['process_image', 'generate_image', 'edit_image'])
  await assert.rejects(service.run('generate', 'draw', undefined, [], signal()), /quota/)
  assert.deepEqual(calls, ['b'])
  const result = await service.run('generate', 'draw', 'a', [], signal())
  assert.equal(result.images[0].attachmentId, 'saved-0'); assert.equal(saved.length, 1)
  await assert.rejects(service.run('generate', 'draw', 'unknown', [], signal()), /not enabled/)
  await assert.rejects(service.manage({ kind: 'configure', routes: ['a', 'a'] }, signal()), /unique/)
  removeB()
  await service.run('generate', 'next dispatch', undefined, [], signal())
  assert.deepEqual(calls, ['b', 'a', 'a'])
  removeA(); assert.deepEqual([...tools.keys()], ['process_image'])
  const removeC = service.register(provider('c'))
  await service.manage({ kind: 'configure', routes: ['c'] }, signal())
  const entry = [...ctx.loader.entries()].find(entry => entry.options.id === 'images')
  await entry.update({ disabled: true })
  assert.equal(tools.size, 0)
  removeC()
})

test('edit tool denies guessed attachment IDs and returns canonical attachment blocks', async t => {
  const { ctx, tools, provider, calls } = await fixture(t)
  ctx.companionImages.register(provider('a'))
  await ctx.companionImages.manage({ kind: 'configure', routes: ['a'] }, signal())
  const tool = tools.get('edit_image')
  const ref = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', width: 1, height: 1, bytes: 1 }
  const exec = { signal: signal(), agent: { session: { snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'image', attachment: ref }] } }] } } }
  await assert.rejects(tool.execute({ prompt: 'edit', attachment_ids: [`sha256:${'b'.repeat(64)}`] }, exec), /not referenced/)
  assert.equal(calls.length, 0)
  const value = await tool.execute({ prompt: 'edit', attachment_ids: [ref.attachmentId] }, exec)
  assert.deepEqual(calls, [ref])
  const content = tool.output.render({}, value)
  assert.equal(content[1].type, 'image'); assert.equal(content[1].attachment.attachmentId, 'saved-0')
  assert.doesNotMatch(JSON.stringify(content), /base64/)
})


test('explicit image options and defaults propagate without interpreting prompt keywords', async t => {
  const { ctx, tools, provider } = await fixture(t)
  const requests = []
  ctx.companionImages.register(provider('a', async request => { requests.push(request); return [{ data: Uint8Array.of(1), mediaType: 'image/png' }] }))
  await ctx.companionImages.manage({ kind: 'configure', routes: ['a'] }, signal())
  for (const name of ['generate_image', 'edit_image']) {
    assert.deepEqual(tools.get(name).parameters.properties.size.enum, ['auto', '1024x1024', '1536x1024', '1024x1536'])
    assert.deepEqual(tools.get(name).parameters.properties.quality.enum, ['auto', 'low', 'medium', 'high'])
    assert.deepEqual(tools.get(name).parameters.properties.background.enum, ['auto', 'opaque', 'transparent'])
  }
  await tools.get('generate_image').execute({ prompt: 'high quality transparent landscape' }, { signal: signal() })
  assert.equal(requests[0].size, 'auto'); assert.equal(requests[0].quality, 'auto'); assert.equal(requests[0].background, 'auto')
  await ctx.companionImages.run('generate', 'draw', undefined, [], signal(), { size: '1536x1024', quality: 'high', background: 'transparent' })
  assert.equal(requests[1].size, '1536x1024'); assert.equal(requests[1].quality, 'high'); assert.equal(requests[1].background, 'transparent')
  for (const options of [{ size: 'huge' }, { quality: null }, { background: 'green' }]) await assert.rejects(ctx.companionImages.run('generate', 'draw', undefined, [], signal(), options), /Invalid image/)
  assert.equal(requests.length, 2)
})

test('restored canonical image messages authorize edits but arbitrary event JSON does not', async t => {
  const { ctx, tools, provider, calls } = await fixture(t)
  ctx.companionImages.register(provider('a'))
  await ctx.companionImages.manage({ kind: 'configure', routes: ['a'] }, signal())
  const tool = tools.get('edit_image')
  const ref = { attachmentId: `sha256:${'c'.repeat(64)}`, mediaType: 'image/png', width: 1, height: 1, bytes: 1 }
  const content = [{ type: 'image', attachment: ref }]
  for (const type of ['user/message', 'tool/result', 'assistant/message', 'system/message', 'developer/message']) {
    const events = JSON.parse(JSON.stringify([{ type, data: type === 'user/message' ? { content } : { message: { content } } }]))
    await tool.execute({ prompt: 'edit', attachment_ids: [ref.attachmentId] }, { signal: signal(), agent: { session: { snapshotEvents: () => events } } })
  }
  assert.equal(calls.length, 5)
  for (const event of [{ type: 'unknown', data: { message: { content } } }, { type: 'assistant/attempt', data: { message: { content } } }, { type: 'user/message', data: { metadata: { content } } }]) await assert.rejects(tool.execute({ prompt: 'edit', attachment_ids: [ref.attachmentId] }, { signal: signal(), agent: { session: { snapshotEvents: () => [event] } } }), /not referenced/)
  for (const id of ['a'.repeat(10000), '/tmp/image.png', 'sha256:bad']) await assert.rejects(tool.execute({ prompt: 'edit', attachment_ids: [id] }, { signal: signal(), agent: { session: { snapshotEvents: () => [] } } }), /1–5 session attachment IDs/)
  assert.equal(calls.length, 5)
})


const sessionExec = events => ({ signal: signal(), agent: { session: { snapshotEvents: () => JSON.parse(JSON.stringify(events)) } } })

test('local processing exists without routes and is withdrawn on fiber disposal', async t => {
  const { ctx, tools } = await fixture(t)
  assert.deepEqual(ctx.companionImages.snapshot().enabledRoutes, [])
  assert.equal(ctx.tools.get('generate_image'), undefined)
  assert.equal(ctx.tools.get('edit_image'), undefined)
  assert.ok(ctx.tools.get('process_image'))
  await ctx.fiber.dispose()
  assert.equal(tools.get('process_image'), undefined)
})

test('processing crops PNG pixels and renders canonical output without provider dispatch', async t => {
  const { ctx, provider, sourceRef, sourcePixels, saved, calls } = await fixture(t)
  let providerCalls = 0
  ctx.companionImages.register(provider('unused', async () => { providerCalls++; throw new Error('must not dispatch') }))
  const tool = ctx.tools.get('process_image')
  const args = { attachment_id: sourceRef.attachmentId, crop: { x: 1, y: 1, width: 2, height: 1 } }
  const value = await tool.execute(args, sessionExec([{ type: 'user/message', data: { content: [{ type: 'image', attachment: sourceRef }] } }]))
  assert.deepEqual(calls, [sourceRef])
  assert.equal(providerCalls, 0)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  const { data, info } = await sharp(saved[0].data).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [2, 1])
  assert.deepEqual(data, sourcePixels.subarray(15, 21))
  const content = tool.output.render(args, value)
  assert.equal(content[0].type, 'text')
  assert.ok(content[0].text.includes(sourceRef.attachmentId))
  assert.match(content[0].text, /2x1/)
  assert.equal(content[1].type, 'image')
  const result = content[1].attachment
  assert.match(result.attachmentId, /^sha256:[a-f0-9]{64}$/)
  assert.notEqual(result.attachmentId, sourceRef.attachmentId)
  assert.ok(content[0].text.includes(result.attachmentId))
  assert.deepEqual([result.width, result.height, result.bytes], [2, 1, saved[0].data.length])
  assert.doesNotMatch(JSON.stringify(content), /base64|data:image|localFilePath/)
})

test('processing authorizes restored user and tool image references for resize', async t => {
  const { ctx, sourceRef, calls, saved } = await fixture(t)
  const tool = ctx.tools.get('process_image')
  for (const type of ['user/message', 'tool/result']) {
    const content = [{ type: 'image', attachment: sourceRef }]
    const value = await tool.execute({ attachment_id: sourceRef.attachmentId, resize: { width: 2, height: 9 } }, sessionExec([{ type, data: type === 'user/message' ? { content } : { message: { content } } }]))
    const ref = JSON.parse(value.image)
    const metadata = await sharp(saved.at(-1).data).metadata()
    assert.equal(metadata.format, 'png')
    assert.deepEqual([ref.width, ref.height], [metadata.width, metadata.height])
    assert.equal(ref.width, 2)
    assert.ok(ref.height < 9)
  }
  assert.deepEqual(calls, [sourceRef, sourceRef])
})

test('processing rejects foreign IDs and arbitrary event JSON before reading bytes', async t => {
  const { ctx, sourceRef, calls, saved } = await fixture(t)
  const tool = ctx.tools.get('process_image')
  const content = [{ type: 'image', attachment: sourceRef }]
  const args = { attachment_id: sourceRef.attachmentId, resize: { width: 2, height: 2 } }
  for (const event of [
    { type: 'unknown', data: { message: { content } } },
    { type: 'user/message', data: { metadata: { content } } },
    { type: 'tool/result', data: { arbitrary: { content } } },
  ]) await assert.rejects(tool.execute(args, sessionExec([event])), /not referenced/)
  await assert.rejects(tool.execute({ ...args, attachment_id: `sha256:${'f'.repeat(64)}` }, sessionExec([{ type: 'user/message', data: { content } }])), /not referenced/)
  assert.deepEqual(calls, [])
  assert.deepEqual(saved, [])
})

test('processing requires a crop or resize before saving output', async t => {
  const { ctx, sourceRef, saved } = await fixture(t)
  const events = [{ type: 'user/message', data: { content: [{ type: 'image', attachment: sourceRef }] } }]
  await assert.rejects(ctx.tools.get('process_image').execute({ attachment_id: sourceRef.attachmentId }, sessionExec(events)), /crop|resize/i)
  assert.deepEqual(saved, [])
})
