import { afterEach, expect, test } from 'bun:test'
import {
  __resetAllowedOriginsCacheForTests,
  type AnyNode,
  AnyNode as AnyNodeSchema,
  createI18n,
  type FloorplanGeometry,
  type GeometryContext,
  ItemNode,
  itemThumbnailUrl,
  type ProceduralItemNode,
  validateBuildJson,
} from '@pascal-app/core'
import {
  ProceduralItemNode as ProceduralItemNodeSchema,
  shelfRecipe,
} from '@pascal-app/core/procedural-items'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
import { FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { imageConfigDefault } from 'next/dist/shared/lib/image-config'
import { ImageConfigContext } from 'next/dist/shared/lib/image-config-context.shared-runtime'
import PDFDocument from 'pdfkit'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { NodeIconImage } from '../../../packages/editor/src/components/ui/node-icon-image'
import { getNodeDisplay } from '../../../packages/editor/src/components/ui/panels/node-display'
import {
  FloorplanPdfDocument,
  loadFloorplanPdfFonts,
} from '../../../packages/editor/src/lib/floorplan/floorplan-pdfkit-document'
import { renderFloorplanGeometryToPdfKit } from '../../../packages/editor/src/lib/floorplan/floorplan-pdfkit-renderer'
import { itemRenderDefinition } from '../../../packages/nodes/src/item/definition.render'
import { proceduralItemRenderDefinition } from '../../../packages/nodes/src/procedural-item/definition.render'
import nextConfig from '../next.config'
import { apiGraphSchema } from './graph-schema'

/**
 * Asset URLs outside the scheme allowlist must not be requested when a scene
 * is saved, imported, or opened. These tests fail while a built-in item
 * thumbnail, item floor-plan URL, or procedural-item floor-plan URL can still
 * cause that request.
 */

const PUBLIC_PLAN = 'http://203.0.113.10/floor-plan.png'
const LAN_PLAN = 'http://192.168.0.1/floor-plan.png'
const LINK_LOCAL_PLAN = 'http://169.254.169.254/latest/meta-data/'
const PUBLIC_THUMB = 'http://203.0.113.11/thumb.png'
const ALLOWED_PLAN = 'https://cdn.example.com/floor-plan.png'
const ALLOWED_THUMB = 'https://cdn.example.com/thumb.png'
const MODEL = 'https://cdn.example.com/chair.glb'

const PLAN_CONTEXT: GeometryContext = {
  resolve: () => undefined,
  children: [],
  siblings: [],
  parent: null,
}

const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (char) => char.charCodeAt(0),
)

afterEach(() => {
  __resetAllowedOriginsCacheForTests()
})

test('an allowlisted floor-plan image is still requested', async () => {
  const nodes = scenesThatWouldLoad(itemGraph(ALLOWED_PLAN, ALLOWED_THUMB))
  expect(nodes.length).toBeGreaterThan(0)
  for (const node of nodes) {
    const exposure = await expose(node)
    expect(references(exposure, ALLOWED_PLAN)).toBe(true)
  }
})

test('a non-local http item floor-plan image is not requested', async () => {
  for (const plan of [PUBLIC_PLAN, LAN_PLAN, LINK_LOCAL_PLAN]) {
    const nodes = scenesThatWouldLoad(itemGraph(plan, ALLOWED_THUMB))
    // Every load path still accepts the scene; only the URL is refused.
    expect(nodes).toHaveLength(LOAD_PATHS)
    for (const node of nodes) {
      expect(references(await expose(node), plan)).toBe(false)
    }
  }
})

test('a non-local http item thumbnail is not sent to the image optimizer', async () => {
  for (const thumb of [PUBLIC_THUMB, LAN_PLAN, LINK_LOCAL_PLAN]) {
    const nodes = scenesThatWouldLoad(itemGraph(ALLOWED_PLAN, thumb))
    expect(nodes).toHaveLength(LOAD_PATHS)
    for (const node of nodes) {
      expect(references(await expose(node), thumb)).toBe(false)
    }
  }
})

test('the item inspector does not show a thumbnail outside the allowlist', () => {
  for (const thumb of [PUBLIC_THUMB, LAN_PLAN, LINK_LOCAL_PLAN]) {
    const raw = itemGraph(ALLOWED_PLAN, thumb).nodes.item_attacker as unknown as ItemNode
    expect(itemThumbnailUrl(raw)).toBe('/icons/item.webp')
  }
  const allowed = itemGraph(ALLOWED_PLAN, ALLOWED_THUMB).nodes.item_attacker as unknown as ItemNode
  expect(itemThumbnailUrl(allowed)).toBe(ALLOWED_THUMB)
})

test('a legacy scene with a bad thumbnail and floor-plan URL loads and saves with them cleared', () => {
  const graph = itemGraph(PUBLIC_PLAN, PUBLIC_THUMB)

  const saved = apiGraphSchema.safeParse(graph)
  expect(saved.success).toBe(true)
  const stored = saved.data?.nodes.item_attacker as ItemNode
  expect(stored.asset.thumbnail).toBe('')
  expect('floorPlanUrl' in stored.asset).toBe(false)
  expect(stored.asset.src).toBe(MODEL)

  // What the route stored saves again unchanged.
  const resaved = apiGraphSchema.safeParse(saved.data)
  expect(resaved.success).toBe(true)
  expect(resaved.data?.nodes).toEqual(saved.data?.nodes)

  expect(validateBuildJson(graph).ok).toBe(true)

  const { scene } = normalizeScene(graph as Parameters<typeof normalizeScene>[0])
  const loaded = scene.nodes.item_attacker as unknown as ItemNode
  expect(loaded.asset.thumbnail).toBe('')
  expect(loaded.asset.floorPlanUrl).toBeUndefined()
})

