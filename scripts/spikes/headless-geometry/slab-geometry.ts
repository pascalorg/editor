// Spike S5: the slab definition's `geometry` (`buildSlabGeometry`), copied out of a module that
// cannot load headless.
//
// `packages/nodes/src/slab/geometry.ts` imports the `@pascal-app/viewer` root (lines 41-53) for
// `generateSlabGeometry`, `buildTerrainPerimeterFillGeometry` and the material factories, and the
// viewer root loads React Three Fiber and three's WebGPU/TSL builds. The geometry half is copied
// below verbatim, each block marked with its source lines; the material half is replaced by stubs
// with the same signatures, and the deck builder (whose module imports the viewer root too) by a
// stub that refuses. `generateSlabGeometry` itself (`viewer/src/systems/slab/slab-system.tsx`) is
// React-free and is called as it is.
import {
  type AnyNode,
  type AnyNodeId,
  area,
  type BuildingNode,
  computePlateSurfacePartition,
  cutterContextNodes,
  FenceNode,
  FLAT_GROUND_Y,
  floorPlateRoom,
  type GeometryContext,
  getLevelElevations,
  getRenderableSlabPolygon,
  intersection,
  isDeckSlab,
  isFloorPlate,
  type LevelNode,
  levelBaseElevationAt,
  liftedManualSlab,
  OUTDOOR_ROOM_DEFAULTS,
  type PlateSurfacePartition,
  type PlateTopCell,
  parseFloorStepRole,
  plateDoorwayCuts,
  plateFinishKey,
  plateLevelContext,
  resolveFloorStepFinish,
  type SiteNode,
  SLAB_TOP_SLOT_DEFAULT,
  type SlabNode,
  type SlabSlotId,
  slabPolygonContextFromGeometry,
  surfaceHeightAt,
  terrainFieldOf,
  withHostedCutterHoles,
} from '@pascal-app/core'
import { type BufferGeometry, Group, type Material, Mesh, MeshBasicMaterial } from 'three'
import { generateFenceSlotGeometries } from '../../../packages/nodes/src/fence/geometry-parts'
import { creaseCrossings } from '../../../packages/nodes/src/site/terrain-drape'
import {
  clipPlateTerrainFill,
  splitPlateFaces,
  splitSlabFacesByFacing,
} from '../../../packages/nodes/src/slab/surface-split'
import type { ColorPreset, RenderShading } from '../../../packages/viewer/src/lib/materials'
import { buildTerrainPerimeterFillGeometry } from '../../../packages/viewer/src/lib/terrain-perimeter-fill'
import { generateSlabGeometry } from '../../../packages/viewer/src/systems/slab/slab-system'
import { HeadlessUnsupported } from './unsupported'

// spike: the material half of the module (lines 60-176 and 279-311: a material cache registered
// with the viewer's cleanup, slot and legacy material resolution, plate cell finishes) is not
// copied. Every mesh gets one placeholder material; materials decide no triangle.
const PLACEHOLDER_MATERIAL = new MeshBasicMaterial()

function getSlabSlotMaterial(
  _node: SlabNode,
  _slotId: SlabSlotId,
  _shading: RenderShading,
  _textures: boolean,
  _colorPreset: ColorPreset,
  _sceneTheme: string | undefined,
  _sceneMaterials: GeometryContext['materials'],
): Material {
  return PLACEHOLDER_MATERIAL
}

function getPlateCellMaterial(
  _node: SlabNode,
  _cell: PlateTopCell,
  _shading: RenderShading,
  _textures: boolean,
  _colorPreset: ColorPreset,
  _sceneTheme: string | undefined,
  _sceneMaterials: GeometryContext['materials'],
): Material {
  return PLACEHOLDER_MATERIAL
}

// spike: `./deck-geometry` imports the `@pascal-app/viewer` root; a deck is refused, not drawn.
function buildDeckGeometry(
  node: SlabNode,
  _ctx: GeometryContext | undefined,
  _options: {
    polygon: Array<[number, number]>
    partition: PlateSurfacePartition | null
    boardMaterial: (cell: PlateTopCell | null) => Material
    look: unknown
  },
): Group {
  throw new HeadlessUnsupported(
    `deck slab ${node.id}: packages/nodes/src/slab/deck-geometry.ts imports the @pascal-app/viewer root (React Three Fiber, three/webgpu)`,
  )
}

