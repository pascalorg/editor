import {
  Cache,
  CompressedTexture,
  DataTexture,
  FileLoader,
  ImageLoader,
  LinearFilter,
  LinearMipmapLinearFilter,
  type PixelFormat,
  RGBAFormat,
  Texture,
  TextureLoader,
  UnsignedByteType,
  type WebGLRenderer,
} from 'three'
// Deep path, NOT the `Addons.js` aggregate: the aggregate re-exports
// LottieLoader/TTFLoader, whose CDN URL imports (`lottie-web`, `opentype.js`)
// crash bun's test runtime for every consumer of the viewer barrel.
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { WorkerPool } from 'three/examples/jsm/utils/WorkerPool.js'
import { type DeviceFormats, readKtx2Levels, setKtx2Formats, shareKtx2Image } from './ktx2-image'
import { pendingPerfWork } from './perf-pending-work'
import { getViewerConfig } from './viewer-config'

export { adoptKtx2Image } from './ktx2-image'

/** The private KTX2Loader surface this module relies on (stable across three
 *  releases but not part of the public types). */
type KTX2LoaderInternals = {
  transcoderPath: string
  transcoderPending: Promise<void> | null
  workerPool: WorkerPool & { workerCreator: (() => Worker) | null }
  workerConfig: Record<string, boolean> | null
  _createTexture(buffer: ArrayBuffer, config?: Record<string, unknown>): Promise<unknown>
}

/** Base width/height of a Basis-supercompressed KTX2 payload needing transcode
 *  (vkFormat 0 = ETC1S/UASTC) whose dimensions aren't block-aligned, or null
 *  for anything safe. Little-endian u32s: vkFormat at byte 12, pixelWidth at
 *  20, pixelHeight at 24. */
function readMisalignedBasisSize(buffer: ArrayBuffer): { width: number; height: number } | null {
  if (buffer.byteLength < 28) return null
  const view = new DataView(buffer)
  const vkFormat = view.getUint32(12, true)
  if (vkFormat !== 0) return null
  const width = view.getUint32(20, true)
  const height = view.getUint32(24, true)
  return width % 4 !== 0 || height % 4 !== 0 ? { width, height } : null
}

const pendingTextureLoads = new Set<symbol>()
const failedTextureUrls = new Set<string>()

/**
 * `pending` counts all shared KTX2 loads in flight (GLTF and finish materials);
 * `failed` counts shared GLTF/direct KTX2 load failures (`materials.ts` tracks
 * finish-material failures separately after origin fallback).
 */
export function ktx2TextureLoadState(): { pending: number; failed: number } {
  return { pending: pendingTextureLoads.size, failed: failedTextureUrls.size }
}

/** Three keeps a failed start (a transcoder that was not found) for every later file. */
class RestartingKtx2Loader extends KTX2Loader {
  override init(): Promise<void> {
    const internals = this as unknown as KTX2LoaderInternals
    const started = !internals.transcoderPending
    const pending = super.init() as unknown as Promise<void>
    if (started)
      pending.catch(() => {
        if (internals.transcoderPending !== pending) return
        internals.transcoderPending = null
        // No worker has started: this takes back what the start counted.
        KTX2Loader.prototype.dispose.call(this)
      })
    return pending
  }
}

/**
 * KTX2Loader that survives block-misaligned textures. WebGPU rejects
 * block-compressed textures whose base dimensions aren't multiples of 4;
 * three's KTX2Loader only warns and transcodes anyway, and the resulting
 * invalid texture poisons every render pass that binds it (endless
 * "Invalid BindGroup … Invalid CommandBuffer" spam — baked GLBs carrying an
 * odd-sized user-item texture triggered exactly this). Such payloads are
 * routed to a fallback loader whose support flags report no compressed
 * formats, which makes the transcoder emit plain RGBA32 — uncompressed
 * textures have no alignment requirement.
 */
class AlignmentSafeKTX2Loader extends RestartingKtx2Loader {
  private readonly perfLoads = new Set<ReturnType<typeof pendingPerfWork>>()
  /** Workers and decoded files by the formats that the device supports: a worker keeps its own. */
  private readonly byFormats = new Map<
    string,
    { pool: KTX2LoaderInternals['workerPool']; tasks: WeakMap<ArrayBuffer, Promise<unknown>> }
  >()
  private alignedTaskCache = new WeakMap<ArrayBuffer, Promise<unknown>>()
  private rgbaFallback: KTX2Loader | null = null

