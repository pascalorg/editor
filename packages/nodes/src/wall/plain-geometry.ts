import {
  type AnyNode,
  type AnyNodeId,
  buildWallFinishLayout,
  calculateLevelMiters,
  containsPoint,
  DEFAULT_LEVEL_HEIGHT,
  getCurtainWallConfig,
  getLevelElevations,
  getOpeningWallCut,
  getRailingWallConfig,
  getWallFaceDefault,
  getWallLevelZones,
  getWallPlaneTop,
  isFloorAnchoredOpening,
  isRailingWall,
  type LevelNode,
  queryNodes,
  railingWallSlotDefault,
  resolveLevelId,
  resolveWallFaceChain,
  type SlabNode,
  terrainSupportLift,
  WALL_SLOT_DEFAULT,
  type WallFace,
  type WallNode,
  type WallSlabSupport,
  wallAssemblyFaceFinish,
  wallSupportForNodes,
  type ZoneNode,
} from '@pascal-app/core'
import type {
  JsonValue,
  MaterialSlotDescriptor,
  PlainGeometryInput,
  PlainGeometryResult,
  PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  getWallFinishData,
  getWallFinishRefs,
  groupedGeometryToPlain,
  WALL_UV_UNIT_SCALE,
  WALL_UV_Y_AXIS,
  type WallUnderpinningPalette,
} from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4, Quaternion, Vector3 } from 'three'
import { buildCurtainWallGeometry } from './curtain-wall-geometry'
import { buildRailingWallGeometry } from './railing-wall-geometry'

export interface WallGeometryDeps {
  levelWalls?: WallNode[]
  children?: AnyNode[]
  level?: LevelNode
  zones?: ZoneNode[]
  support?: WallSlabSupport
  planeTop?: number
  slabs?: SlabNode[]
  terrainNodes?: Record<string, AnyNode>
  openingContext?: AnyNode[]
}