// --- copied: packages/nodes/src/slab/geometry.ts:178-277 (verbatim) ---
/**
 * The plank flooring decks were given before they had boards (the old deck room default, and the
 * porch generator's decks): laid on each board it reads as flooring, so boards still carrying it
 * draw the deck default's plain grain.
 */
const LEGACY_DECK_FINISH = 'library:wood-floorplank1'

/** A porch or patio's concrete edge runs down to the site's ground. */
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
  const field = terrainFieldOf(site)

  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level as LevelNode,
  }
  for (const childId of building.children) {
    const child = ctx.resolve<AnyNode>(childId as AnyNodeId)
    if (child) nodes[child.id] = child
  }
  const elevation = getLevelElevations(nodes).get(level.id)
  if (!elevation) return null
  const baseWorldY = (building.position?.[1] ?? 0) + elevation.baseY
  if (Math.abs(baseWorldY) >= 1e-4 && !(foundation && level.level === 0)) return null

  return {
    baseWorldY,
    building,
    field,
  }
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
    // Down to the ground as the site draws it: a flat site's fill lies a hand under the datum.
    const ground = terrain.field ? surfaceHeightAt(terrain.field, siteX, siteZ) : FLAT_GROUND_Y
    return Math.min(top, ground - terrain.baseWorldY)
  })
  const geometry = buildTerrainPerimeterFillGeometry(localPoints, bottomY, top, 1e-4)
  if (!geometry || !partition?.sides.some((side) => side.dropTo !== undefined)) return geometry
  const clipped = clipPlateTerrainFill(geometry, partition)
  geometry.dispose()
  return clipped
}
// --- end copy ---

// --- copied: packages/nodes/src/slab/geometry.ts:313-616 (verbatim) ---
/**
 * A floor plate's partition, or `null` when this slab is not a plate (or the
 * level neighbourhood is unavailable, as in a bare geometry test). Memoised in
 * core on the topology + finish signature; never recomputed per frame.
 */
function platePartitionOf(
  node: SlabNode,
  ctx: GeometryContext | undefined,
  platform: boolean,
): PlateSurfacePartition | null {
  if (!isFloorPlate(node) || !ctx) return null
  const context = plateLevelContext(ctx.parent, ctx.resolve)
  return computePlateSurfacePartition(node, { ...context, platform })
}

