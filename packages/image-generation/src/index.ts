/** Independent image routes using canonical DSH tools, configuration, and attachments. */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-config-editor'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { decodeImageCommand, decodeImageSnapshot } from './protocol.js'
import { processImage } from './processing.js'
import type { ImageCommand, ImageRouteInfo, ImageSnapshot } from './protocol.js'
export type { ImageCommand, ImageRouteInfo, ImageSnapshot } from './protocol.js'

export interface ImageBytes { data: Uint8Array; mediaType: ImageMediaType }
export interface ImageOptions {
  size?: 'auto' | '1024x1024' | '1536x1024' | '1024x1536'
  quality?: 'auto' | 'low' | 'medium' | 'high'
  background?: 'auto' | 'opaque' | 'transparent'
}
const imageOptionChoices = {
  size: ['auto', '1024x1024', '1536x1024', '1024x1536'],
  quality: ['auto', 'low', 'medium', 'high'],
  background: ['auto', 'opaque', 'transparent'],
} as const
export function resolveImageOptions(options: ImageOptions = {}): Required<ImageOptions> {
  for (const key of ['size', 'quality', 'background'] as const) {
    const value = options[key]
    if (value !== undefined && !(imageOptionChoices[key] as readonly unknown[]).includes(value)) throw new Error(`Invalid image ${key}`)
  }
  return { size: options.size ?? 'auto', quality: options.quality ?? 'auto', background: options.background ?? 'auto' }
}
export interface ImageRequest extends ImageOptions {
  operation: 'generate' | 'edit'
  model: 'gpt-image-2'
  prompt: string
  images?: readonly ImageBytes[]
}
export interface ImageProvider extends ImageRouteInfo {
  run(request: ImageRequest, signal: AbortSignal): Promise<readonly ImageBytes[]>
}
export interface Config { routes: Volatile<string[]> }
declare module '@deepseek-ai/cordis' { interface Context { companionImages: CompanionImages } }