  override detectSupport(renderer: Parameters<KTX2Loader['detectSupport']>[0]): this {
    super.detectSupport(renderer)
    const internals = this as unknown as KTX2LoaderInternals
    const formats = JSON.stringify(internals.workerConfig)
    let use = this.byFormats.get(formats)
    if (!use) {
      const pool = this.byFormats.size ? new WorkerPool() : internals.workerPool
      use = { pool: pool as KTX2LoaderInternals['workerPool'], tasks: new WeakMap() }
      this.byFormats.set(formats, use)
    }
    // Until the transcoder is there no pool has it, and it goes to the one in use by then.
    const { workerCreator } = internals.workerPool
    if (workerCreator) use.pool.setWorkerCreator(workerCreator)
    internals.workerPool = use.pool
    this.alignedTaskCache = use.tasks
    setKtx2Formats(internals.workerConfig!)
    return this
  }

  override setTranscoderPath(path: string): this {
    super.setTranscoderPath(path)
    this.rgbaFallback?.setTranscoderPath(path)
    return this
  }

  override parse(
    buffer: ArrayBuffer,
    onLoad?: (texture: CompressedTexture) => void,
    onError?: (error: unknown) => void,
  ): void {
    if ((this as unknown as KTX2LoaderInternals).workerConfig === null) {
      throw new Error('THREE.KTX2Loader: Missing initialization with `.detectSupport( renderer )`.')
    }
    this._createTexture(buffer)
      .then((texture) => (onLoad ? onLoad(texture as CompressedTexture) : null))
      .catch((error) => {
        if (onError) onError(error)
      })
  }

  private trackPendingLoad(url: string): () => void {
    const pending = pendingPerfWork('ktx2-textures')
    pending.set(true)
    this.perfLoads.add(pending)
    const token = Symbol(url)
    pendingTextureLoads.add(token)
    let done = false
    return () => {
      if (done) return
      done = true
      pending.set(false)
      this.perfLoads.delete(pending)
      pendingTextureLoads.delete(token)
    }
  }

  override load(
    url: string,
    onLoad: (texture: CompressedTexture) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void,
  ): void {
    const finishPending = this.trackPendingLoad(url)
    const settle = (failed: boolean) => {
      finishPending()
      // A later successful request cannot repair a GLTF already resolved with
      // a missing texture. Keep failures conservative for this shared cache.
      if (failed) failedTextureUrls.add(url)
    }
    try {
      super.load(
        url,
        (texture) => {
          settle(false)
          onLoad?.(texture)
        },
        onProgress,
        (error) => {
          settle(true)
          onError?.(error)
        },
      )
    } catch (error) {
      settle(true)
      throw error
    }
  }

  /**
   * Promise loader for finish materials (`materials.ts`), which manage their own
   * origin fallback retries and terminal failure state in `materialTextureLoadState()`.
   * Tracks `pending` work without polluting GLTF failure accounting on transient CDN misses.
   */
  async loadManagedAsync(url: string): Promise<CompressedTexture> {
    const decoded = await this.loadLevels(url)
    // Not the uncompressed form of a misaligned file, nor a cube or an array.
    if (decoded.constructor === CompressedTexture) shareKtx2Image(decoded, decoded, reloader(url))
    return decoded
  }

  /** The decoded file, with levels that stay in memory. */
  loadLevels(url: string): Promise<CompressedTexture> {
    return new Promise<CompressedTexture>((resolve, reject) => {
      const finishPending = this.trackPendingLoad(url)
      try {
        super.load(
          url,
          (texture) => {
            finishPending()
            resolve(texture)
          },
          undefined,
          (error) => {
            finishPending()
            reject(error)
          },
        )
      } catch (error) {
        finishPending()
        reject(error)
      }
    })
  }

