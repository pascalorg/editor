import {
  type AnyNode,
  type AnyNodeId,
  area,
  BEAM_MATERIAL_LIBRARY_REFS,
  type BuildingNode,
  computePlateSurfacePartition,
  cutterContextNodes,
  FenceNode,
  FLAT_GROUND_Y,
  FOUNDATION_SLOT_DEFAULT,
  floorPlateRoom,
  type GeometryContext,
  getLevelElevations,
  getRenderableSlabPolygon,
  intersection,
  isDeckSlab,
  isDrapedSurface,
  isFloorPlate,
  isNativeSlab,
  type LevelNode,
  levelBaseElevationAt,
  liftedManualSlab,
  type MaterialSchema,
  OUTDOOR_ROOM_DEFAULTS,
  type PlateSurfacePartition,
  type PlateTopCell,
  parseFloorStepRole,
  plateDoorwayCuts,
  plateFinishKey,
  plateLevelContext,
  queryNodes,
  resolveFloorStepFinish,
  resolveMaterial,
  type SiteNode,
  SLAB_SIDE_SLOT_DEFAULT,
  SLAB_TOP_SLOT_DEFAULT,
  type SlabNode,
  type SlabSlotId,
  slabPolygonContextFromGeometry,
  slabTerrainFrameOf,
  surfaceHeightAt,
  terrainFieldOf,
  wallThroughCuts,
  withHostedCutterHoles,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  buildTerrainPerimeterFillGeometry,
  generateSlabGeometry,
} from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4 } from 'three'
import { generateFenceSlotGeometries } from '../fence/geometry-parts'
import { capturedNodes } from '../shared/site-context'
import { creaseCrossings } from '../site/terrain-drape'
import { buildDeckMeshParts } from './deck-parts'
import { laterSlabCover, slabFinishVariant } from './finish-depth'
import { clipPlateTerrainFill, splitPlateFaces, splitSlabFacesByFacing } from './surface-split'
import { drapeSlabGeometry } from './terrain-draped'

function drapedSlabFrame(node: SlabNode, ctx: GeometryContext | undefined) {
  if (!isDrapedSurface(node) || !ctx) return null
  const captured = capturedNodes(ctx)
  if (captured) return slabTerrainFrameOf(node, captured)
  if (ctx.sceneNodes) return slabTerrainFrameOf(node, ctx.sceneNodes, terrainFieldOf)
  const nodes: Record<string, AnyNode> = {}
  let ancestor = ctx.parent
  while (ancestor && !nodes[ancestor.id]) {
    nodes[ancestor.id] = ancestor
    if ('children' in ancestor)
      for (const id of ancestor.children) {
        const child = ctx.resolve<AnyNode>(id as AnyNodeId)
        if (!child) continue
        if (
          child.type === 'terrain-tile' ||
          child.type === 'terrain-break' ||
          child.type === 'ramp'
        ) {
          nodes[child.id] = child
          continue
        }
        if (child.type !== 'level') continue
        nodes[child.id] = child
        for (const childId of child.children) {
          const member = ctx.resolve<AnyNode>(childId as AnyNodeId)
          if (member) nodes[member.id] = member
        }
      }
    ancestor = ancestor.parentId
      ? (ctx.resolve<AnyNode>(ancestor.parentId as AnyNodeId) ?? null)
      : null
  }
  return slabTerrainFrameOf(node, nodes, terrainFieldOf)
}

export interface SlabGeometryDeps {
  throughCuts?: Array<Array<[number, number]>>
  context?: GeometryContext
  nodes?: Readonly<Record<string, AnyNode>>
}

/**
 * The plank flooring decks were given before they had boards: laid on each board
 * it reads as flooring, so boards still carrying it draw the deck default's plain grain.
 */
const LEGACY_DECK_FINISH = 'library:wood-floorplank1'