export function resolveWallGeometryDependenciesForNodes(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): WallGeometryDeps {
  const mutableNodes = nodes as Record<AnyNodeId, AnyNode>
  const levelId = resolveLevelId(wall, mutableNodes)
  const levelNode = nodes[levelId]
  const level = levelNode?.type === 'level' ? (levelNode as LevelNode) : undefined
  const levelWalls = (
    queryNodes(mutableNodes, { type: 'wall', parentId: levelId }) as WallNode[]
  ).sort((a, b) => a.id.localeCompare(b.id))
  if (!levelWalls.some((entry) => entry.id === wall.id)) levelWalls.push(wall)

  const children = (wall.children ?? [])
    .map((childId) => nodes[childId])
    .filter((child): child is AnyNode => child !== undefined)
  const zones = getWallLevelZones(wall, mutableNodes)
  const support = wallSupportForNodes(wall, nodes)
  const planeTop = getWallPlaneTop(wall, levelId, mutableNodes)

  const deps: WallGeometryDeps = {
    levelWalls,
    children,
    level,
    zones,
    support,
    planeTop,
  }

  if (
    wall.top &&
    children.some(
      (child) =>
        (child.type === 'door' || child.type === 'window') && isFloorAnchoredOpening(child),
    )
  ) {
    const elevations = getLevelElevations(nodes)
    const buildingId = elevations.get(levelId)?.buildingId
    const stack = queryNodes<LevelNode>(nodes, { type: 'level' }).filter(
      (level) => elevations.get(level.id)?.buildingId === buildingId,
    )
    deps.openingContext = [...stack]
    if (buildingId && nodes[buildingId]) {
      let ancestor: AnyNode | undefined = nodes[buildingId]
      const seen = new Set<string>()
      while (ancestor && !seen.has(ancestor.id)) {
        seen.add(ancestor.id)
        deps.openingContext.push(ancestor)
        ancestor = nodes[ancestor.parentId ?? '']
      }
    }
    for (const level of stack)
      deps.openingContext.push(
        ...queryNodes(nodes, {
          parentId: level.id,
          type: ['slab', 'wall', 'zone', 'ceiling', 'separator'],
        }),
      )
  }
  if (wall.fillToTerrain) {
    deps.slabs = queryNodes(mutableNodes, { type: 'slab', parentId: levelId }) as SlabNode[]
    const terrainNodes: Record<string, AnyNode> = {}
    for (const [id, entry] of Object.entries(nodes)) {
      if (
        entry.type === 'site' ||
        entry.type === 'building' ||
        entry.type === 'level' ||
        entry.type === 'slab'
      ) {
        terrainNodes[id] = entry
      }
    }
    deps.terrainNodes = terrainNodes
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
  for (const node of deps.openingContext ?? []) localNodes[node.id] = node
  if (deps.level) localNodes[deps.level.id] = deps.level
  for (const slab of deps.slabs ?? []) localNodes[slab.id] = slab
  for (const zone of deps.zones ?? []) localNodes[zone.id] = zone
  for (const levelWall of deps.levelWalls ?? []) localNodes[levelWall.id] = levelWall
  for (const child of deps.children ?? []) localNodes[child.id] = child
  localNodes[wall.id] = wall
  return localNodes
}

/**
 * Pure plain-buffer wall builder for standard walls (mitered + CSG openings +
 * curved + sloped + finish regions), curtain walls, and railing walls.
 */
export function buildPlainWallGeometry(input: PlainGeometryInput<WallNode>): PlainGeometryResult {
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
  const miterData = calculateLevelMiters(levelWalls)
  const wallAngle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  const wallWorldMatrix = new Matrix4().compose(
    new Vector3(wall.start[0], support.elevation, wall.start[1]),
    new Quaternion().setFromAxisAngle(WALL_UV_Y_AXIS, -wallAngle),
    WALL_UV_UNIT_SCALE,
  )

  let geometry: BufferGeometry | null = null
  let envelope: BufferGeometry | null = null
  try {
    if (isRailingWall(wall)) {
      geometry = buildRailingWallGeometry(wall, children, levelWalls)
      const slots = wallMaterialSlots(wall)
      const glassInfill = getRailingWallConfig(wall).style === 'glass'
      return groupedGeometryToPlain(
        geometry,
        input,
        slots,
        (materialIndex): Partial<PlainMeshPart> => {
          const isGlass = materialIndex === 1 && glassInfill
          return {
            ifcRole: 'railing',
            surfaceRole: isGlass ? 'glazing' : 'wall',
            castShadow: !isGlass,
            receiveShadow: true,
            occluder: !isGlass,
          }
        },
      )
    }

    const levelId = resolveLevelId(wall, localNodes as Record<AnyNodeId, AnyNode>)
    const fillMasks = wall.fillToTerrain
      ? [
          ...(deps.slabs ?? []).flatMap((slab) =>
            slab.support !== 'open' ? [{ outer: slab.polygon, holes: slab.holes }] : [],
          ),
          ...children.flatMap((child) =>
            child.type === 'door' || child.type === 'window'
              ? getOpeningWallCut(wall, child, localNodes, support, miterData).aperture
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
      ? children.filter((child) => child.type !== 'door' && child.type !== 'window')
      : children
    const finishLayout = buildWallFinishLayout(wall, deps.zones ?? [])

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
      'repaired',
      deps.planeTop,
    )

    if (isCurtain) {
      const curtainGeo = buildCurtainWallGeometry(wall, envelope, children, false)
      envelope = null
      geometry = applyWorldPlanarWallUVs(curtainGeo, wallWorldMatrix)
      const slots = wallMaterialSlots(wall)
      return groupedGeometryToPlain(
        geometry,
        input,
        slots,
        (materialIndex): Partial<PlainMeshPart> => {
          const isGlass = materialIndex === 1
          return {
            ifcRole: 'curtain-wall',
            surfaceRole: isGlass ? 'glazing' : 'wall',
            castShadow: !isGlass,
            receiveShadow: true,
            occluder: !isGlass,
          }
        },
      )
    }

    const finishData = getWallFinishData(envelope)
    const finishRefs = finishData?.refs ?? getWallFinishRefs(envelope)
    geometry = applyWorldPlanarWallUVs(envelope, wallWorldMatrix)
    envelope = null
    const slots = wallMaterialSlots(wall, finishRefs, finishData?.underpinning)
    return groupedGeometryToPlain(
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