  /** The same in RGBA8, which needs no feature of the device. */
  async loadUncompressed(url: string): Promise<CompressedTexture> {
    const finishPending = this.trackPendingLoad(url)
    try {
      const files = new FileLoader(this.manager)
      files.setPath(this.path)
      files.setCrossOrigin(this.crossOrigin)
      files.setWithCredentials(this.withCredentials)
      files.setRequestHeader(this.requestHeader)
      files.setResponseType('arraybuffer')
      const file = (await files.loadAsync(url)) as ArrayBuffer
      // The worker takes its buffer away, and the one in three's cache is read again.
      const own = Cache.enabled ? file.slice(0) : file
      return (await this.fallbackLoader()._createTexture(own)) as CompressedTexture
    } finally {
      finishPending()
    }
  }

  private fallbackLoader(): KTX2LoaderInternals {
    if (!this.rgbaFallback) {
      this.rgbaFallback = new RestartingKtx2Loader(this.manager)
      this.rgbaFallback.setTranscoderPath((this as unknown as KTX2LoaderInternals).transcoderPath)
      // All formats unsupported → getTranscoderFormat falls through to RGBA32.
      ;(this.rgbaFallback as unknown as KTX2LoaderInternals).workerConfig = {
        astcSupported: false,
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: false,
        dxtSupported: false,
        bptcSupported: false,
        pvrtcSupported: false,
      }
    }
    return this.rgbaFallback as unknown as KTX2LoaderInternals
  }

  /** Both `load()` and GLTFLoader's KHR_texture_basisu path funnel through
   *  this internal — overriding it covers every entry point. */
  _createTexture(buffer: ArrayBuffer, config?: Record<string, unknown>): Promise<unknown> {
    const cached = this.alignedTaskCache.get(buffer)
    if (cached) return cached
    const tasks = this.alignedTaskCache
    const task = this.runCreateAlignedTexture(buffer, config)
    tasks.set(buffer, task)
    const forget = () => tasks.delete(buffer)
    // Three's cache hands out this buffer for good, and the first upload frees the levels of `task`.
    task.then(() => Cache.enabled && forget(), forget)
    return task
  }

  private async runCreateAlignedTexture(
    buffer: ArrayBuffer,
    config?: Record<string, unknown>,
  ): Promise<unknown> {
    const pending = pendingPerfWork('ktx2-textures')
    pending.set(true)
    this.perfLoads.add(pending)
    try {
      return await this.createAlignedTexture(buffer, config)
    } finally {
      pending.set(false)
      this.perfLoads.delete(pending)
    }
  }

  private async createAlignedTexture(
    buffer: ArrayBuffer,
    config?: Record<string, unknown>,
  ): Promise<unknown> {
    const misaligned = readMisalignedBasisSize(buffer)
    // The worker takes its buffer away, and the one in three's cache is read again.
    const file = Cache.enabled ? buffer.slice(0) : buffer
    if (misaligned) {
      console.warn(
        `[viewer] KTX2 texture is ${misaligned.width}x${misaligned.height} (not multiple-of-4); ` +
          'transcoding uncompressed so WebGPU can create it.',
      )
      const transcoded = (await this.fallbackLoader()._createTexture(
        file,
        config,
      )) as CompressedTexture
      // The RGBA32 result still arrives as a CompressedTexture; three's WebGPU
      // texture upload treats every CompressedTexture as block-compressed and
      // crashes looking up a block descriptor for rgba8. Repackage the decoded
      // pixels as a plain DataTexture instead.
      const mip = (
        transcoded.mipmaps as Array<{ data: Uint8Array; width: number; height: number }>
      )?.[0]
      if (!mip) return transcoded
      // Three.js KTX2Loader's single-level worker reports block-padded mip dimensions
      // (e.g. 512x512) while allocating unpadded RGBA32 bytes (`origWidth * origHeight * 4`).
      const expectedOrigElements = misaligned.width * misaligned.height * 4
      const expectedMipElements = mip.width * mip.height * 4
      const useMipDims =
        mip.data.length !== expectedOrigElements && mip.data.length === expectedMipElements
      const width = useMipDims ? mip.width : misaligned.width
      const height = useMipDims ? mip.height : misaligned.height
      const texture = new DataTexture(
        mip.data,
        width,
        height,
        (transcoded.format as PixelFormat | undefined) ?? RGBAFormat,
        transcoded.type ?? UnsignedByteType,
      )
      texture.colorSpace = transcoded.colorSpace
      texture.premultiplyAlpha = transcoded.premultiplyAlpha
      texture.generateMipmaps = true
      texture.minFilter = LinearMipmapLinearFilter
      texture.magFilter = LinearFilter
      texture.needsUpdate = true
      transcoded.dispose()
      return texture
    }
    return (KTX2Loader.prototype as unknown as KTX2LoaderInternals)._createTexture.call(
      this,
      file,
      config,
    )
  }

