import { CompressedTexture, type CompressedTextureMipmap, type Texture } from 'three'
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
  reload: () => Promise<CompressedTexture>
  released: boolean
  /** Set once a second renderer, or a new device, has needed the levels again. */
  kept: boolean
  standInUploaded: boolean
  /** Textures that show the stand-in until the levels are back. */
  waiting: Set<Texture>
}

const ktx2Images = new WeakMap<Texture['source'], Ktx2Image>()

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
  if (!image.released) {
    if (!image.kept) releaseLevels(image)
    return
  }
  if (!image.standInUploaded) return
  image.standInUploaded = false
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
    const { mipmaps, format } = await image.reload()
    if (format !== image.properties.format)
      throw new Error('The new device needs another texture format')
    image.levels.splice(0, image.levels.length, ...mipmaps)
    image.released = false
    image.kept = true
    for (const texture of waiting) {
      // A new image object: a shared GPU texture is written once per image.
      texture.image = { ...(texture.image as object) }
      texture.version++
    }
    requestViewerFrame('material-texture')
  } catch (error) {
    console.warn('[viewer] Could not load a KTX2 texture again; it keeps its mean colour.', error)
  }
  waiting.clear()
}

/**
 * The texture with its levels in memory, or a copy that has them. For a caller with a renderer of
 * its own that cannot wait for a later frame: the decompressor of an export.
 */
export async function withKtx2Levels(texture: Texture): Promise<Texture> {
  const image = ktx2Images.get(texture.source)
  if (!image?.released) return texture
  const { mipmaps } = await image.reload()
  const readable = texture.clone()
  readable.mipmaps = mipmaps
  readable.onUpdate = null
  return readable
}
