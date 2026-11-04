/** Bounded, single-dispatch image transport. Attachment decoding belongs to DSH. */
import { normalizeServiceRoot } from './wire/client.js'

export interface CodexImageRequest {
  readonly operation: 'generate' | 'edit'
  readonly model: string
  readonly size?: 'auto' | '1024x1024' | '1536x1024' | '1024x1536'
  readonly quality?: 'auto' | 'low' | 'medium' | 'high'
  readonly background?: 'auto' | 'opaque' | 'transparent'
  readonly prompt: string
  readonly images?: readonly { readonly data: Uint8Array; readonly mediaType: string }[]
}
export interface CodexImageResult {
  readonly data: Uint8Array
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
}
export interface CodexImageAdapterOptions {
  readonly connection: () => Promise<{ readonly baseURL: string; readonly apiKey?: string }>
  readonly fetch?: typeof fetch
}
/** Safe public failure facts; never retain upstream errors, URLs, bodies, or credentials. */
export class ImageRequestError extends Error {
  constructor(
    readonly code: string,
    readonly dispatched = false,
    readonly status?: number,
    readonly outcomeUnknown = dispatched,
  ) {
    super(status === undefined ? 'Image provider request failed' : `Image provider request failed (HTTP ${status})`)
    this.name = 'ImageRequestError'
  }
}
const BODY_LIMIT = 32 * 1024 * 1024
const IMAGE_LIMIT = 20 * 1024 * 1024
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as const

export class CodexImageAdapter {
  private readonly transport: typeof fetch
  constructor(private readonly options: CodexImageAdapterOptions) {
    this.transport = options.fetch ?? globalThis.fetch
  }

  async run(request: CodexImageRequest, signal: AbortSignal): Promise<readonly CodexImageResult[]> {
    signal.throwIfAborted()
    validateRequest(request)
    let dispatched = false
    const combined = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
    try {
      const connection = await this.options.connection()
      combined.throwIfAborted()
      const root = normalizeServiceRoot(connection.baseURL)
      const base = root.endsWith('/v1') ? root : `${root}/v1`
      const headers: Record<string, string> = { accept: 'application/json' }
      if (connection.apiKey !== undefined && connection.apiKey.length > 0) headers.authorization = `Bearer ${connection.apiKey}`
      const fields = { model: request.model, prompt: request.prompt, n: 1, quality: request.quality ?? 'auto', size: request.size ?? 'auto', background: request.background ?? 'auto', response_format: 'b64_json' }
      let body: string | FormData
      if (request.operation === 'generate') {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(fields)
      } else {
        body = new FormData()
        for (const [key, value] of Object.entries(fields)) body.set(key, String(value))
        request.images!.forEach((image, index) => {
          const mediaType = image.mediaType as CodexImageResult['mediaType']
          ;(body as FormData).append('image[]', new Blob([Uint8Array.from(image.data)], { type: mediaType }), `reference-${index + 1}.${extensions[mediaType]}`)
        })
      }
      combined.throwIfAborted()
      dispatched = true
      const response = await this.transport(`${base}/images/${request.operation === 'generate' ? 'generations' : 'edits'}`, {
        method: 'POST', headers, body, signal: combined, redirect: 'error',
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new ImageRequestError('HTTP_ERROR', true, response.status)
      }
      const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        await response.body?.cancel()
        throw new ImageRequestError('INVALID_RESPONSE', true)
      }
      const envelope: unknown = JSON.parse(await readBounded(response, combined))
      if (!isRecord(envelope) || !Array.isArray(envelope.data) || envelope.data.length !== 1) throw new ImageRequestError('INVALID_RESPONSE', true)
      let total = 0
      return envelope.data.map((item: unknown) => {
        if (!isRecord(item) || 'url' in item || typeof item.b64_json !== 'string') throw new ImageRequestError('INVALID_RESPONSE', true)
        const value = item.b64_json
        if (value.length === 0 || value.length > Math.ceil(IMAGE_LIMIT / 3) * 4 || value.length % 4 !== 0
          || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) throw new ImageRequestError('INVALID_RESPONSE', true)
        const data = Buffer.from(value, 'base64')
        if (data.toString('base64') !== value || data.length > IMAGE_LIMIT || (total += data.length) > 64 * 1024 * 1024) throw new ImageRequestError('RESPONSE_TOO_LARGE', true)
        const mediaType = imageType(data)
        if (mediaType === undefined) throw new ImageRequestError('INVALID_RESPONSE', true)
        return { data: Uint8Array.from(data), mediaType }
      })
    } catch (error) {
      if (error instanceof ImageRequestError) throw error
      throw new ImageRequestError(combined.aborted ? (signal.aborted ? 'ABORTED' : 'TIMEOUT') : dispatched ? 'INVALID_RESPONSE' : 'INVALID_CONNECTION', dispatched)
    }
  }
}

function validateRequest(request: CodexImageRequest): void {
  if (request.model !== 'gpt-image-2' || (request.operation !== 'generate' && request.operation !== 'edit')
    || typeof request.prompt !== 'string' || request.prompt.trim().length === 0 || request.prompt.length > 32_000) throw new ImageRequestError('INVALID_REQUEST')
  for (const [key, choices] of Object.entries({ size: ['auto', '1024x1024', '1536x1024', '1024x1536'], quality: ['auto', 'low', 'medium', 'high'], background: ['auto', 'opaque', 'transparent'] })) {
    const value = request[key as 'size' | 'quality' | 'background']
    if (value !== undefined && !choices.includes(value)) throw new ImageRequestError('INVALID_REQUEST')
  }
  const images = request.images ?? []
  if (!Array.isArray(images) || images.length > 5 || (request.operation === 'generate' ? images.length !== 0 : images.length === 0)) throw new ImageRequestError('INVALID_REQUEST')
  let total = 0
  for (const image of images) {
    if (!(image.data instanceof Uint8Array) || (total += image.data.byteLength) > IMAGE_LIMIT
      || imageType(image.data) !== image.mediaType || imageType(image.data) === undefined) throw new ImageRequestError('INVALID_REQUEST')
  }
}
function imageType(data: Uint8Array): CodexImageResult['mediaType'] | undefined {
  if (data.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => data[i] === v)) return 'image/png'
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg'
  const ascii = (start: number, end: number) => String.fromCharCode(...data.subarray(start, end))
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif'
  if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  return undefined
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > BODY_LIMIT) {
    await response.body?.cancel()
    throw new ImageRequestError('RESPONSE_TOO_LARGE', true)
  }
  if (response.body === null) throw new ImageRequestError('INVALID_RESPONSE', true)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const next = await reader.read()
      signal.throwIfAborted()
      if (next.done) break
      size += next.value.byteLength
      if (size > BODY_LIMIT) throw new ImageRequestError('RESPONSE_TOO_LARGE', true)
      chunks.push(next.value)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