/** Constructs a pure `GeometryContext` from a plain `nodes` record for headless builds. */
export function resolveSlabGeometryContext(
  node: SlabNode,
  nodes: Readonly<Record<string, AnyNode>>,
): GeometryContext {
  const parent = node.parentId ? (nodes[node.parentId as AnyNodeId] ?? null) : null
  const children = queryNodes(nodes, { parentId: node.id })
  const siblings = node.parentId
    ? queryNodes(nodes, { type: 'slab', parentId: node.parentId })
        .filter(isNativeSlab)
        .filter((other) => other.id !== node.id)
    : []
  return {
    resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
    parent,
    children,
    siblings,
    sceneNodes: nodes as Record<AnyNodeId, AnyNode>,
  }
}

function opaqueFrontMaterial(material: MaterialSchema): MaterialSchema {
  return {
    ...material,
    properties: {
      ...resolveMaterial(material),
      transparent: false,
      opacity: 1,
      side: 'front',
    },
  }
}

function slabSlotDescriptor(
  node: SlabNode,
  slotId: SlabSlotId,
  descriptorId: string,
): MaterialSlotDescriptor {
  if (slotId === 'foundation') {
    const finish = node.foundation?.material ?? FOUNDATION_SLOT_DEFAULT
    return typeof finish === 'string'
      ? {
          slotId: descriptorId,
          surfaceRole: 'floor',
          materialRef: finish,
          defaultRef: FOUNDATION_SLOT_DEFAULT,
          default: { color: '#e5e5e5', roughness: 0.8, metalness: 0 },
        }
      : {
          slotId: descriptorId,
          surfaceRole: 'floor',
          material: finish,
          defaultRef: FOUNDATION_SLOT_DEFAULT,
          default: { color: '#e5e5e5', roughness: 0.8, metalness: 0 },
        }
  }

  const slotRef =
    slotId === 'side'
      ? (node.slots?.side ?? node.slots?.edge ?? node.slots?.riser ?? node.slots?.underside)
      : (node.slots?.[slotId] ?? (slotId === 'surface' ? undefined : node.slots?.side))

  const slotDefault = slotId === 'surface' ? SLAB_TOP_SLOT_DEFAULT : SLAB_SIDE_SLOT_DEFAULT
  const isSurface = slotId === 'surface'

  return {
    slotId: descriptorId,
    surfaceRole: 'floor',
    materialRef: slotRef,
    presetRef: isSurface ? node.materialPreset : undefined,
    variant: isSurface && node.materialPreset ? 'opaque-preset' : undefined,
    material: isSurface && node.material ? opaqueFrontMaterial(node.material) : undefined,
    defaultRef: slotDefault,
    default: { color: '#e5e5e5', roughness: 0.8, metalness: 0 },
  }
}

function plateCellDescriptor(
  node: SlabNode,
  cell: PlateTopCell,
  descriptorId: string,
): MaterialSlotDescriptor {
  const finish = cell.finish
  const fallback = slabSlotDescriptor(node, 'surface', descriptorId)
  if (typeof finish === 'string') {
    return {
      ...fallback,
      slotId: descriptorId,
      materialRef: finish,
      fallbackRef: fallback.materialRef,
    }
  }
  if (finish) {
    return {
      ...fallback,
      slotId: descriptorId,
      materialRef: undefined,
      fallbackRef: undefined,
      presetRef: undefined,
      variant: undefined,
      material: finish as MaterialSchema,
    }
  }
  return fallback
}

function isOutdoorGroundSlab(node: SlabNode, ctx: GeometryContext | undefined): boolean {
  const roomType = floorPlateRoom(node, (id) => ctx?.resolve<AnyNode>(id))?.roomType
  return (
    isFloorPlate(node) && node.support !== 'open' && (roomType === 'porch' || roomType === 'patio')
  )
}