/** Enabled image routes never enter the chat model catalog. */
export class CompanionImages extends TypertRemoteService {
  static inject = ['tools', 'attachments', 'configEditor']
  static Config = z.object({ routes: z.array(z.string()).default([]).volatile() })
  private readonly providers = new Map<string, ImageProvider>()
  private toolsDispose: (() => void) | undefined
  constructor(private readonly owner: Context, readonly config: Config) { super(owner, 'companionImages') }
  protected [Service.init](): void {
    this.ctx.on('loader/volatile-update', () => this.refreshTools())
    this.ctx.effect(() => () => { this.toolsDispose?.(); this.providers.clear() })
    this.ctx.effect(() => this.registerProcessingTool())
  }
  /** Register a route for the lifetime of the caller's provider instance. */
  register(provider: ImageProvider): () => void {
    if (this.providers.has(provider.id)) throw new Error('Duplicate image route')
    this.providers.set(provider.id, provider)
    this.refreshTools()
    return () => {
      if (this.providers.get(provider.id) !== provider) return
      this.providers.delete(provider.id)
      this.refreshTools()
    }
  }
  /** Manage only ordered, registered route identities, never URLs or credentials. */
  @Remote('manage')
  async manage(command: ImageCommand, signal: AbortSignal): Promise<ImageSnapshot> {
    signal.throwIfAborted()
    command = decodeImageCommand(command)
    if (command.kind === 'configure') {
      const routes = command.routes
      if (!Array.isArray(routes) || routes.length > 32 || routes.some(id => typeof id !== 'string' || !this.providers.has(id))
        || new Set(routes).size !== routes.length) throw new Error('Select unique registered image routes')
      const entry = this.owner.fiber.entry
      if (entry === undefined) throw new Error('Image settings configuration is unavailable')
      await this.owner.configEditor.edit(entry, current => ({ ...current, routes: [...routes] }))
      this.refreshTools()
    }
    return this.snapshot()
  }
  snapshot(): ImageSnapshot {
    return decodeImageSnapshot({ routes: [...this.providers.values()].map(({ id, displayName, accountProvider, model, operations }) =>
      ({ id, displayName, accountProvider, model, operations })), enabledRoutes: [...this.config.routes.get()] })
  }
  /** Resolve before dispatch; failures after dispatch are never retried on another account. */
  async run(operation: ImageRequest['operation'], prompt: string, route: string | undefined,
    images: readonly ImageBytes[], signal: AbortSignal, options: ImageOptions = {}): Promise<{ route: string; images: readonly ImageAttachmentRef[] }> {
    signal.throwIfAborted()
    if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 32000) throw new Error('Provide a prompt of 1–32000 characters')
    if (images.length > 5 || (operation === 'edit' && images.length === 0)) throw new Error('Editing requires 1–5 session images')
    if (images.reduce((total, image) => total + image.data.byteLength, 0) > 64 * 1024 * 1024) throw new Error('Reference images exceed 64 MiB')
    const resolvedOptions = resolveImageOptions(options)
    const enabled = this.config.routes.get()
    if (route !== undefined && !enabled.includes(route)) throw new Error('Image route is not enabled in image settings')
    const provider = (route === undefined ? enabled : [route]).map(id => this.providers.get(id))
      .find(candidate => candidate?.operations.includes(operation))
    if (provider === undefined) throw new Error('No enabled compatible image route is available')
    const output = await provider.run({ operation, model: 'gpt-image-2', prompt, ...resolvedOptions, ...(operation === 'edit' ? { images } : {}) }, signal)
    signal.throwIfAborted()
    if (output.length === 0 || output.length > 5 || output.reduce((total, image) => total + image.data.byteLength, 0) > 64 * 1024 * 1024) throw new Error('Image provider returned an invalid or oversized result')
    const refs = await this.ctx.attachments.saveImages(output)
    return { route: provider.id, images: refs }
  }
  private registerProcessingTool(): () => void {
    return this.ctx.tools.register(defineTool({
      name: 'process_image',
      description: 'Crop and/or resize a session image for closer inspection. Uses the exact attachment ID shown beside the image. Pixel coordinates refer to the stored image, with origin at the top left. Cropping happens before aspect-preserving resize into the requested bounding box. Upscaling creates no new detail. Local processing does not call an image provider.',
      parameters: {
        attachment_id: { type: 'string', required: true, description: 'Exact sha256: attachment ID of an image already in this session.' },
        crop: { type: 'object', additionalProperties: false, properties: {
          x: { type: 'number', required: true }, y: { type: 'number', required: true },
          width: { type: 'number', required: true }, height: { type: 'number', required: true },
        }, description: 'Optional in-bounds integer pixel rectangle. Provide crop and/or resize.' },
        resize: { type: 'object', additionalProperties: false, properties: {
          width: { type: 'number', required: true }, height: { type: 'number', required: true },
        }, description: 'Optional positive integer bounding-box dimensions. Aspect ratio is preserved.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          source: { type: 'string', required: true }, image: { type: 'string', required: true },
        } },
        render: (_args, value) => {
          const attachment = JSON.parse(value.image) as ImageAttachmentRef
          return [{ type: 'text', text: `Processed image ${value.source}. Result ${attachment.attachmentId}; ${attachment.width}x${attachment.height}px. Deterministic crop/resize; no new image detail was generated.` },
            { type: 'image', attachment }] as ContentBlock[]
        },
      },
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        if (exec.agent === undefined || !/^sha256:[a-f0-9]{64}$/.test(args.attachment_id)) throw new Error('Provide a session image attachment ID')
        const ref = referencedImage(exec.agent.session.snapshotEvents(), args.attachment_id)
        if (ref === undefined) throw new Error('Image is not referenced by this session')
        const source = await this.ctx.attachments.readImage(ref, exec.signal)
        const processed = await processImage({ data: source.data, mediaType: source.ref.mediaType }, {
          ...(args.crop === undefined ? {} : { crop: args.crop }),
          ...(args.resize === undefined ? {} : { resize: args.resize }),
        }, exec.signal)
        exec.signal.throwIfAborted()
        const images = await this.ctx.attachments.saveImages([processed])
        return { source: ref.attachmentId, image: JSON.stringify(images[0]) }
      },
    }))
  }
  private refreshTools(): void {
    this.toolsDispose?.()
    this.toolsDispose = undefined
    const routes = this.config.routes.get().filter(id => this.providers.has(id))
    if (routes.length === 0) return
    const disposers: (() => void)[] = []
    for (const operation of ['generate', 'edit'] as const) {
      const choices = routes.filter(id => this.providers.get(id)!.operations.includes(operation))
      if (choices.length === 0) continue
      disposers.push(this.ctx.tools.register(defineTool({
        name: operation === 'generate' ? 'generate_image' : 'edit_image',
        description: operation === 'generate' ? 'Generate an image from a prompt. Uses a configured image account and may consume its quota.'
          : 'Edit 1–5 images already referenced in this session. Use exact attachment IDs shown beside the images in `Image ... (sha256:...)` handles. Uses a configured image account and may consume its quota.',
        parameters: {
          prompt: { type: 'string', required: true, description: 'Image generation or editing instructions.' },
          route: { type: 'string', enum: choices, description: 'Optional enabled image account route; otherwise use configured priority.' },
          size: { type: 'string', enum: [...imageOptionChoices.size], description: 'Output dimensions; defaults to auto.' },
          quality: { type: 'string', enum: [...imageOptionChoices.quality], description: 'Output quality; defaults to auto.' },
          background: { type: 'string', enum: [...imageOptionChoices.background], description: 'Output background; defaults to auto.' },
          ...(operation === 'edit' ? { attachment_ids: { type: 'array' as const, required: true, items: { type: 'string' as const }, description: '1–5 exact sha256: attachment IDs shown beside images already in this session; not file paths or image numbers.' } } : {}),
        },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { route: { type: 'string', required: true }, images: { type: 'string', required: true } } },
          render: (_args, value) => {
            const images = JSON.parse(value.images) as ImageAttachmentRef[]
            return [{ type: 'text', text: `Image created with ${value.route}. Attachment IDs for further edits: ${images.map(image => image.attachmentId).join(', ')}.` },
              ...images.map(attachment => ({ type: 'image' as const, attachment }))] as ContentBlock[]
          },
        },
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
          const images: ImageBytes[] = []
          if (operation === 'edit') {
            if (exec.agent === undefined) throw new Error('Editing requires a calling session')
            const ids = 'attachment_ids' in args ? args.attachment_ids : undefined
            if (!Array.isArray(ids) || ids.length < 1 || ids.length > 5 || ids.some(id => typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id))) throw new Error('Provide 1–5 session attachment IDs')
            for (const id of ids) {
              const ref = referencedImage(exec.agent.session.snapshotEvents(), id)
              if (ref === undefined) throw new Error('Image is not referenced by this session')
              const image = await this.ctx.attachments.readImage(ref, exec.signal)
              if (images.reduce((total, input) => total + input.data.byteLength, 0) + image.data.byteLength > 64 * 1024 * 1024) throw new Error('Reference images exceed 64 MiB')
              images.push({ data: image.data, mediaType: image.ref.mediaType })
            }
          }
          const result = await this.run(operation, args.prompt, args.route, images, exec.signal, { size: args.size ?? 'auto', quality: args.quality ?? 'auto', background: args.background ?? 'auto' })
          return { route: result.route, images: JSON.stringify(result.images) }
        },
      })))
    }
    this.toolsDispose = () => { for (const dispose of disposers) dispose() }
  }
}

/** Authorize only canonical committed message/image fields, never arbitrary event JSON. */
function referencedImage(events: readonly { type: string; data: unknown }[], id: string): ImageAttachmentRef | undefined {
  for (const event of events) {
    if (typeof event.data !== 'object' || event.data === null) continue
    const data = event.data as { content?: unknown; message?: { content?: unknown } }
    const content = event.type === 'user/message' ? data.content
      : ['tool/result', 'system/message', 'developer/message', 'assistant/message'].includes(event.type) ? data.message?.content : undefined
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block !== 'object' || block === null || block.type !== 'image') continue
      const attachment = block.attachment as ImageAttachmentRef | undefined
      if (attachment?.attachmentId === id
        && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.mediaType)
        && [attachment.width, attachment.height, attachment.bytes].every(value => Number.isSafeInteger(value) && value > 0)) return attachment
    }
  }
  return undefined
}
export default CompanionImages
