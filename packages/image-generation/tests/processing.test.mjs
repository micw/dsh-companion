import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { IMAGE_PROCESSING_LIMITS, processImage } from '../lib/processing.js'

const signal = () => new AbortController().signal
async function fixture() {
  const pixels = Buffer.alloc(10 * 8 * 3)
  for (let y = 0; y < 8; y++) for (let x = 0; x < 10; x++) {
    pixels.set(x < 5 ? [255, 0, 0] : [0, 0, 255], (y * 10 + x) * 3)
  }
  return { data: await sharp(pixels, { raw: { width: 10, height: 8, channels: 3 } }).png().toBuffer(), mediaType: 'image/png' }
}

test('crop selects exact source pixels and produces deterministic metadata-free PNG', async () => {
  const input = await fixture()
  const spec = { crop: { x: 5, y: 2, width: 3, height: 4 } }
  const result = await processImage(input, spec, signal())
  assert.equal(result.mediaType, 'image/png')
  assert.deepEqual([result.width, result.height], [3, 4])
  assert.deepEqual(result.data, (await processImage(input, spec, signal())).data)
  const pixels = await sharp(result.data).raw().toBuffer()
  for (let i = 0; i < pixels.length; i += 3) assert.deepEqual([...pixels.subarray(i, i + 3)], [0, 0, 255])
  const metadata = await sharp(result.data).metadata()
  assert.equal(metadata.exif, undefined)
  assert.equal(metadata.icc, undefined)
})

test('crop precedes aspect-preserving resize and permits ordinary upscaling', async () => {
  const result = await processImage(await fixture(), { crop: { x: 5, y: 0, width: 5, height: 8 }, resize: { width: 20, height: 20 } }, signal())
  assert.deepEqual([result.width, result.height], [13, 20])
  const resized = await processImage(await fixture(), { resize: { width: 5, height: 5 } }, signal())
  assert.deepEqual([resized.width, resized.height], [5, 4])
})

test('rejects empty operations, invalid integers, oversized dimensions, and out-of-bounds crops', async () => {
  const input = await fixture()
  for (const spec of [
    {}, { crop: { x: -1, y: 0, width: 1, height: 1 } },
    { crop: { x: 0.5, y: 0, width: 1, height: 1 } },
    { crop: { x: 9, y: 0, width: 2, height: 1 } },
    { crop: { x: 0, y: 8, width: 1, height: 1 } },
    { resize: { width: 0, height: 1 } }, { resize: { width: NaN, height: 1 } },
    { resize: { width: Infinity, height: 1 } },
    { resize: { width: IMAGE_PROCESSING_LIMITS.maxSide + 1, height: 1 } },
    { resize: { width: 32768, height: 32768 } },
  ]) await assert.rejects(processImage(input, spec, signal()))
})

test('rejects unsupported formats, mismatched media types, corrupt and oversized inputs', async () => {
  const spec = { resize: { width: 1, height: 1 } }
  for (const input of [
    { data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), mediaType: 'image/svg+xml' },
    { ...await fixture(), mediaType: 'image/jpeg' },
    { data: Buffer.alloc(0), mediaType: 'image/png' },
    { data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), mediaType: 'image/png' },
    { data: Buffer.alloc(IMAGE_PROCESSING_LIMITS.maxBytes + 1), mediaType: 'image/png' },
  ]) await assert.rejects(processImage(input, spec, signal()))
})

test('accepts supported raster codecs and applies EXIF orientation before cropping', async () => {
  const input = await fixture()
  for (const format of ['jpeg', 'webp', 'gif']) {
    const data = await sharp(input.data).toFormat(format).toBuffer()
    const result = await processImage({ data, mediaType: `image/${format}` }, { resize: { width: 10, height: 8 } }, signal())
    assert.deepEqual([result.width, result.height], [10, 8])
  }
  const rotated = await sharp(input.data).jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const result = await processImage({ data: rotated, mediaType: 'image/jpeg' }, { crop: { x: 0, y: 8, width: 8, height: 2 } }, signal())
  assert.deepEqual([result.width, result.height], [8, 2])
})

test('rejects oversized decoded dimensions even when compressed input is tiny', async () => {
  const data = await sharp({ create: { width: IMAGE_PROCESSING_LIMITS.maxSide + 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer()
  assert.ok(data.byteLength < 2048)
  await assert.rejects(processImage({ data, mediaType: 'image/png' }, { resize: { width: 1, height: 1 } }, signal()), /dimensions exceed/)
})

test('copies input bytes before asynchronous decoding', async () => {
  const input = await fixture()
  const pending = processImage(input, { resize: { width: 5, height: 4 } }, signal())
  input.data.fill(0)
  const result = await pending
  assert.deepEqual([result.width, result.height], [5, 4])
})

test('honors cancellation before decoding and discards in-flight results', async () => {
  const input = await fixture()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(processImage(input, { resize: { width: 1, height: 1 } }, controller.signal), { name: 'AbortError' })
  const active = new AbortController()
  const pending = processImage(input, { resize: { width: 20, height: 20 } }, active.signal)
  active.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})
