import sharp from 'sharp'

/** Fixed safety ceilings, not user-configurable generation settings. */
export const IMAGE_PROCESSING_LIMITS = Object.freeze({
  maxBytes: 20 * 1024 * 1024,
  maxSide: 32_768,
  maxPixels: 64 * 1024 * 1024,
})

export interface ImageProcessingSpec {
  /** Display-oriented pixel coordinates; cropping happens before resizing. */
  crop?: { x: number; y: number; width: number; height: number }
  /** Fit inside this box, preserving aspect ratio. Upscaling is permitted. */
  resize?: { width: number; height: number }
}

export interface ProcessedImage {
  data: Uint8Array
  mediaType: 'image/png'
  width: number
  height: number
}

function dimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= IMAGE_PROCESSING_LIMITS.maxSide
}

function boundedSize(width: number, height: number): boolean {
  return dimension(width) && dimension(height) && width * height <= IMAGE_PROCESSING_LIMITS.maxPixels
}

function inputFormat(data: Uint8Array): string | undefined {
  if (data.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => data[i] === v)) return 'png'
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'jpeg'
  const ascii = (start: number, end: number) => String.fromCharCode(...data.subarray(start, end))
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  return undefined
}

/**
 * Decode bounded PNG/JPEG/WebP/GIF bytes, crop, then resize using Lanczos3.
 * EXIF orientation is applied before interpreting crop coordinates. Animation is
 * deliberately flattened to its first frame. Output is metadata-free sRGB PNG.
 * No filesystem, network, attachment lookup, or model route is used here.
 * Cancellation discards results after native work settles; it cannot preempt libvips.
 */
export async function processImage(
  input: { data: Uint8Array; mediaType: string },
  spec: ImageProcessingSpec,
  signal: AbortSignal,
): Promise<ProcessedImage> {
  signal.throwIfAborted()
  if (!input || !(input.data instanceof Uint8Array) || !input.data.byteLength || input.data.byteLength > IMAGE_PROCESSING_LIMITS.maxBytes) {
    throw new Error('Image input must contain between 1 byte and 20 MiB.')
  }
  const format = inputFormat(input.data)
  if (!format || input.mediaType !== `image/${format}`) {
    throw new Error('Image input must be PNG, JPEG, WebP, or GIF with a matching media type.')
  }
  if (!spec || (!spec.crop && !spec.resize)) throw new Error('Specify a crop or resize operation.')
  const { crop, resize } = spec
  if (crop && (!Number.isSafeInteger(crop.x) || crop.x < 0 || !Number.isSafeInteger(crop.y) || crop.y < 0 || !boundedSize(crop.width, crop.height))) {
    throw new Error('Crop coordinates must be nonnegative integers and crop dimensions must be bounded positive integers.')
  }
  if (resize && !boundedSize(resize.width, resize.height)) {
    throw new Error('Resize dimensions must be bounded positive integers.')
  }

  // Copy bytes once so callers cannot mutate input between metadata and decoding.
  const bytes = Buffer.from(input.data)
  const image = sharp(bytes, { failOn: 'error', limitInputPixels: IMAGE_PROCESSING_LIMITS.maxPixels, pages: 1 })
  try {
    const metadata = await image.metadata()
    signal.throwIfAborted()
    if (metadata.format !== format || !boundedSize(metadata.width, metadata.height)) {
      throw new Error('Image dimensions exceed processing limits.')
    }
    const swap = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8
    const width = swap ? metadata.height : metadata.width
    const height = swap ? metadata.width : metadata.height
    if (crop && (crop.x + crop.width > width || crop.y + crop.height > height)) {
      throw new Error('Crop rectangle is outside the image bounds.')
    }
    image.autoOrient()
    if (crop) image.extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
    if (resize) image.resize(resize.width, resize.height, { fit: 'inside', kernel: sharp.kernel.lanczos3 })
    const result = await image.toColourspace('srgb').png({ compressionLevel: 9, adaptiveFiltering: false, palette: false }).toBuffer({ resolveWithObject: true })
    signal.throwIfAborted()
    if (!boundedSize(result.info.width, result.info.height) || result.data.byteLength > IMAGE_PROCESSING_LIMITS.maxBytes) {
      throw new Error('Processed image exceeds output limits.')
    }
    return { data: result.data, mediaType: 'image/png', width: result.info.width, height: result.info.height }
  } catch (error) {
    signal.throwIfAborted()
    // Keep validation actionable, but do not leak native decoder errors or internals.
    if (error instanceof Error && ['Image dimensions exceed processing limits.', 'Crop rectangle is outside the image bounds.', 'Processed image exceeds output limits.'].includes(error.message)) throw error
    throw new Error('Image could not be decoded or processed safely.')
  } finally {
    image.destroy()
  }
}