  clearPendingWork(): void {
    for (const pending of this.perfLoads) pending.set(false)
    this.perfLoads.clear()
  }

  dispose(): this {
    this.clearPendingWork()
    this.rgbaFallback?.dispose()
    this.rgbaFallback = null
    for (const { pool } of this.byFormats.values()) pool.dispose()
    super.dispose()
    return this
  }
}

/**
 * Single shared KTX2 loader for the whole viewer — used both by the GLB loader
 * (`use-gltf-ktx2`) and by catalog finish textures (`materials.ts`). KTX2 must
 * be transcoded at load via the Basis WASM, and `detectSupport(renderer)` has to
 * run once before any `.ktx2` is loaded so the loader picks a GPU format the
 * device supports. `ensureKtx2Support` is idempotent per renderer and is called
 * from the viewer root the moment the renderer is ready (even when no GLB is in
 * the scene, so catalog `.ktx2` finishes still load).
 */
export const ktx2Loader = new AlignmentSafeKTX2Loader()

/** The renderer that files are transcoded for: the last one that asked. */
let configuredRenderer: WeakRef<object> | undefined
let warnedRenderers = new WeakSet<object>()

let resolveKtx2Ready: () => void
let ktx2ReadyPromise: Promise<void>

function initKtx2ReadyPromise(): void {
  ktx2ReadyPromise = new Promise<void>((resolve) => {
    resolveKtx2Ready = resolve
  })
}

initKtx2ReadyPromise()

/** Resets module-level KTX2 readiness and renderer caches for unit tests. */
export function resetKtx2SupportForTests(): void {
  configuredRenderer = undefined
  warnedRenderers = new WeakSet<object>()
  failedTextureUrls.clear()
  initKtx2ReadyPromise()
}

/**
 * Resolves once `detectSupport` has succeeded for any renderer. `.ktx2` loads
 * issued before that point would throw inside KTX2Loader ("Missing
 * initialization with `.detectSupport( renderer )`"), so texture loaders await
 * this instead of failing — covers materials created while the renderer is
 * still initializing (e.g. a standalone capture canvas).
 */
export function whenKtx2Ready(): Promise<void> {
  return ktx2ReadyPromise
}

/** Returns true once support has been detected for this renderer (KTX2 safe to load). */
export function ensureKtx2Support(renderer: unknown): boolean {
  ktx2Loader.setTranscoderPath(getViewerConfig().decoders.basisPath)
  const key = renderer as object | null
  if (!key) return false
  if (key === configuredRenderer?.deref()) return true
  try {
    ;(ktx2Loader as unknown as { detectSupport: (r: unknown) => void }).detectSupport(renderer)
    configuredRenderer = new WeakRef(key)
    resolveKtx2Ready()
    return true
  } catch (error) {
    // Some WebGPU flows can transiently call this before backend init; don't
    // crash the scene — a later call (or the next render) retries.
    if (!warnedRenderers.has(key)) {
      console.warn('[viewer] Skipping KTX2 support detection for now.', error)
      warnedRenderers.add(key)
    }
    return false
  }
}

/**
 * The texture with its levels in memory, or a copy that has them, in a format that `renderer` reads.
 * For a caller with a renderer of its own that cannot wait for a later frame: the decompressor of an
 * export. Without a renderer it is the device that files are transcoded for.
 */
export async function withKtx2Levels(texture: Texture, renderer?: unknown): Promise<Texture> {
  if (!renderer) return readKtx2Levels(texture)
  return readKtx2Levels(texture, () => {
    // Asked of a loader of its own: the shared one goes on for the renderer of the viewer.
    const reader = new KTX2Loader().detectSupport(renderer as WebGLRenderer)
    return (reader as unknown as KTX2LoaderInternals).workerConfig as DeviceFormats
  })
}