export function buildSlabGeometry(
  node: SlabNode,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
): Group {
  if (ctx) node = withHostedCutterHoles(node, cutterContextNodes(node, ctx))
  if (ctx && !node.plateRole && !node.autoFromWalls)
    node = liftedManualSlab(plateLevelContext(ctx.parent, ctx.resolve).nodes ?? {}, node)
  const group = new Group()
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
  const platform =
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
  // A deck is its boards on its frame (`buildDeckGeometry`), never a solid slab.
  if (isDeckSlab(node, (id) => ctx?.resolve<AnyNode>(id)))
    return buildDeckGeometry(node, ctx, {
      polygon,
      partition: platePartitionOf(node, ctx, node.plateRole === 'platform'),
      boardMaterial: (cell) =>
        (cell ? cell.finish : (node.slots?.surface ?? node.materialPreset)) === LEGACY_DECK_FINISH
          ? getPlateCellMaterial(
              node,
              {
                role: cell?.role ?? 'surface',
                finish: OUTDOOR_ROOM_DEFAULTS.deck.finish,
                materialKey: plateFinishKey(OUTDOOR_ROOM_DEFAULTS.deck.finish),
                polygons: cell?.polygons ?? [],
              },
              shading,
              textures,
              colorPreset,
              sceneTheme,
              ctx?.materials,
            )
          : cell
            ? getPlateCellMaterial(
                node,
                cell,
                shading,
                textures,
                colorPreset,
                sceneTheme,
                ctx?.materials,
              )
            : getSlabSlotMaterial(
                node,
                'surface',
                shading,
                textures,
                colorPreset,
                sceneTheme,
                ctx?.materials,
              ),
      look: { shading, textures, colorPreset, sceneTheme },
    })
  // The doorway of an opening reaching below this floor is cut out of it (the partition does the
  // same to its top): the slab builder subtracts holes crossing the outline.
  const doorways = ctx ? plateDoorwayCuts(node, plateLevelContext(ctx.parent, ctx.resolve)) : []
  const merged = generateSlabGeometry(
    doorways.length
      ? { ...node, holes: [...(node.holes ?? []), ...doorways.map((part) => part.outer)] }
      : node,
    polygonContext,
    platform ? levelBaseAt : undefined,
  )
  const elevation = node.elevation ?? 0.05
  const partition = platePartitionOf(node, ctx, platform || node.plateRole === 'platform')

  const addMesh = (geometry: BufferGeometry, slotId: string, material: Material) => {
    // A slot with no triangles (collapsed or fully holed polygon) gets no mesh,
    // so the build settles instead of emitting empty buffers.
    if (geometry.getAttribute('position').count === 0) {
      geometry.dispose()
      return
    }
    const mesh = new Mesh(geometry, material)
    mesh.castShadow = true
    mesh.receiveShadow = true
    const step = parseFloorStepRole(slotId)
    const edgeOwner = /^edge:(.+)$/.exec(slotId)?.[1]
    mesh.userData.slotId = step ? 'riser' : edgeOwner ? 'edge' : slotId
    mesh.userData.paintRole = slotId
    if (step || edgeOwner) mesh.userData.ownerZoneId = step?.zoneId ?? edgeOwner
    // Solid slabs bake [elevation − thickness, elevation] into the geometry;
    // recessed shells are authored from floor to rim and translated so the
    // floor sits at `elevation`.
    if (node.recessed) mesh.position.y = elevation
    group.add(mesh)
  }

  if (partition) {
    // A plate draws one mesh per partition cell and one per exposure role. Each
    // mesh keeps a single material, so node batching still buckets them by
    // material uuid and repeated finishes share one bucket.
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
      const material = cell
        ? getPlateCellMaterial(
            node,
            cell,
            shading,
            textures,
            colorPreset,
            sceneTheme,
            ctx?.materials,
          )
        : getSlabSlotMaterial(
            node,
            role as SlabSlotId,
            shading,
            textures,
            colorPreset,
            sceneTheme,
            ctx?.materials,
          )
      addMesh(geometry, role, material)
    }
  } else {
    const { top, side } = splitSlabFacesByFacing(merged)
    // One mesh per slot, each tagged with its slot id so the unified slot paint
    // resolves the hit (`resolveRole` reads `userData.slotId`) and previews it.
    for (const [slotId, geometry] of [
      ['surface', top],
      ['side', side],
    ] as const) {
      addMesh(
        geometry,
        slotId,
        getSlabSlotMaterial(
          node,
          slotId,
          shading,
          textures,
          colorPreset,
          sceneTheme,
          ctx?.materials,
        ),
      )
    }
  }
  merged.dispose()

  const foundation = node.plateRole === 'base' && node.foundation?.type === 'solid'
  // A porch or patio slab runs down into the ground beside the house, whatever stands under it.
  const outdoor = isOutdoorGroundSlab(node, ctx)
  if (
    (foundation || outdoor || (!node.plateRole && node.fillToTerrain)) &&
    !node.recessed &&
    !platform &&
    group.children.length > 0
  ) {
    const terrainFill = buildSlabTerrainFillGeometry(
      node,
      getRenderableSlabPolygon(node, polygonContext),
      ctx,
      partition,
      outdoor,
    )
    if (terrainFill) {
      // The skirt hangs below the plate perimeter and always faces out: the slab's concrete.
      const slotId: SlabSlotId = foundation || outdoor ? 'foundation' : partition ? 'edge' : 'side'
      addMesh(
        terrainFill,
        slotId,
        getSlabSlotMaterial(
          node,
          slotId,
          shading,
          textures,
          colorPreset,
          sceneTheme,
          ctx?.materials,
        ),
      )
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
      addMesh(
        geometry,
        'edge',
        getSlabSlotMaterial(
          node,
          'edge',
          shading,
          textures,
          colorPreset,
          sceneTheme,
          ctx?.materials,
        ),
      )
    }
  }
  return group
}
// --- end copy ---
