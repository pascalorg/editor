import { isScriptedNode } from '../lib/geometry-script-node'
import { parseMaterialRef } from '../material-library'
import type { AnyNode, SceneMaterial } from '../schema'
import { storeyPlacements, underLinkedLevel, visible } from './scene-light-cost'
import { queryNodes } from './scene-queries'
import type { SceneNodes } from './types'
import { registerSceneReport } from './verify-scene'

/** What a host that can read a texture's file knows about it. */
export type TextureMeta = {
  width: number
  height: number
  encodedBytes?: number
  mimeType?: string
}

/** A compile's measure of the textures inside its GLB (`stats.embeddedTextures`). */
export type EmbeddedTextureStats = {
  count: number
  uncompressedCount: number
  totalEncodedBytes: number
  estimatedGpuBytes: number
  maxWidth: number
  maxHeight: number
}

export type TextureContributor = {
  kind: 'texture' | 'glb'
  /** The texture's URL (shortened past 160 characters), or the GLB's artifact hash. */
  id: string
  /** A scene material that uses the texture, or an item built from the GLB. */
  name: string
  /** Nodes whose finish uses the texture, or places the GLB is drawn, linked storeys included. */
  uses: number
  /** Null where nothing measured the texture. */
  estimatedGpuBytes: number | null
}

export type SceneTextureBudget = {
  /** `textured`: referenced ones with a map. Null where the host lends no scene materials. */
  sceneMaterials: { total: number; referenced: number; unused: number; textured: number } | null
  /** Distinct `library:` materials the nodes point at; their maps are not counted below. */
  libraryMaterialRefs: number
  /** Distinct texture URLs of the referenced scene materials; null without scene materials. */
  uniqueTextureUrls: number | null
  ktx2Count: number | null
  /** PNG, JPEG, WebP and the like. A URL whose format does not show is in neither count. */
  uncompressedCount: number | null
  /** Uses of a URL by a further scene material, past the first that has it. */
  duplicateUrlRefs: number | null
  /** Textures inside scripted GLBs, each artifact once however often it is placed. */
  embeddedGlbTextures: EmbeddedTextureStats & {
    artifacts: number
    /** Scripted artifacts that state no textures: they pack none, or predate the measure. */
    unstatedArtifacts: number
  }
  estimatedGpuBytes: {
    /** Known bytes only. */
    measured: number
    unmeasuredUrls: number
    /** Distinct catalog models drawn: nothing measures the textures inside them. */
    unmeasuredGlbs: number
  }
  topContributors: TextureContributor[]
}

export type TextureBudgetOptions = {
  materials?: Readonly<Record<string, SceneMaterial>>
  textureMetaByUrl?: Readonly<Record<string, TextureMeta | undefined>>
}

const TOP_CONTRIBUTORS = 5
const URL_SHOWN = 160
/** The estimate a compile makes of its embedded textures, so both add up: RGBA8 with its mipmaps. */
const RGBA8_WITH_MIPMAPS = (4 * 4) / 3
const KTX2_BYTES_PER_PIXEL = 1

type TextureFormat = 'ktx2' | 'uncompressed' | undefined

