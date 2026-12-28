import {
  type AnyNode,
  type AnyNodeId,
  buildWallFinishLayout,
  calculateWallMiters,
  containsPoint,
  cornerPair,
  DEFAULT_LEVEL_HEIGHT,
  difference,
  getCachedLevelMiters,
  getCurtainWallConfig,
  getOpeningWallCut,
  getRailingWallConfig,
  getWallFaceAtLocalPoint,
  getWallFaceDefault,
  getWallLevelZones,
  getWallPlaneTop,
  isNativeDoor,
  isNativeSlab,
  isNativeWindow,
  isRailingWall,
  type LevelNode,
  openingsForSurface,
  type PolygonInput,
  queryNodes,
  queryWalls,
  railingWallSlotDefault,
  resolveLevelId,
  resolveWallFaceChain,
  resolveWallFinish,
  resolveWallTopLine,
  type SlabNode,
  terrainSupportLift,
  union,
  WALL_SLOT_DEFAULT,
  WALL_SURFACE_SLOT_DEFAULTS,
  type WallFace,
  type WallMiterData,
  type WallNode,
  type WallSlabSupport,
  wallAssemblyFaceFinish,
  wallRegionRole,
  wallRoomFaceRole,
  wallSupportForNodes,
  type ZoneNode,
  zoneHasWallFinish,
} from '@pascal-app/core'
import type {
  JsonValue,
  MaterialSlotDescriptor,
  PlainGeometryInput,
  PlainGeometryResult,
  PlainMeshPart,
} from '@pascal-app/core/geometry'
import { geometryBounds, geometryHash } from '@pascal-app/core/geometry'
import {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  getWallFaceBaseAt,
  getWallFinishData,
  getWallFinishRefs,
  groupedGeometryToPlain,
  type ResolvedWallCuts,
  WALL_UV_UNIT_SCALE,
  WALL_UV_Y_AXIS,
  type WallUnderpinningPalette,
} from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4, Quaternion, Vector3 } from 'three'
import { wallBand } from './band'
import { buildCurtainWallGeometry } from './curtain-wall-geometry'
import { buildCurtainWallShadowGeometry, CURTAIN_WALL_SHADOW_NAME } from './curtain-wall-shadow'
import { buildRailingWallGeometry } from './railing-wall-geometry'
import { type ScriptSurface, scriptGeometry } from './script-geometry'
import {
  readWallJoints,
  treatmentProudKeys,
  type WallJoints,
  wallJoints,
} from './treatment-level-data'
import { hasWallTreatments, trimSolids, wallTreatmentProudOffsets } from './treatments'

type OpenFloor = { id: string; voids: PolygonInput[] }

export interface WallGeometryDeps {
  scripts?: ScriptSurface[]
  levelWalls?: WallNode[]
  children?: AnyNode[]
  level?: LevelNode
  zones?: ZoneNode[]
  support?: WallSlabSupport
  planeTop?: number
  slabs?: SlabNode[]
  terrainNodes?: Record<string, AnyNode>
  floors?: OpenFloor[]
  joints?: WallJoints[]
  cuts?: ResolvedWallCuts
  opaqueGlass?: boolean
  live?: boolean
  deferShadow?: boolean
  deferTJunctions?: boolean
}

type LevelSolution = {
  walls: WallNode[]
  miters: Map<number, WallMiterData>
  finishZones: Map<string, ZoneNode[]>
  floors?: { read: AnyNode[]; floors: OpenFloor[] }
}
const solutions = new WeakMap<object, Map<string, LevelSolution>>()