function terrainFillContext(ctx: GeometryContext | undefined, foundation: boolean) {
  if (!ctx) return null
  const level = ctx.parent
  if (level?.type !== 'level' || !level.parentId) return null
  const building = ctx.resolve<BuildingNode>(level.parentId as AnyNodeId)
  if (building?.type !== 'building' || !building.parentId) return null
  const site = ctx.resolve<SiteNode>(building.parentId as AnyNodeId)
  if (site?.type !== 'site') return null

  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level as LevelNode,
  }
  for (const siteChildId of site.children ?? []) {
    const siteChild = ctx.resolve<AnyNode>(siteChildId as AnyNodeId)
    if (siteChild) nodes[siteChild.id] = siteChild
  }
  for (const childId of building.children) {
    const child = ctx.resolve<AnyNode>(childId as AnyNodeId)
    if (child) nodes[child.id] = child
  }
  const elevation = getLevelElevations(nodes).get(level.id)
  if (!elevation) return null
  const baseWorldY = (building.position?.[1] ?? 0) + elevation.baseY
  if (Math.abs(baseWorldY) >= 1e-4 && !(foundation && level.level === 0)) return null

  return { baseWorldY, building, field: terrainFieldOf(site, nodes) }
}

function buildSlabTerrainFillGeometry(
  node: SlabNode,
  polygon: Array<[number, number]>,
  ctx: GeometryContext | undefined,
  partition: PlateSurfacePartition | null,
  outdoor = false,
): BufferGeometry | null {
  const terrain = terrainFillContext(ctx, node.plateRole === 'base' || outdoor)
  if (!terrain || polygon.length < 3) return null

  let area2 = 0
  for (let index = 0; index < polygon.length; index += 1) {
    const [ax, az] = polygon[index]!
    const [bx, bz] = polygon[(index + 1) % polygon.length]!
    area2 += ax * bz - bx * az
  }
  const contour = area2 < 0 ? [...polygon].reverse() : polygon
  const angle = terrain.building.rotation?.[1] ?? 0
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const [offsetX, , offsetZ] = terrain.building.position ?? [0, 0, 0]
  const toSite = (x: number, z: number): [number, number] => [
    cos * x + sin * z + offsetX,
    -sin * x + cos * z + offsetZ,
  ]

  const points: Array<[number, number]> = []
  for (let index = 0; index < contour.length; index += 1) {
    const [ax, az] = contour[index]!
    const [bx, bz] = contour[(index + 1) % contour.length]!
    const [siteAx, siteAz] = toSite(ax, az)
    const [siteBx, siteBz] = toSite(bx, bz)
    points.push([ax, az])
    if (terrain.field) {
      for (const t of creaseCrossings(terrain.field, siteAx, siteAz, siteBx, siteBz)) {
        points.push([ax + (bx - ax) * t, az + (bz - az) * t])
      }
    }
  }

  const top = node.elevation - node.thickness
  const localPoints = points.map(([x, z]) => ({ x, z }))
  const bottomY = points.map(([x, z]) => {
    const [siteX, siteZ] = toSite(x, z)
    const ground = terrain.field ? surfaceHeightAt(terrain.field, siteX, siteZ) : FLAT_GROUND_Y
    return Math.min(top, ground - terrain.baseWorldY)
  })
  const geometry = buildTerrainPerimeterFillGeometry(localPoints, bottomY, top, 1e-4)
  if (!geometry || !partition?.sides.some((side) => side.dropTo !== undefined || side.underpinning))
    return geometry
  const clipped = clipPlateTerrainFill(geometry, partition)
  geometry.dispose()
  return clipped
}

function platePartitionOf(
  node: SlabNode,
  ctx: GeometryContext | undefined,
  platform: boolean,
): PlateSurfacePartition | null {
  if (!isFloorPlate(node) || !ctx) return null
  const context = plateLevelContext(ctx.parent, ctx.resolve)
  return computePlateSurfacePartition(node, { ...context, platform })
}

function slabCover(node: SlabNode, ctx: GeometryContext | undefined) {
  if (!ctx) return []
  const { slabs, nodes = {} } = plateLevelContext(ctx.parent, ctx.resolve)
  return laterSlabCover(node, slabs, (slab) =>
    slab.id === node.id ? node.elevation : liftedManualSlab(nodes, slab).elevation,
  )
}