function textureFormat(url: string, meta?: TextureMeta): TextureFormat {
  const named =
    meta?.mimeType ??
    /^data:([^;,]+)/i.exec(url)?.[1] ??
    /\.([a-z0-9]+)$/i.exec(url.split(/[?#]/, 1)[0]!)?.[1]
  const format = named?.toLowerCase().replace(/^image\//, '')
  if (format === 'ktx2') return 'ktx2'
  return format && /^(png|jpe?g|webp|avif|gif|bmp)$/.test(format) ? 'uncompressed' : undefined
}

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

function textureGpuBytes(url: string, meta?: TextureMeta): number | null {
  if (!meta || !positive(meta.width) || !positive(meta.height)) return null
  const perPixel = textureFormat(url, meta) === 'ktx2' ? KTX2_BYTES_PER_PIXEL : RGBA8_WITH_MIPMAPS
  return Math.round(meta.width * meta.height * perPixel)
}

/** Null where the artifact states none. */
function embeddedStats(manifest: { stats?: object } | undefined): EmbeddedTextureStats | null {
  const raw = (manifest?.stats as { embeddedTextures?: unknown } | undefined)?.embeddedTextures
  if (!raw || typeof raw !== 'object') return null
  const fields = raw as Record<string, unknown>
  const read = (key: keyof EmbeddedTextureStats) => (positive(fields[key]) ? fields[key] : 0)
  if (typeof fields.count !== 'number' || typeof fields.estimatedGpuBytes !== 'number') return null
  return {
    count: read('count'),
    uncompressedCount: read('uncompressedCount'),
    totalEncodedBytes: read('totalEncodedBytes'),
    estimatedGpuBytes: read('estimatedGpuBytes'),
    maxWidth: read('maxWidth'),
    maxHeight: read('maxHeight'),
  }
}

/**
 * The material refs the nodes hold, with the nodes that hold each. Every field is read, hidden
 * nodes included: a finish's place varies by kind and plugin, and one missed would call a material
 * unused. A compiled manifest holds no refs and can be long.
 */
function materialRefs(nodes: SceneNodes) {
  const scene = new Map<string, Set<string>>()
  const library = new Set<string>()
  const visit = (value: unknown, nodeId: string) => {
    if (typeof value === 'string') {
      const ref = parseMaterialRef(value)
      if (ref?.kind === 'library') library.add(ref.id)
      else if (ref) scene.set(ref.id, (scene.get(ref.id) ?? new Set()).add(nodeId))
    } else if (Array.isArray(value)) {
      // A terrain's heights are hundreds of thousands of numbers.
      for (const child of value) if (typeof child !== 'number') visit(child, nodeId)
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) if (key !== 'manifest') visit(child, nodeId)
    }
  }
  // biome-ignore lint/plugin: any kind of node can hold a material ref
  for (const node of Object.values(nodes)) if (node) visit(node, node.id)
  return { scene, library }
}

function textureUrls(material: SceneMaterial): Set<string> {
  const urls = Object.entries(material.material.texture ?? {}).flatMap(([key, url]) =>
    (key === 'url' || key.endsWith('Map')) && typeof url === 'string' ? [url.trim()] : [],
  )
  return new Set(urls.filter(Boolean))
}

const shortUrl = (url: string) =>
  url.length > URL_SHOWN ? `${url.slice(0, URL_SHOWN)}… (${url.length} characters)` : url

/** The scene materials' textures, by URL. */
function materialTextures(
  nodes: SceneNodes,
  { materials, textureMetaByUrl }: TextureBudgetOptions,
) {
  const refs = materialRefs(nodes)
  const contributors: TextureContributor[] = []
  if (!materials)
    return {
      contributors,
      unmeasuredUrls: 0,
      facts: {
        sceneMaterials: null,
        libraryMaterialRefs: refs.library.size,
        uniqueTextureUrls: null,
        ktx2Count: null,
        uncompressedCount: null,
        duplicateUrlRefs: null,
      },
    }
  const byUrl = new Map<string, { name: string; materials: number; nodeIds: Set<string> }>()
  const total = Object.keys(materials).length
  let referenced = 0
  let textured = 0
  for (const [id, material] of Object.entries(materials)) {
    const users = refs.scene.get(id)
    if (!users) continue
    referenced++
    const urls = textureUrls(material)
    if (urls.size) textured++
    for (const url of urls) {
      const entry = byUrl.get(url) ?? { name: material.name, materials: 0, nodeIds: new Set() }
      entry.materials++
      for (const user of users) entry.nodeIds.add(user)
      byUrl.set(url, entry)
    }
  }
  let duplicateUrlRefs = 0
  const formats = { ktx2: 0, uncompressed: 0 }
  for (const [url, entry] of byUrl) {
    const meta = textureMetaByUrl?.[url]
    const format = textureFormat(url, meta)
    if (format) formats[format]++
    duplicateUrlRefs += entry.materials - 1
    contributors.push({
      kind: 'texture',
      id: shortUrl(url),
      name: entry.name,
      uses: entry.nodeIds.size,
      estimatedGpuBytes: textureGpuBytes(url, meta),
    })
  }
  return {
    contributors,
    unmeasuredUrls: contributors.filter((entry) => entry.estimatedGpuBytes === null).length,
    facts: {
      sceneMaterials: { total, referenced, unused: total - referenced, textured },
      libraryMaterialRefs: refs.library.size,
      uniqueTextureUrls: byUrl.size,
      ktx2Count: formats.ktx2,
      uncompressedCount: formats.uncompressed,
      duplicateUrlRefs,
    },
  }
}

/** The textures inside the GLBs drawn. Copies of an artifact share its textures on the GPU. */
function glbTextures(nodes: SceneNodes) {
  const placements = storeyPlacements(nodes)
  const measured = new Map<string, TextureContributor & { stats: EmbeddedTextureStats }>()
  const unstated = new Set<string>()
  const catalog = new Set<string>()
  const models = queryNodes<AnyNode>(nodes, { type: ['item', 'window', 'door', 'column'] })
  for (const node of models.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!visible(nodes, node) || underLinkedLevel(nodes, node)) continue
    if (!isScriptedNode(node)) {
      if (node.type === 'item' && node.asset?.src) catalog.add(node.asset.src)
      continue
    }
    const id = node.source.artifact ?? node.id
    const stats = embeddedStats(node.source.manifest)
    if (!stats) unstated.add(id)
    if (!stats) continue
    const entry = measured.get(id) ?? {
      kind: 'glb' as const,
      id,
      name: node.name || node.id,
      uses: 0,
      estimatedGpuBytes: stats.estimatedGpuBytes,
      stats,
    }
    entry.uses += placements(node)
    measured.set(id, entry)
  }
  const textured = [...measured.values()].filter(({ stats }) => stats.count > 0)
  const sum = (key: keyof EmbeddedTextureStats) =>
    textured.reduce((total, { stats }) => total + stats[key], 0)
  const max = (key: keyof EmbeddedTextureStats) =>
    textured.reduce((most, { stats }) => Math.max(most, stats[key]), 0)
  return {
    contributors: textured.map(({ stats: _stats, ...entry }): TextureContributor => entry),
    unmeasuredGlbs: catalog.size,
    embedded: {
      artifacts: textured.length,
      unstatedArtifacts: unstated.size,
      count: sum('count'),
      uncompressedCount: sum('uncompressedCount'),
      totalEncodedBytes: sum('totalEncodedBytes'),
      estimatedGpuBytes: sum('estimatedGpuBytes'),
      maxWidth: max('maxWidth'),
      maxHeight: max('maxHeight'),
    },
  }
}

/**
 * What the scene's materials and textures hold, as facts: it raises no finding. Bytes are counted
 * only where something measured them (the host's `textureMetaByUrl`, a compile's stats); the rest
 * is stated as unmeasured, never guessed.
 */
export function sceneTextureBudget(
  nodes: SceneNodes,
  options: TextureBudgetOptions = {},
): SceneTextureBudget {
  const textures = materialTextures(nodes, options)
  const glbs = glbTextures(nodes)
  const contributors = [...textures.contributors, ...glbs.contributors]
  return {
    ...textures.facts,
    embeddedGlbTextures: glbs.embedded,
    estimatedGpuBytes: {
      measured: contributors.reduce((sum, entry) => sum + (entry.estimatedGpuBytes ?? 0), 0),
      unmeasuredUrls: textures.unmeasuredUrls,
      unmeasuredGlbs: glbs.unmeasuredGlbs,
    },
    topContributors: contributors
      .sort(
        (a, b) =>
          (b.estimatedGpuBytes ?? -1) - (a.estimatedGpuBytes ?? -1) ||
          b.uses - a.uses ||
          a.id.localeCompare(b.id),
      )
      .slice(0, TOP_CONTRIBUTORS),
  }
}

registerSceneReport({
  name: 'texture budget',
  run: (nodes, { materials }) => ({ textureBudget: sceneTextureBudget(nodes, { materials }) }),
})