export function resolveLevelSolution(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
  revision?: object,
): LevelSolution {
  const levelId = resolveLevelId(wall, nodes as Record<AnyNodeId, AnyNode>)
  const owner = nodes[levelId]
  const level = owner?.type === 'level' ? owner : undefined
  let levels = revision && solutions.get(revision)
  if (!levels && revision) {
    levels = new Map()
    solutions.set(revision, levels)
  }
  let solution = levels?.get(levelId)
  if (!solution) {
    const walls = queryWalls(nodes, levelId)
    const order = new Map<string, number>(level?.children.map((id, i) => [id, i]))
    walls.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
    if (!walls.some((entry) => entry.id === wall.id)) walls.push(wall)
    const finishZones = new Map<string, ZoneNode[]>()
    for (const zone of getWallLevelZones(wall, nodes)) {
      if (!zoneHasWallFinish(zone)) continue
      for (const id of zone.boundaryWallIds ?? []) {
        const list = finishZones.get(id)
        if (list) list.push(zone)
        else finishZones.set(id, [zone])
      }
    }
    solution = { walls, finishZones, miters: new Map([[0, getCachedLevelMiters(levelId, walls)]]) }
    levels?.set(levelId, solution)
  }
  return solution
}

const platesOf = (nodes: Readonly<Record<string, AnyNode>>, levelId: string) =>
  queryNodes(nodes, { type: 'slab', parentId: levelId }).filter(isNativeSlab)

/**
 * Where a storey's floor is open: its plates by their holes, and what an opening took of an edge.
 * A preview reshapes both under one wall revision, so what was read decides whether it still holds.
 */
function openFloors(
  solution: LevelSolution,
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): OpenFloor[] {
  const plates = platesOf(nodes, levelId)
  const drawn = openingsForSurface(nodes, levelId, 'floor').filter((o) => !o.legacyPlateCuts)
  const read = [...plates, ...drawn]
  const last = solution.floors
  if (last?.read.length === read.length && read.every((node, i) => node === last.read[i]))
    return last.floors
  const solid = plates
    .filter((plate) => drawn.length && plate.support !== 'open')
    .flatMap((plate) => difference(plate.polygon, union(plate.holes)))
  const floors = [
    ...plates.map(({ id, holes, holeMetadata }) => ({
      id,
      voids: holes.filter((_, index) => holeMetadata[index]?.source === 'floor-opening'),
    })),
    ...drawn.map(({ id, polygon }) => ({
      id,
      voids: difference(polygon, union(solid)),
    })),
  ]
  solution.floors = { read, floors }
  return floors
}

export function resolveWallGeometryDependenciesForNodes(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
  revision?: object,
): WallGeometryDeps {
  const mutableNodes = nodes as Record<AnyNodeId, AnyNode>
  const levelId = resolveLevelId(wall, mutableNodes)
  const owner = nodes[levelId]
  const level = owner?.type === 'level' ? owner : undefined
  const solution = resolveLevelSolution(wall, nodes, revision)
  const { walls, miters } = solution
  const joints = treatmentProudKeys(wallTreatmentProudOffsets(wall)).map((offset) => {
    let data = miters.get(offset)
    if (!data) {
      data = calculateWallMiters(walls, offset)
      miters.set(offset, data)
    }
    return wallJoints(wall, data, offset)
  })
  const support = wallSupportForNodes(wall, nodes)
  const planeTop = getWallPlaneTop(wall, levelId, mutableNodes)
  const children = (wall.children ?? []).flatMap((id) => (nodes[id] ? [nodes[id]!] : []))
  const cuts: ResolvedWallCuts = {
    top: resolveWallTopLine(wall, planeTop, support.elevation, level?.height ?? null, planeTop),
    openings: {},
    corners: {},
    cutters: {},
  }
  for (const child of children) {
    if (!isNativeWindow(child) && !isNativeDoor(child)) continue
    cuts.openings[child.id] = getOpeningWallCut(wall, child, nodes, support, miters.get(0))
    const corner = isNativeWindow(child) && cornerPair(nodes, child)
    if (corner) cuts.corners[child.id] = corner.end
  }
  const deps: WallGeometryDeps = {
    levelWalls: isRailingWall(wall) ? walls : undefined,
    children,
    level: level ? { ...level, children: [] } : undefined,
    // The support solver exposes both faces through non-enumerable getters.
    support: { ...support, faceDatum: support.faceDatum, faceBottom: support.faceBottom },
    planeTop,
    cuts,
    joints,
    zones: solution.finishZones.get(wall.id) ?? [],
    floors: wall.skirting?.enabled ? openFloors(solution, nodes, levelId) : undefined,
  }
  if (wall.fillToTerrain) {
    deps.slabs = platesOf(nodes, levelId)
    const context: Record<string, AnyNode> = {}
    let parent: AnyNode | undefined = level
    while (parent && !context[parent.id]) {
      context[parent.id] = parent
      parent = nodes[parent.parentId ?? '']
    }
    deps.terrainNodes = context
  }
  return deps
}