function bufferGeometryToPlainPart(
  geometry: BufferGeometry,
  options: {
    partId: string
    materialSlot: string
    surfaceRole: string
    ifcRole: string
    positionY?: number
    partUserData?: Record<string, JsonValue>
  },
): PlainMeshPart | null {
  const posAttr = geometry.getAttribute('position')
  if (!posAttr || posAttr.count === 0) return null
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
  const normAttr = geometry.getAttribute('normal')
  const uvAttr = geometry.getAttribute('uv')
  const uv2Attr = geometry.getAttribute('uv2')
  const idxAttr = geometry.getIndex()

  const positions = new Float32Array(posAttr.count * 3)
  const normals = new Float32Array(posAttr.count * 3)
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < posAttr.count; i += 1) {
    const px = posAttr.getX(i) === 0 ? 0 : posAttr.getX(i)
    const py = posAttr.getY(i) === 0 ? 0 : posAttr.getY(i)
    const pz = posAttr.getZ(i) === 0 ? 0 : posAttr.getZ(i)
    positions[i * 3] = px
    positions[i * 3 + 1] = py
    positions[i * 3 + 2] = pz
    if (px < minX) minX = px
    if (py < minY) minY = py
    if (pz < minZ) minZ = pz
    if (px > maxX) maxX = px
    if (py > maxY) maxY = py
    if (pz > maxZ) maxZ = pz

    const nx = normAttr ? (normAttr.getX(i) === 0 ? 0 : normAttr.getX(i)) : 0
    const ny = normAttr ? (normAttr.getY(i) === 0 ? 0 : normAttr.getY(i)) : 1
    const nz = normAttr ? (normAttr.getZ(i) === 0 ? 0 : normAttr.getZ(i)) : 0
    normals[i * 3] = nx
    normals[i * 3 + 1] = ny
    normals[i * 3 + 2] = nz
  }

  let uvs: Float32Array | undefined
  if (uvAttr) {
    uvs = new Float32Array(posAttr.count * 2)
    for (let i = 0; i < posAttr.count; i += 1) {
      uvs[i * 2] = uvAttr.getX(i) === 0 ? 0 : uvAttr.getX(i)
      uvs[i * 2 + 1] = uvAttr.getY(i) === 0 ? 0 : uvAttr.getY(i)
    }
  }
  let uvs2: Float32Array | undefined
  if (uv2Attr) {
    uvs2 = new Float32Array(posAttr.count * 2)
    for (let i = 0; i < posAttr.count; i += 1) {
      uvs2[i * 2] = uv2Attr.getX(i) === 0 ? 0 : uv2Attr.getX(i)
      uvs2[i * 2 + 1] = uv2Attr.getY(i) === 0 ? 0 : uv2Attr.getY(i)
    }
  }

  const indexCount = idxAttr ? idxAttr.count : posAttr.count
  const indices = posAttr.count > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount)
  if (idxAttr) {
    for (let i = 0; i < indexCount; i += 1) indices[i] = idxAttr.getX(i)
  } else {
    for (let i = 0; i < indexCount; i += 1) indices[i] = i
  }

  const localMatrix =
    options.positionY && Math.abs(options.positionY) > 1e-9
      ? new Float64Array(new Matrix4().makeTranslation(0, options.positionY, 0).elements)
      : undefined

  const part: PlainMeshPart = {
    partId: options.partId,
    name: options.partId,
    materialSlot: options.materialSlot,
    surfaceRole: options.surfaceRole,
    ifcRole: options.ifcRole,
    positions,
    normals,
    uvs,
    uvs2,
    indices,
    localMatrix,
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    side: 'front',
    castShadow: true,
    receiveShadow: true,
    occluder: true,
    metadata: { ...options.partUserData, __fromGeometry: true },
  }
  part.bufferHash = geometryBufferHash(part)
  return part
}