test('a procedural item floor-plan URL outside the allowlist is not requested', async () => {
  for (const plan of [PUBLIC_PLAN, LAN_PLAN, LINK_LOCAL_PLAN]) {
    const nodes = scenesThatWouldLoad(proceduralGraph(plan))
    expect(nodes).toHaveLength(LOAD_PATHS)
    for (const node of nodes) {
      const exposure = await expose(node)
      expect(references(exposure, plan)).toBe(false)
    }
  }
})

test('the same non-local http URL is refused on a model source', () => {
  const graph = itemGraph(ALLOWED_PLAN, ALLOWED_THUMB)
  const item = graph.nodes.item_attacker as { asset: { src: string } }
  item.asset.src = PUBLIC_PLAN
  expect(apiGraphSchema.safeParse(graph).success).toBe(false)
  expect(validateBuildJson(graph).ok).toBe(false)
  expect(() => AnyNodeSchema.parse(graph.nodes.item_attacker)).toThrow()
})

function itemGraph(floorPlanUrl: string, thumbnail: string) {
  // Parsed first with allowlisted URLs, then overwritten. The strings under
  // test are the attacker's payload, not values the schema minted.
  const item = ItemNode.parse({
    id: 'item_attacker',
    asset: {
      id: 'chair',
      category: 'furniture',
      name: 'Chair',
      thumbnail: ALLOWED_THUMB,
      floorPlanUrl: ALLOWED_PLAN,
      src: MODEL,
      dimensions: [1, 1, 1],
    },
  })
  return {
    nodes: { [item.id]: { ...item, asset: { ...item.asset, thumbnail, floorPlanUrl } } },
    rootNodeIds: [item.id],
  }
}

function proceduralGraph(floorPlanUrl: string) {
  const item = ProceduralItemNodeSchema.parse({
    id: 'procedural-item_attacker',
    recipe: shelfRecipe,
  })
  return {
    nodes: { [item.id]: { ...item, metadata: { ...item.metadata, floorPlanUrl } } },
    rootNodeIds: [item.id],
  }
}

const LOAD_PATHS = 3

/**
 * Every node a supplied scene can become on a path the product actually
 * loads: the scene API's stored graph, Load Build's imported graph, and the
 * node MCP save persists.
 */
function scenesThatWouldLoad(graph: {
  nodes: Record<string, unknown>
  rootNodeIds: string[]
}): AnyNode[] {
  const loaded: AnyNode[] = []
  const saved = apiGraphSchema.safeParse(graph)
  if (saved.success) {
    for (const node of Object.values(saved.data.nodes)) loaded.push(node as AnyNode)
  }
  const imported = validateBuildJson(graph)
  if (imported.ok && imported.parsed) {
    for (const node of Object.values(imported.parsed.nodes)) loaded.push(node as AnyNode)
  }
  for (const node of Object.values(graph.nodes)) {
    const parsed = AnyNodeSchema.safeParse(node)
    if (parsed.success) loaded.push(parsed.data)
  }
  return loaded
}

async function expose(node: AnyNode): Promise<string> {
  const geometry = floorplanOf(node)
  const fetched = await fetchedUrls(async () => {
    if (geometry) await renderPdf(geometry)
  })
  const hrefs = geometry ? await svgImageHrefs(geometry) : []
  const icon = node.type === 'item' ? selectionIconMarkup(node) : ''
  return [...fetched, ...hrefs, icon].join('\n')
}

function floorplanOf(node: AnyNode): FloorplanGeometry | null {
  if (node.type === 'item') return itemRenderDefinition.floorplan(node as ItemNode, PLAN_CONTEXT)
  if (node.type === 'procedural-item') {
    return proceduralItemRenderDefinition.floorplan(node as ProceduralItemNode, PLAN_CONTEXT)
  }
  return null
}

function references(haystack: string, url: string): boolean {
  return haystack.includes(url) || haystack.includes(encodeURIComponent(url))
}

async function fetchedUrls(run: () => Promise<void>): Promise<string[]> {
  const seen: string[] = []
  const previous = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('http:') || url.startsWith('https:')) {
      seen.push(url)
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return previous(input, init)
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = previous
  }
  return seen
}

async function renderPdf(geometry: FloorplanGeometry): Promise<void> {
  const raw = new PDFDocument({ autoFirstPage: false, compress: false })
  raw.on('data', () => {})
  const doc = new FloorplanPdfDocument(raw, [200, 200], await loadFloorplanPdfFonts())
  doc.addPage()
  await renderFloorplanGeometryToPdfKit(doc, geometry, {
    annotationLayer: false,
    placement: { x: 20, y: 20, width: 100, height: 100 },
    rotationDeg: 0,
    viewport: { x: -5, y: -5, width: 10, height: 10 },
  })
  raw.end()
}

async function svgImageHrefs(geometry: FloorplanGeometry): Promise<string[]> {
  const dom = new Window({ url: 'http://127.0.0.1/' })
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  let root: Root | null = null
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(<FloorplanGeometryRenderer geometry={geometry} />)
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    return [...container.querySelectorAll('image')].map(
      (image) => image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? '',
    )
  } finally {
    if (root) await act(async () => (root as Root).unmount())
    Object.assign(globalThis, previous)
    await dom.happyDOM.close()
  }
}

function selectionIconMarkup(node: AnyNode): string {
  const icon = getNodeDisplay(node, createI18n({ locale: 'en' })).icon
  const config = {
    ...imageConfigDefault,
    ...nextConfig.images,
  }
  return renderToStaticMarkup(
    <ImageConfigContext.Provider value={config}>
      <NodeIconImage alt="" height={16} src={icon} width={16} />
    </ImageConfigContext.Provider>,
  )
}
