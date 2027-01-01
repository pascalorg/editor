import type { classifyGpuPass } from './gpu-pass-timing'

/** Upload attribution is installed only by the opt-in GPU work probe. */
export type GpuUploadSource = { source: string; bytes: number; calls: number }
export type GpuUploadBreakdown = {
  sources: GpuUploadSource[]
  otherBytes: number
  otherCalls: number
}
export type GpuUploadSnapshot = Map<string, { bytes: number; calls: number }>

const MAX_SOURCES = 4096
const OVERFLOW = 'other sources (attribution limit)'
const totals: GpuUploadSnapshot = new Map()
const windows = new Set<GpuUploadSnapshot>()
let currentSource: string | null = null

export function recordGpuUpload(bytes: number, fallback: string): void {
  if (bytes <= 0) return
  const source = currentSource ?? fallback
  addUpload(totals, source, bytes)
  for (const window of windows) addUpload(window, source, bytes)
}

function addUpload(entries: GpuUploadSnapshot, source: string, bytes: number): void {
  if (!entries.has(source) && entries.size >= MAX_SOURCES) source = OVERFLOW
  const previous = entries.get(source)
  if (previous) {
    previous.bytes += bytes
    previous.calls++
  } else entries.set(source, { bytes, calls: 1 })
}

export function snapshotGpuUploads(): GpuUploadSnapshot {
  return new Map([...totals].map(([source, value]) => [source, { ...value }]))
}

/** Diff before ranking: a small gesture source must not disappear behind load-time uploads. */
export function readGpuUploads(before?: GpuUploadSnapshot): GpuUploadBreakdown {
  return summarizeUploads(totals, before)
}

function summarizeUploads(
  totals: GpuUploadSnapshot,
  before?: GpuUploadSnapshot,
): GpuUploadBreakdown {
  const entries = [...totals]
    .map(([source, value]) => ({
      source,
      bytes: Math.max(0, value.bytes - (before?.get(source)?.bytes ?? 0)),
      calls: Math.max(0, value.calls - (before?.get(source)?.calls ?? 0)),
    }))
    .filter((entry) => entry.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes || a.source.localeCompare(b.source))
  const rest = entries.slice(10)
  return {
    sources: entries.slice(0, 10),
    otherBytes: rest.reduce((sum, entry) => sum + entry.bytes, 0),
    otherCalls: rest.reduce((sum, entry) => sum + entry.calls, 0),
  }
}

/** A fresh gesture budget prevents a long session's source limit from hiding new uploads. */
export function beginGpuUploadWindow() {
  const entries: GpuUploadSnapshot = new Map()
  windows.add(entries)
  return {
    finish(): GpuUploadBreakdown {
      windows.delete(entries)
      return summarizeUploads(entries)
    },
    cancel(): void {
      windows.delete(entries)
    },
  }
}

export function resetGpuUploads(): void {
  totals.clear()
  windows.clear()
}

// Narrow structural types keep this probe usable with backend fakes and without WebGPU globals.
type Resource = {
  name?: string
  label?: string
  type?: string
  isInstancedBufferAttribute?: boolean
  isInstancedInterleavedBuffer?: boolean
  isStorageBufferAttribute?: boolean
  isStorageInstancedBufferAttribute?: boolean
  isIndirectStorageBufferAttribute?: boolean
  isNodeUniformBuffer?: boolean
  data?: Resource
  array?: ArrayLike<number>
  buffer?: ArrayLike<number>
}
type Geometry = { attributes?: Record<string, Resource>; index?: Resource | null }
type Owner = Resource & {
  parent?: Owner | null
  userData?: { nodeId?: string }
  geometry?: Geometry
  instanceMatrix?: Resource
  instanceColor?: Resource
  _matricesTexture?: Resource
  _previousMatricesTexture?: Resource | null
  _colorsTexture?: Resource | null
  _indirectTexture?: Resource
}
type Method = (...args: any[]) => any
type UploadBackend = {
  createAttribute?: Method
  createIndexAttribute?: Method
  createStorageAttribute?: Method
  createIndirectStorageAttribute?: Method
  updateAttribute?: Method
  updateBinding?: Method
  updateTexture?: Method
}
export type UploadRenderer = {
  backend?: UploadBackend | null
  renderObject?: Method
  render?: Method
  compute?: Method
  initTexture?: Method
  copyTextureToTexture?: Method
  copyFramebufferToTexture?: Method
  getRenderTarget?: () => { texture?: { name?: string } } | null
}
export type GpuUploadRegistry = {
  readonly revision: number
  readonly nodes: ReadonlyMap<string, object>
}
const registries = new WeakMap<UploadRenderer, GpuUploadRegistry>()
const installed = new WeakSet<object>()
const installedRenderers = new WeakSet<object>()

function shortName(value: string | undefined, fallback: string): string {
  return value ? value.replace(/[\r\n\t]/g, ' ').slice(0, 160) : fallback
}

export function gpuResourceLabel(resource: unknown, fallback: string): string {
  return shortName((resource as Resource | null)?.label, fallback)
}

