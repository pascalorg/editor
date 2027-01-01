import {
  CompressedTexture,
  type CompressedTextureMipmap,
  RGB_BPTC_UNSIGNED_Format,
  RGB_ETC1_Format,
  RGB_ETC2_Format,
  RGB_PVRTC_4BPPV1_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT5_Format,
  type Texture,
} from 'three'
import { requestViewerFrame } from './frame-demand'

/**
 * The transcoded levels of one KTX2 file, for all the textures on its `Source`. The first upload
 * frees them: `shared-texture-uploads` gives the other placements the same GPU texture.
 */
type Ktx2Image = {
  /** One array for all placements, whose levels are emptied in place: see `releaseLevels`. */
  levels: CompressedTextureMipmap[]
  properties: Partial<CompressedTexture>
  userData: { originalByteSize: number; meanLinear?: number[] }
  /** The file again, for the device in use or in a form that every device reads. */
  reload: (uncompressed?: boolean) => Promise<CompressedTexture>
  released: boolean
  /** Set once a second renderer, or a new device, has needed the levels again. */
  kept: boolean
  standInUploaded: boolean
  /** Textures that show the stand-in until the levels are back. */
  waiting: Set<Texture>
  /** The device that cannot read the levels, and for which they could not be loaded either. */
  refusedBy?: DeviceFormats
}

const ktx2Images = new WeakMap<Texture['source'], Ktx2Image>()

/** Three's name of a feature, and what it transcodes to for a device that has it. */
const FORMATS = {
  astcSupported: [RGBA_ASTC_4x4_Format],
  bptcSupported: [RGBA_BPTC_Format, RGB_BPTC_UNSIGNED_Format],
  dxtSupported: [RGBA_S3TC_DXT1_Format, RGBA_S3TC_DXT5_Format],
  etc1Supported: [RGB_ETC1_Format],
  etc2Supported: [RGB_ETC2_Format, RGBA_ETC2_EAC_Format],
  pvrtcSupported: [RGB_PVRTC_4BPPV1_Format, RGBA_PVRTC_4BPPV1_Format],
}
export type DeviceFormats = Partial<Record<string, boolean>>

let device: DeviceFormats = {}
/** What the device that textures are now transcoded for can read. */
export function setKtx2Formats(formats: DeviceFormats): void {
  device = formats
}

/**
 * Asked of the levels themselves and not of when they were made: a file that was on its way when
 * the device changed can land in the format of either.
 */
const isUnreadable = (
  { properties: { format } }: { properties: Partial<CompressedTexture> },
  by = device,
) =>
  Object.entries(FORMATS).some(
    ([feature, formats]) => !by[feature] && (formats as unknown[]).includes(format),
  )

/** Its clones share the levels too: `Texture.copy` copies the array and drops `onUpdate`. */
class SharedKtx2Texture extends CompressedTexture {
  override copy(source: CompressedTexture): this {
    super.copy(source)
    adoptKtx2Image(this)
    return this
  }
}

/**
 * Lets the first upload of `texture` free the levels of `decoded`, which `reload` fetches again
 * for a second renderer, a new device or an export. Two loads of one file at once are given the
 * same `decoded`: they share its image, or the first upload would empty the levels of the other.
 */
export function shareKtx2Image(
  texture: Texture,
  decoded: CompressedTexture,
  reload: Ktx2Image['reload'],
  meanLinear?: number[],
): void {
  let image = ktx2Images.get(decoded.source)
  if (!image) {
    const { format, type, minFilter, magFilter, premultiplyAlpha } = decoded
    const levels = decoded.mipmaps as CompressedTextureMipmap[]
    image = {
      levels,
      properties: {
        isCompressedTexture: true,
        generateMipmaps: false,
        format,
        type,
        minFilter,
        magFilter,
        premultiplyAlpha,
      },
      userData: {
        originalByteSize: levels.reduce((total, level) => total + level.data.byteLength, 0),
        meanLinear,
      },
      reload,
      released: false,
      kept: false,
      standInUploaded: false,
      waiting: new Set(),
    }
    ktx2Images.set(decoded.source, image)
  }
  ktx2Images.set(texture.source, image)
  if (texture !== decoded) texture.image = decoded.image
  adoptKtx2Image(texture)
}

/**
 * Gives a texture the compressed form of its image. The material has held this texture since
 * before the file answered, so it changes in place and keeps its placement. Does nothing to the
 * texture of an ordinary image. `flipY` stays as it is: it does not apply to compressed uploads,
 * and it is part of what decides whether two placements share a GPU texture.
 */
export function adoptKtx2Image(texture: Texture): void {
  const image = ktx2Images.get(texture.source)
  if (!image) return
  Object.setPrototypeOf(texture, SharedKtx2Texture.prototype)
  Object.assign(texture, image.properties, { mipmaps: image.levels, onUpdate: afterUpload })
  Object.assign(texture.userData, image.userData)
}