/**
 * Pure plain-buffer builder for slabs (solid slabs, recessed pools, floor plates
 * with room/step/edge partitions, decks, terrain perimeter fill, foundations,
 * and slab railings).
 */
export function buildPlainSlabGeometry(input: PlainGeometryInput<SlabNode>): PlainGeometryResult {
  const deps = (input.deps ?? {}) as SlabGeometryDeps
  const ctx =
    deps.context ?? (deps.nodes ? resolveSlabGeometryContext(input.node, deps.nodes) : undefined)
  let node = input.node
  if (ctx) node = withHostedCutterHoles(node, cutterContextNodes(node, ctx))
  if (ctx && !node.plateRole && !node.autoFromWalls)
    node = liftedManualSlab(plateLevelContext(ctx.parent, ctx.resolve).nodes ?? {}, node)

  const sceneNodes = deps.nodes ?? ctx?.sceneNodes
  const throughCuts =
    deps.throughCuts ?? (sceneNodes ? wallThroughCuts(input.node, sceneNodes) : [])

  const polygonContext = slabPolygonContextFromGeometry(ctx)
  const polygon = getRenderableSlabPolygon(node, polygonContext)

  const baseNodes: Record<string, AnyNode> = {}
  if (ctx?.parent && !ctx.levelBaseAt && isFloorPlate(node)) {
    let ancestor: AnyNode | undefined = ctx.parent
    while (ancestor && !baseNodes[ancestor.id]) {
      baseNodes[ancestor.id] = ancestor
      if ('children' in ancestor)
        for (const id of ancestor.children) {
          const child = ctx.resolve<AnyNode>(id as AnyNodeId)
          if (child?.type === 'level') baseNodes[id] = child
        }
      ancestor = ancestor.parentId
        ? ctx.resolve<AnyNode>(ancestor.parentId as AnyNodeId)
        : undefined
    }
  }
  const levelBaseAt =
    ctx?.levelBaseAt ??
    ((x: number, z: number) =>
      node.parentId ? levelBaseElevationAt(baseNodes, node.parentId, x, z) : 0)
  const terrainFrame = drapedSlabFrame(node, ctx)
  const platform =
    !terrainFrame &&
    isFloorPlate(node) &&
    node.support !== 'open' &&
    !node.plateRole &&
    !node.recessed &&
    node.elevation - node.thickness > 1e-4 &&
    [polygon, ...(node.holes ?? [])].some((ring) =>
      ring.some(([x, z], i) => {
        const [endX, endZ] = ring[(i + 1) % ring.length]!
        const count = Math.max(1, Math.ceil(Math.hypot(endX - x, endZ - z) / 0.25))
        for (let j = 0; j < count; j++)
          if (
            node.elevation - node.thickness >
            levelBaseAt(x + ((endX - x) * j) / count, z + ((endZ - z) * j) / count) + 1e-4
          )
            return true
        return false
      }),
    )

  const parts: PlainMeshPart[] = []
  const slotMap = new Map<string, MaterialSlotDescriptor>()
  let nextPartIndex = 0

  const pushPart = (
    geometry: BufferGeometry,
    descriptor: MaterialSlotDescriptor,
    options: {
      surfaceRole?: string
      ifcRole?: string
      positionY?: number
      partUserData?: Record<string, JsonValue>
      partIdPrefix?: string
    } = {},
  ) => {
    try {
      const partId = `${options.partIdPrefix ?? descriptor.slotId}:${nextPartIndex++}`
      const part = bufferGeometryToPlainPart(geometry, {
        partId,
        materialSlot: descriptor.slotId,
        surfaceRole: options.surfaceRole ?? descriptor.surfaceRole ?? 'floor',
        ifcRole: options.ifcRole ?? 'slab',
        positionY: options.positionY,
        partUserData: options.partUserData,
      })
      if (!part) return
      if (!slotMap.has(descriptor.slotId)) slotMap.set(descriptor.slotId, descriptor)
      parts.push(part)
    } finally {
      geometry.dispose()
    }
  }

  // Deck slabs render as boards on framing + concrete piers.
  if (isDeckSlab(node, (id) => ctx?.resolve<AnyNode>(id))) {
    const partition = platePartitionOf(node, ctx, node.plateRole === 'platform')
    const deckParts = buildDeckMeshParts(node, ctx, { polygon, partition, throughCuts })
    if (deckParts) {
      for (const board of deckParts.boards) {
        const currentFinish = board.cell
          ? board.cell.finish
          : (node.slots?.surface ?? node.materialPreset)
        const descriptor =
          currentFinish === LEGACY_DECK_FINISH
            ? plateCellDescriptor(
                node,
                {
                  role: board.role,
                  finish: OUTDOOR_ROOM_DEFAULTS.deck.finish,
                  materialKey: plateFinishKey(OUTDOOR_ROOM_DEFAULTS.deck.finish),
                  polygons: board.cell?.polygons ?? [],
                },
                board.role,
              )
            : board.cell
              ? plateCellDescriptor(node, board.cell, board.role)
              : slabSlotDescriptor(node, 'surface', board.role)
        const boardUserData: Record<string, JsonValue> = {
          slotId: board.role,
          paintRole: board.role,
        }
        pushPart(board.geometry, descriptor, {
          surfaceRole: 'floor',
          ifcRole: 'slab',
          partUserData: boardUserData,
        })
      }
      pushPart(
        deckParts.frame,
        {
          slotId: 'deck-frame',
          surfaceRole: 'wall',
          defaultRef: BEAM_MATERIAL_LIBRARY_REFS['pressure-treated'],
        },
        {
          surfaceRole: 'wall',
          ifcRole: 'framing',
          partUserData: { slotId: null },
        },
      )
      pushPart(
        deckParts.piers,
        {
          slotId: 'deck-piers',
          surfaceRole: 'floor',
          defaultRef: 'library:concrete-raw',
        },
        {
          surfaceRole: 'floor',
          ifcRole: 'foundation',
          partUserData: { slotId: null },
        },
      )
    }
  } else {
    const doorways = ctx ? plateDoorwayCuts(node, plateLevelContext(ctx.parent, ctx.resolve)) : []
    const merged = generateSlabGeometry(
      doorways.length
        ? { ...node, holes: [...(node.holes ?? []), ...doorways.map((part) => part.outer)] }
        : node,
      polygonContext,
      platform ? levelBaseAt : undefined,
      throughCuts,
    )
    const elevation = node.elevation ?? 0.05
    const partition = platePartitionOf(node, ctx, platform || node.plateRole === 'platform')

    const pushSlabRolePart = (
      geometry: BufferGeometry,
      role: string,
      descriptor: MaterialSlotDescriptor,
    ) => {
      if (terrainFrame) {
        const source = geometry
        geometry = drapeSlabGeometry(source, terrainFrame)
        source.dispose()
      }
      const step = parseFloorStepRole(role)
      const edgeOwner = /^edge:(.+)$/.exec(role)?.[1]
      const slotId = step ? 'riser' : edgeOwner ? 'edge' : role
      const partUserData: Record<string, JsonValue> = {
        slotId,
        paintRole: role,
      }
      if (step || edgeOwner) partUserData.ownerZoneId = step?.zoneId ?? edgeOwner ?? ''
      pushPart(geometry, descriptor, {
        surfaceRole: 'floor',
        ifcRole: role === 'foundation' ? 'foundation' : 'slab',
        positionY: node.recessed ? elevation : undefined,
        partUserData,
        partIdPrefix: role,
      })
    }

    try {
      if (partition) {
        const cellByRole = new Map(partition.cells.map((cell) => [cell.role, cell]))
        const levelZones = ctx ? plateLevelContext(ctx.parent, ctx.resolve).zones : []
        for (const { role, geometry } of splitPlateFaces(merged, partition, node)) {
          const step = parseFloorStepRole(role)
          const zoneId = step?.zoneId ?? /^edge:(.+)$/.exec(role)?.[1]
          const zone = zoneId ? ctx?.resolve<AnyNode>(zoneId as AnyNodeId) : undefined
          const base = ctx
            ? plateLevelContext(ctx.parent, ctx.resolve)
                .slabs.filter((slab) => slab.plateRole === 'base')
                .sort(
                  (a, b) =>
                    area(
                      intersection(
                        { outer: b.polygon, holes: b.holes },
                        { outer: node.polygon, holes: node.holes },
                      ),
                    ) -
                      area(
                        intersection(
                          { outer: a.polygon, holes: a.holes },
                          { outer: node.polygon, holes: node.holes },
                        ),
                      ) || a.id.localeCompare(b.id),
                )[0]
            : undefined
          const finish =
            zone?.type === 'zone'
              ? step
                ? resolveFloorStepFinish(zone, step.key, step.step, levelZones)
                : (zone.floorEdgeFinish ?? base?.slots?.edge)
              : undefined
          const cell =
            cellByRole.get(role) ??
            (zone?.type === 'zone' && (step || finish !== undefined)
              ? {
                  role,
                  finish: finish ?? SLAB_TOP_SLOT_DEFAULT,
                  materialKey: plateFinishKey(finish ?? SLAB_TOP_SLOT_DEFAULT),
                  polygons: [],
                }
              : undefined)
          const descriptor = cell
            ? plateCellDescriptor(node, cell, role)
            : slabSlotDescriptor(node, role as SlabSlotId, role)
          pushSlabRolePart(geometry, role, descriptor)
        }
      } else {
        const { top, side } = splitSlabFacesByFacing(merged, slabCover(node, ctx))
        const descriptor = slabSlotDescriptor(node, 'surface', 'surface')
        const variant = slabFinishVariant(input.node, polygonContext.siblingSlabs)
        pushSlabRolePart(top, 'surface', variant ? { ...descriptor, variant } : descriptor)
        pushSlabRolePart(side, 'side', slabSlotDescriptor(node, 'side', 'side'))
      }
    } finally {
      merged.dispose()
    }

    const foundation = node.plateRole === 'base' && node.foundation?.type === 'solid'
    const outdoor = isOutdoorGroundSlab(node, ctx)
    if (
      (foundation || outdoor || (!node.plateRole && node.fillToTerrain)) &&
      !node.recessed &&
      !platform &&
      !terrainFrame &&
      parts.length > 0
    ) {
      const terrainFill = buildSlabTerrainFillGeometry(
        node,
        getRenderableSlabPolygon(node, polygonContext),
        ctx,
        partition,
        outdoor,
      )
      if (terrainFill) {
        const slotId: SlabSlotId =
          foundation || outdoor ? 'foundation' : partition ? 'edge' : 'side'
        pushSlabRolePart(terrainFill, slotId, slabSlotDescriptor(node, slotId, slotId))
      }
    }

    for (const [index, segment] of (node.railing ?? []).entries()) {
      const geometries = generateFenceSlotGeometries(
        FenceNode.parse({
          id: `fence_${index}`,
          ...segment,
          height: 1.1,
          style: 'rail',
          baseStyle: 'floating',
          baseHeight: 0,
          postCap: 'none',
        }),
      )
      for (const geometry of Object.values(geometries)) {
        if (!geometry.getAttribute('position')) {
          geometry.dispose()
          continue
        }
        geometry.translate(0, elevation, 0)
        pushSlabRolePart(geometry, 'edge', slabSlotDescriptor(node, 'edge', 'edge'))
      }
    }
  }

  return {
    parts,
    materialSlots: [...slotMap.values()],
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'slab',
      builderVersion: 1,
      detail: input.detail,
      geometry: {
        parts: parts.map((part) => ({
          partId: part.partId,
          buffers: part.bufferHash!,
          matrix: part.localMatrix ? Array.from(part.localMatrix) : null,
        })),
      },
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