/** Scope synchronous backend uploads to their three.js resource and current draw owner. */
export function installGpuUploadSources(
  renderer: UploadRenderer,
  classifyPass: typeof classifyGpuPass,
  registry?: GpuUploadRegistry,
): void {
  const backend = renderer.backend
  if (!backend) return
  // The standalone engine installs counters before the host can provide its scene registry.
  if (registry) registries.set(renderer, registry)
  if (installed.has(backend)) return
  installed.add(backend)
  let owner: Owner | undefined
  let ownerName = ''
  let camera: Parameters<typeof classifyGpuPass>[0]
  let registryRevision = -1
  let previousRegistry: GpuUploadRegistry | undefined
  let ownerIds = new WeakMap<object, string>()

  const identifyOwner = (object: Owner | undefined): string => {
    if (!object) return ''
    const registry = registries.get(renderer)
    if (registry && (previousRegistry !== registry || registryRevision !== registry.revision)) {
      ownerIds = new WeakMap([...registry.nodes].map(([id, object]) => [object, id]))
      registryRevision = registry.revision
      previousRegistry = registry
    }
    for (let ancestor: Owner | null | undefined = object; ancestor; ancestor = ancestor.parent) {
      const id = ownerIds.get(ancestor) ?? ancestor.userData?.nodeId
      if (id) return shortName(id, 'object')
    }
    return shortName(object.name, object.type ?? 'object')
  }

  if (!installedRenderers.has(renderer)) {
    installedRenderers.add(renderer)
    // updateBefore/onBeforeRender can start independent work inside an outer draw.
    for (const key of [
      'renderObject',
      'render',
      'compute',
      'initTexture',
      'copyTextureToTexture',
      'copyFramebufferToTexture',
    ] as const) {
      const own = Object.hasOwn(renderer, key) ? renderer[key] : null
      if (typeof renderer[key] !== 'function') continue
      renderer[key] = function (...args) {
        // Material hooks patch the prototype after this: what they install has to run too.
        const original = own ?? Object.getPrototypeOf(renderer)[key]
        const previousOwner = owner
        const previousName = ownerName
        const previousCamera = camera
        const previousSource = currentSource
        owner = key === 'renderObject' ? args[0] : undefined
        ownerName = identifyOwner(owner)
        camera = key === 'renderObject' ? args[2] : key === 'render' ? args[1] : undefined
        currentSource = null
        try {
          return original.apply(this, args)
        } finally {
          owner = previousOwner
          ownerName = previousName
          camera = previousCamera
          currentSource = previousSource
        }
      }
    }
  }

  const sourceName = (method: keyof UploadBackend, resource: Resource): string => {
    let kind: string
    let name = resource?.name
    let ownerSpecific = method !== 'updateBinding'
    if (method === 'updateTexture') {
      kind = 'texture'
      for (const key of [
        '_matricesTexture',
        '_previousMatricesTexture',
        '_colorsTexture',
        '_indirectTexture',
      ] as const) {
        if (owner?.[key] === resource) name = `BatchedMesh.${key.slice(1)}`
      }
    } else if (method === 'updateBinding') {
      kind = 'uniform buffer'
      if (
        resource?.isNodeUniformBuffer &&
        owner?.instanceMatrix?.array &&
        resource.buffer === owner.instanceMatrix.array
      ) {
        name = 'instanceMatrix'
        ownerSpecific = true
      }
    } else {
      kind =
        method === 'createStorageAttribute' ||
        method === 'createIndirectStorageAttribute' ||
        resource?.isStorageBufferAttribute ||
        resource?.isStorageInstancedBufferAttribute ||
        resource?.isIndirectStorageBufferAttribute
          ? 'storage buffer'
          : resource?.isInstancedBufferAttribute || resource?.isInstancedInterleavedBuffer
            ? 'instance attribute'
            : 'geometry attribute'
      if (owner?.geometry?.index === resource || method === 'createIndexAttribute') name ||= 'index'
      const attributeNames = Object.entries(owner?.geometry?.attributes ?? {})
        .filter(([, attribute]) => attribute === resource || attribute.data === resource)
        .map(([key]) => key)
      if (attributeNames.length) name ||= attributeNames.join('+')
      if (owner?.instanceMatrix === resource) name = 'instanceMatrix'
      if (owner?.instanceColor === resource) name = 'instanceColor'
    }
    // Uniform names identify the per-object/per-render groups. Aggregate across draw owners
    // so thousands of tiny object uploads remain visible in a ten-source breakdown.
    const prefix = ownerName && ownerSpecific ? `${ownerName} / ` : ''
    const pass = classifyPass(camera, owner || camera ? renderer.getRenderTarget?.() : null)
    return `${pass} / ${kind} / ${prefix}${shortName(name, 'unnamed')}`
  }
  for (const key of [
    'createAttribute',
    'createIndexAttribute',
    'createStorageAttribute',
    'createIndirectStorageAttribute',
    'updateAttribute',
    'updateBinding',
    'updateTexture',
  ] as const) {
    const original = backend[key]
    if (typeof original !== 'function') continue
    backend[key] = function (...args) {
      const previous = currentSource
      currentSource = sourceName(key, args[0])
      try {
        return original.apply(this, args)
      } finally {
        currentSource = previous
      }
    }
  }
}