function faceSlotDescriptor(wall: WallNode, face: WallFace): MaterialSlotDescriptor {
  const chain = resolveWallFaceChain(wall, face)
  const defaultRef = wallAssemblyFaceFinish(wall, face) ?? getWallFaceDefault(wall, face)
  if (chain.kind === 'ref') {
    return {
      slotId: face,
      materialRef: chain.ref,
      defaultRef,
      surfaceRole: 'wall',
      shader: 'default',
    }
  }
  if (chain.kind === 'legacy') {
    return {
      slotId: face,
      materialRef: chain.spec.materialPreset,
      material: chain.spec.material,
      defaultRef,
      surfaceRole: 'wall',
      shader: 'default',
    }
  }
  return {
    slotId: face,
    defaultRef,
    surfaceRole: 'wall',
    shader: 'default',
  }
}

export function wallMaterialSlots(
  wall: WallNode,
  finishRefs: readonly string[] = [],
  underpinning?: WallUnderpinningPalette,
): MaterialSlotDescriptor[] {
  if (wall.wallType === 'curtain') {
    const config = getCurtainWallConfig(wall)
    return [
      {
        slotId: 'curtain-frame',
        materialRef: wall.slots?.['curtain-frame'],
        surfaceRole: 'wall',
        shader: 'standard',
        default: {
          color: config.frameColor,
          roughness: 0.4,
          metalness: 0.65,
        },
      },
      {
        slotId: 'curtain-glass',
        materialRef: wall.slots?.['curtain-glass'],
        surfaceRole: 'glazing',
        shader: 'glass',
        default: {
          color: config.glassColor,
          transparent: true,
          opacity: config.glassOpacity,
          roughness: config.glassRoughness,
          metalness: 0,
        },
        parameters: { depthWrite: false },
      },
      {
        slotId: 'curtain-solid',
        materialRef: wall.slots?.['curtain-solid'],
        surfaceRole: 'wall',
        shader: 'standard',
        default: {
          color: config.solidColor,
          roughness: 0.4,
          metalness: 0,
        },
      },
    ]
  }

  if (isRailingWall(wall)) {
    const { style } = getRailingWallConfig(wall)
    const glassInfill = style === 'glass'
    return [
      {
        slotId: 'railing-frame',
        materialRef: wall.slots?.['railing-frame'],
        defaultRef: railingWallSlotDefault(style, 'railing-frame'),
        surfaceRole: 'wall',
        shader: 'default',
      },
      {
        slotId: 'railing-infill',
        materialRef: wall.slots?.['railing-infill'],
        defaultRef: railingWallSlotDefault(style, 'railing-infill'),
        surfaceRole: glassInfill ? 'glazing' : 'wall',
        shader: glassInfill ? 'glass' : 'default',
      },
    ]
  }

  const baseSlots: MaterialSlotDescriptor[] = [
    {
      slotId: 'edge',
      defaultRef: WALL_SLOT_DEFAULT.a,
      surfaceRole: 'wall',
      shader: 'default',
    },
    faceSlotDescriptor(wall, 'a'),
    faceSlotDescriptor(wall, 'b'),
    ...finishRefs.map(
      (ref, index): MaterialSlotDescriptor => ({
        slotId: `finish:${index}`,
        materialRef: ref,
        defaultRef: WALL_SLOT_DEFAULT.a,
        surfaceRole: 'wall',
        shader: 'default',
      }),
    ),
  ]
  if (!underpinning?.sources.length) return baseSlots
  return [
    ...baseSlots,
    ...underpinning.sources.map(
      (src, index): MaterialSlotDescriptor => ({
        ...(baseSlots[src] ?? baseSlots[0]!),
        slotId: `underpinning:${index}`,
      }),
    ),
  ]
}