/** three calls it as soon as the levels are copied to the GPU, and for every placement. */
function afterUpload(texture: Texture): void {
  const image = ktx2Images.get(texture.source)
  if (!image) return
  if (isUnreadable(image)) {
    if (image.refusedBy !== device) awaitLevels(image, texture)
    return
  }
  if (texture.format !== image.properties.format) {
    // Another placement has brought the levels for this device. Not in the middle of an upload.
    queueMicrotask(() => replaceLevels(image, texture))
    return
  }
  if (!image.released) {
    if (!image.kept) releaseLevels(image)
    return
  }
  if (!image.standInUploaded) return
  image.standInUploaded = false
  awaitLevels(image, texture)
}

function awaitLevels(image: Ktx2Image, texture: Texture): void {
  image.waiting.add(texture)
  if (image.waiting.size === 1) void refillLevels(image)
}

/**
 * Empties the level objects themselves, not only our list of them. three's task cache holds the
 * decoded texture while anything holds the file's buffer, and the app does: a tower kept 586 MB of
 * levels that no texture of its scene could reach.
 */
function releaseLevels(image: Ktx2Image): void {
  const { levels } = image
  const { data, width, height } = levels.at(-1)!
  const blocks = Math.ceil(width / 4) * Math.ceil(height / 4)
  const block = new Uint8Array(data.buffer, data.byteOffset, data.byteLength / blocks).slice()
  for (const level of levels) standIn(image, block, level)
  image.released = true
}

/**
 * What a released level becomes: its size, and one block of the smallest level (the mean colour)
 * repeated on demand. A texture cloned later, a second renderer or a new device then shows a flat
 * colour until `refillLevels` is done. Empty levels would be an invalid upload, and blocks of
 * zeros decode to an error colour in ASTC.
 */
function standIn(image: Ktx2Image, block: Uint8Array, level: CompressedTextureMipmap): void {
  const { width } = level
  const { byteLength } = level.data
  Object.defineProperties(level, {
    // three reads the width of a level only to upload it. The upload budget reads `data` alone.
    width: {
      get() {
        image.standInUploaded = true
        return width
      },
    },
    data: {
      get() {
        const bytes = new Uint8Array(byteLength)
        bytes.set(block)
        for (let filled = block.length; filled < byteLength; filled *= 2) {
          bytes.copyWithin(filled, 0, filled)
        }
        return bytes
      },
    },
  })
}

/** Fetches the file again. From then on its levels stay: two renderers would take turns here. */
async function refillLevels(image: Ktx2Image): Promise<void> {
  const { waiting } = image
  try {
    const { mipmaps, format, type } = await image.reload()
    image.levels.splice(0, image.levels.length, ...mipmaps)
    Object.assign(image.properties, { format, type })
    image.released = false
    image.kept = true
    for (const texture of waiting) replaceLevels(image, texture)
  } catch (error) {
    // It would ask again with every upload.
    image.refusedBy = device
    console.warn('[viewer] Could not load a KTX2 texture again; it keeps its mean colour.', error)
  }
  waiting.clear()
}

function replaceLevels(image: Ktx2Image, texture: Texture): void {
  const { format, type } = image.properties
  if (texture.format !== format) {
    // A GPU texture keeps its format, and one that the device refused is three's empty one.
    texture.dispose()
    Object.assign(texture, { format, type })
  }
  // A new image object: a shared GPU texture is written once per image.
  texture.image = { ...(texture.image as object) }
  texture.version++
  requestViewerFrame('material-texture')
}

/**
 * The texture with its levels in memory, or a copy that has them, in a format that a device with
 * `readFormats` reads: by default the one that textures are transcoded for. The levels can be of another
 * device than either, whether they were ever uploaded or not.
 */
export async function readKtx2Levels(
  texture: Texture,
  readFormats?: () => DeviceFormats,
): Promise<Texture> {
  const image = ktx2Images.get(texture.source)
  const formats = readFormats?.()
  if (!image) {
    // One from inside a model: there is no file to read again, and it would come out black.
    if (
      formats &&
      isUnreadable({ properties: { format: (texture as CompressedTexture).format } }, formats)
    )
      throw new Error(`The GPU cannot read the compressed texture "${texture.name}" of a model.`)
    return texture
  }
  const lacking = image.released || isUnreadable(image, formats)
  if (!lacking && texture.format === image.properties.format) return texture
  let levels: Partial<CompressedTexture> = { ...image.properties, mipmaps: image.levels }
  if (lacking) {
    levels = await image.reload()
    // The reader is not the device in use, or that one changed while the file was on its way.
    if (isUnreadable({ properties: levels }, formats)) levels = await image.reload(true)
  }
  const { mipmaps, format, type } = levels
  const readable = texture.clone()
  // The levels may be in the format of another device than the one the texture was drawn on.
  Object.assign(readable, { mipmaps, format, type })
  readable.onUpdate = null
  return readable
}