export function configureKtx2Support<T>(
  loader: { setKTX2Loader: (ktx2: T) => unknown },
  renderer: unknown,
): boolean {
  if (!ensureKtx2Support(renderer)) return false
  loader.setKTX2Loader(ktx2Loader as unknown as T)
  return true
}

export function isKtx2Url(url: string): boolean {
  const pathOnly = url.split(/[?#]/, 1)[0] ?? ''
  return /\.ktx2$/i.test(pathOnly)
}

const KTX2_SIGNATURE = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]

/** Whether a file is a KTX2 container, whatever its address and its declared type say. */
export function isKtx2File(file: ArrayBuffer): boolean {
  const head = new Uint8Array(file, 0, Math.min(KTX2_SIGNATURE.length, file.byteLength))
  return KTX2_SIGNATURE.every((byte, index) => head[index] === byte)
}

/**
 * The mean of the texels in linear light, which the encoder may leave in the file's metadata as
 * `pascalMean`. Compressed blocks cannot be read back here, and room bounce light needs it.
 */
function readMean(file: ArrayBuffer): number[] | undefined {
  const header = new DataView(file)
  const metadata = new Uint8Array(file, header.getUint32(56, true), header.getUint32(60, true))
  const text = new TextDecoder('latin1').decode(metadata)
  const mean = /pascalMean\0([01]\.\d+) ([01]\.\d+) ([01]\.\d+)\0/.exec(text)
  return mean?.slice(1).map(Number)
}

/** Apart from where the file is decoded: a closure made there keeps the file, and so its levels. */
const reloader = (url: string) => (uncompressed?: boolean) =>
  uncompressed ? ktx2Loader.loadUncompressed(url) : ktx2Loader.loadLevels(url)

/** An artifact is addressed by its content hash, and one stored by this tab by a `blob:` URL. */
const ARTIFACT_ADDRESS = /^blob:|\/artifacts\/[0-9a-f]{64}(?:[?#]|$)/

/**
 * `TextureLoader` for addresses that do not say their format. An artifact is fetched once and its
 * first bytes decide: a KTX2 file is transcoded, anything else becomes the same image element as
 * before. Every other address goes to `TextureLoader`. A texture cloned from the returned one
 * before the file has landed needs `adoptKtx2Image` when it does.
 */
export class ArtifactTextureLoader extends TextureLoader {
  override load(
    url: string,
    onLoad?: (texture: Texture<HTMLImageElement>) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void,
  ): Texture<HTMLImageElement> {
    if (!ARTIFACT_ADDRESS.test(url)) return super.load(url, onLoad, onProgress, onError)
    const texture = new Texture<HTMLImageElement>()
    const files = new FileLoader(this.manager)
    files.setResponseType('arraybuffer')
    files.load(
      url,
      (response) => {
        const file = response as ArrayBuffer
        const landing = isKtx2File(file)
          ? this.landKtx2(texture, file, url)
          : this.landImage(texture, file)
        landing.then(() => {
          texture.needsUpdate = true
          onLoad?.(texture)
        }, onError)
      },
      onProgress,
      onError,
    )
    return texture
  }

  private async landImage(texture: Texture, file: ArrayBuffer): Promise<void> {
    const address = URL.createObjectURL(new Blob([file]))
    try {
      texture.image = await new ImageLoader(this.manager).loadAsync(address)
    } finally {
      URL.revokeObjectURL(address)
    }
  }

  private async landKtx2(texture: Texture, file: ArrayBuffer, url: string): Promise<void> {
    // Read first: the transcoder takes the buffer away.
    const meanLinear = readMean(file)
    await whenKtx2Ready()
    const decoded = await new Promise<CompressedTexture>((resolve, reject) => {
      ktx2Loader.parse(file, resolve, reject)
    })
    if (decoded.constructor !== CompressedTexture) {
      throw new Error(`${url} is not a 2D KTX2 texture with sides that are multiples of 4`)
    }
    shareKtx2Image(texture, decoded, reloader(url), meanLinear)
  }
}