function buildLocalSceneNodes(wall: WallNode, deps: WallGeometryDeps): Record<string, AnyNode> {
  const localNodes: Record<string, AnyNode> = {}
  if (deps.terrainNodes) {
    Object.assign(localNodes, deps.terrainNodes)
  }
  if (deps.level) localNodes[deps.level.id] = deps.level
  for (const slab of deps.slabs ?? []) localNodes[slab.id] = slab
  for (const zone of deps.zones ?? []) localNodes[zone.id] = zone
  for (const levelWall of deps.levelWalls ?? []) localNodes[levelWall.id] = levelWall
  for (const child of deps.children ?? []) localNodes[child.id] = child
  localNodes[wall.id] = wall
  return localNodes
}

/** Independent paint targets can share a finish ref. Split those draw ranges while
 * the worker still has the layout, keeping triangle order and the palette unchanged. */
function finishPaintRoles(
  wall: WallNode,
  geometry: BufferGeometry,
  layout: ReturnType<typeof buildWallFinishLayout>,
  finish: ReturnType<typeof getWallFinishData>,
) {
  if (layout.plain) return []
  const position = geometry.getAttribute('position')
  const point = new Vector3(),
    vertex = new Vector3()
  const roles: (string | undefined)[] = []
  const groups: BufferGeometry['groups'] = []
  for (const group of geometry.groups) {
    if (!group.count) continue
    const index = group.materialIndex ?? 0
    if (index < 3 || index >= 3 + layout.refs.length) {
      groups.push(group)
      roles.push(undefined)
      continue
    }
    for (let i = group.start; i < group.start + group.count; i += 3) {
      point.set(0, 0, 0)
      for (let k = i; k < i + 3; k++)
        point.add(vertex.fromBufferAttribute(position, geometry.index?.getX(k) ?? k))
      point.divideScalar(3)
      const face = getWallFaceAtLocalPoint(wall, [point.x, point.y, point.z])
      const hit =
        face &&
        resolveWallFinish(layout, face, point.x, point.y - getWallFaceBaseAt(finish, face, point.x))
      const role =
        !face || !hit || hit.source === 'slot'
          ? undefined
          : hit.source === 'region'
            ? wallRegionRole(hit.regionId)
            : wallRoomFaceRole(hit.zoneId, face)
      const last = groups.at(-1)
      if (i > group.start && last && roles.at(-1) === role) last.count += 3
      else {
        groups.push({ start: i, count: 3, materialIndex: index })
        roles.push(role)
      }
    }
  }
  geometry.groups = groups
  return roles
}

/**
 * Pure plain-buffer wall builder for standard walls (mitered + CSG openings +
 * curved + sloped + finish regions), curtain walls, and railing walls.
 */
function buildWallBody(input: PlainGeometryInput<WallNode>): PlainGeometryResult {
  const wall = input.node
  const deps = (input.deps ?? {}) as unknown as WallGeometryDeps
  const levelWalls = deps.levelWalls?.length ? deps.levelWalls : [wall]
  const children = deps.children ?? []
  const defaultSegments = [{ start: 0, end: 1, elevation: 0 }]
  const support: WallSlabSupport = deps.support ?? {
    elevation: 0,
    baseElevation: 0,
    baseSegments: defaultSegments,
    electedSlabId: null,
    faceDatum: { a: defaultSegments, b: defaultSegments },
    faceBottom: { a: defaultSegments, b: defaultSegments },
  }
  const planeTop = deps.planeTop ?? deps.level?.height ?? DEFAULT_LEVEL_HEIGHT
  const localNodes = buildLocalSceneNodes(wall, deps)
  const miterData = deps.joints?.length
    ? readWallJoints(wall, deps.joints[0]!)
    : calculateWallMiters(levelWalls)
  const wallAngle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  const wallWorldMatrix = new Matrix4().compose(
    new Vector3(wall.start[0], support.elevation, wall.start[1]),
    new Quaternion().setFromAxisAngle(WALL_UV_Y_AXIS, -wallAngle),
    WALL_UV_UNIT_SCALE,
  )

  const finishLayout = buildWallFinishLayout(wall, deps.zones ?? [])
  const emit = (
    source: BufferGeometry,
    request: typeof input,
    slots: MaterialSlotDescriptor[],
    identify: (index: number) => Partial<PlainMeshPart>,
  ) => {
    const sliced = request.band && !isRailingWall(wall) ? wallBand(source, request.band) : source
    try {
      const finish = getWallFinishData(source)
      const roles =
        wall.wallType === 'curtain' || isRailingWall(wall)
          ? []
          : finishPaintRoles(wall, sliced, finishLayout, finish)
      let group = 0
      const body = groupedGeometryToPlain(sliced, request, slots, (index) => {
        const role = roles[group++]
        return {
          ...identify(index),
          ...(sliced.userData.wallTJunctions === 'deferred'
            ? { geometryMetadata: { wallTJunctions: 'deferred' } }
            : {}),
          metadata: {
            paletteIndex: index,
            ...(role ? { paintRole: role } : {}),
            ...(finish ? { wallFinish: finish as unknown as JsonValue } : {}),
          },
        }
      })
      if (wall.wallType !== 'curtain' || deps.deferShadow) return body
      const shadow = buildCurtainWallShadowGeometry(sliced, deps.opaqueGlass ?? false)
      try {
        const surface = groupedGeometryToPlain(
          shadow,
          request,
          [{ slotId: CURTAIN_WALL_SHADOW_NAME }],
          () => ({
            partId: CURTAIN_WALL_SHADOW_NAME,
            name: CURTAIN_WALL_SHADOW_NAME,
            castShadow: true,
            receiveShadow: false,
            pickable: false,
            occluder: false,
            metadata: { shadowOnly: true, pascalExport: 'strip' },
          }),
        )
        return combine(request, [body, surface])
      } finally {
        shadow.dispose()
      }
    } finally {
      if (sliced !== source) sliced.dispose()
    }
  }
  let geometry: BufferGeometry | null = null
  let envelope: BufferGeometry | null = null
  try {
    if (isRailingWall(wall)) {
      geometry = buildRailingWallGeometry(wall, children, levelWalls, input.band)
      geometry = applyWorldPlanarWallUVs(geometry, wallWorldMatrix)
      const slots = wallMaterialSlots(wall)
      const glassInfill = getRailingWallConfig(wall).style === 'glass'
      return emit(geometry, input, slots, (materialIndex): Partial<PlainMeshPart> => {
        const isGlass = materialIndex === 1 && glassInfill
        return {
          ifcRole: 'railing',
          surfaceRole: isGlass ? 'glazing' : 'wall',
          castShadow: !isGlass,
          receiveShadow: true,
          occluder: !isGlass,
        }
      })
    }

    const levelId = resolveLevelId(wall, localNodes as Record<AnyNodeId, AnyNode>)
    const fillMasks = wall.fillToTerrain
      ? [
          ...(deps.slabs ?? []).flatMap((slab) =>
            slab.support !== 'open' ? [{ outer: slab.polygon, holes: slab.holes }] : [],
          ),
          ...children.flatMap((child) =>
            isNativeDoor(child) || isNativeWindow(child)
              ? (
                  deps.cuts?.openings[child.id] ??
                  getOpeningWallCut(wall, child, localNodes, support, miterData)
                ).aperture
              : [],
          ),
        ]
      : []
    const terrainBottomAt = wall.fillToTerrain
      ? (x: number, z: number) =>
          containsPoint(fillMasks, [x, z])
            ? support.elevation
            : terrainSupportLift(localNodes as Record<AnyNodeId, AnyNode>, levelId, x, z)
      : undefined

    const isCurtain = wall.wallType === 'curtain'
    const envelopeChildren = isCurtain
      ? children.filter((child) => !isNativeDoor(child) && !isNativeWindow(child))
      : children

    envelope = generateExtrudedWall(
      wall,
      envelopeChildren,
      miterData,
      support.elevation,
      support.baseElevation,
      support.baseSegments,
      planeTop,
      terrainBottomAt,
      support.faceDatum,
      finishLayout,
      localNodes,
      deps.deferTJunctions && !input.band && !isCurtain ? 'deferred' : 'repaired',
      deps.planeTop,
      deps.cuts,
    )

    if (isCurtain) {
      const curtainGeo = buildCurtainWallGeometry(wall, envelope, children, deps.live)
      envelope = null
      geometry = applyWorldPlanarWallUVs(curtainGeo, wallWorldMatrix)
      const slots = wallMaterialSlots(wall)
      return emit(geometry, input, slots, (materialIndex): Partial<PlainMeshPart> => {
        const isGlass = materialIndex === 1
        return {
          ifcRole: 'curtain-wall',
          surfaceRole: isGlass ? 'glazing' : 'wall',
          castShadow: false,
          receiveShadow: true,
          occluder: !isGlass,
        }
      })
    }

    const finishData = getWallFinishData(envelope)
    const finishRefs = finishData?.refs ?? getWallFinishRefs(envelope)
    geometry = applyWorldPlanarWallUVs(envelope, wallWorldMatrix)
    envelope = null
    const slots = wallMaterialSlots(wall, finishRefs, finishData?.underpinning)
    return emit(
      geometry,
      input,
      slots,
      (): Partial<PlainMeshPart> => ({
        ifcRole: 'wall',
        surfaceRole: 'wall',
        castShadow: true,
        receiveShadow: true,
      }),
    )
  } finally {
    if (envelope && envelope !== geometry) envelope.dispose()
    geometry?.dispose()
  }
}

function combine(
  input: PlainGeometryInput<WallNode>,
  results: PlainGeometryResult[],
): PlainGeometryResult {
  if (results.length === 1) return results[0]!
  const parts = results.flatMap((result) => result.parts)
  return {
    ...results[0]!,
    parts,
    materialSlots: results.flatMap((result) => result.materialSlots),
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'wall',
      builderVersion: 2,
      detail: input.detail,
      geometry: results.map((result) => result.geometryHash),
    }),
  }
}

export function buildPlainWallGeometry(input: PlainGeometryInput<WallNode>): PlainGeometryResult {
  const wall = input.node
  const deps = (input.deps ?? {}) as unknown as WallGeometryDeps
  const results = [buildWallBody(input)]
  if (!isRailingWall(wall) && wall.wallType !== 'curtain' && hasWallTreatments(wall)) {
    const data = {
      walls: [wall],
      supports: deps.support ? new Map([[wall.id, deps.support]]) : undefined,
      voids: deps.floors?.flatMap((floor) => floor.voids),
      miterDataByProud: new Map(
        deps.joints?.map((joint) => [joint.offset, readWallJoints(wall, joint)]),
      ),
    }
    for (const { slotId, geometry } of trimSolids(
      wall,
      deps.children ?? [],
      data,
      buildLocalSceneNodes(wall, deps),
      deps.cuts?.top,
      input.band,
    )) {
      try {
        results.push(
          groupedGeometryToPlain(
            geometry,
            input,
            [
              {
                slotId,
                materialRef: wall.slots?.[slotId],
                defaultRef: WALL_SURFACE_SLOT_DEFAULTS[slotId],
                surfaceRole: 'wall',
              },
            ],
            () => ({ partId: slotId, surfaceRole: 'wall', castShadow: true, receiveShadow: true }),
          ),
        )
      } finally {
        geometry.dispose()
      }
    }
  }
  if (deps.scripts?.length) results.push(scriptGeometry(input, deps.scripts))
  const result = combine(input, results)
  for (const part of result.parts)
    if (part.pickable !== false)
      part.pickRanges = [
        {
          start: 0,
          count: part.indices?.length ?? part.positions.length / 3,
          subId:
            typeof part.metadata?.paintRole === 'string'
              ? part.metadata.paintRole
              : part.materialSlot,
        },
      ]
  return result
}

export function buildWallPlainInput(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
  detail: PlainGeometryInput<WallNode>['detail'] = 'high',
  depsVersion = 'static',
): PlainGeometryInput<WallNode> {
  return {
    node: wall,
    deps: resolveWallGeometryDependenciesForNodes(wall, nodes) as unknown as JsonValue,
    detail,
    depsVersion,
  }
}
