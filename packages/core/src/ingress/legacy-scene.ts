import { spatialOwner } from '../registry/element-host'
import { compiledNodeSchema } from '../schema/compiled-node-parsers'
import { elementBaseKind, isNativeConstruction, isNativeSlab } from '../schema/element-base-kinds'
import { DoorNode as DoorNodeSchema } from '../schema/nodes/door'
import {
  createDormerDefaultWindow,
  DormerNode as DormerNodeSchema,
  getDormerDefaultWindowFace,
} from '../schema/nodes/dormer'
import { LegacyElevatorNode as ElevatorNodeSchema } from '../schema/nodes/elevator'
import { normalizeLevelBaseElevation } from '../schema/nodes/level'
import { RoofGlazing } from '../schema/nodes/roof-glazing'
import {
  getPitchFromActiveRoofHeight,
  type RoofSegmentNode,
  type RoofType,
} from '../schema/nodes/roof-segment'
import { segmentPointToRoofWallFace } from '../schema/nodes/roof-segment-walls'
import { ShelfNode as ShelfNodeSchema } from '../schema/nodes/shelf'
import {
  getEffectiveStairSurfaceMaterial,
  LegacyStairNode as StairNodeSchema,
} from '../schema/nodes/stair'
import { LegacyStairSegmentNode as StairSegmentNodeSchema } from '../schema/nodes/stair-segment'
import { WindowNode as WindowNodeSchema } from '../schema/nodes/window'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { migrateElementShape } from '../utils/element-shape-migration'
import { migrateFloorPlates, migrateSlabSlots } from '../utils/floor-plate-migration'
import { healSceneNodesSteps } from '../utils/heal-scene-graph'
import { migrateItemAmbientSound } from '../utils/item-ambient-sound-migration'
import { sanitizeItemAssetUrls } from '../utils/item-asset-urls'
import {
  legacySpecToMaterialRef,
  migrateSingleMaterialSlots,
  migrateWallSurfaceMaterials,
} from '../utils/legacy-material-slots'
import { materializeNodeDefaultsSteps } from '../utils/node-defaults'
import { normalizeLegacyStructureSteps } from '../utils/normalize-legacy-structure'
import { normalizeSceneRoots } from '../utils/normalize-scene-roots'
import { materializeLegacyAutoOpenings } from '../utils/owned-floor-opening-migration'
import { reconcileStructureOnLoad } from '../utils/reconcile-structure-on-load'
import { removeRetiredDrawingSheetNodesSteps } from '../utils/retired-scene-nodes'
import { migrateCeilingRoomLinks, migrateRoomZones } from '../utils/room-zone-migration'
import { migrateVerticalSceneNodes } from '../utils/vertical-scene-migration'
import { migrateLegacyWallAssembliesSteps } from '../utils/wall-assembly-migration'
import { migrateWallFaceBands, migrateWallFaceKeys } from '../utils/wall-face-migration'
import {
  type ConstructionProfile,
  historicalDefaults,
  isHistoricalNative,
  sourceFamily,
} from './construction'
import { copyRecord, finishSteps } from './steps'

function getFiniteNumber(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function getFiniteNumberInRange(value: unknown, fallback: number, min: number, max: number) {
  const finite = getFiniteNumber(value, fallback)
  return Math.min(Math.max(finite, min), max)
}

function getBoolean(value: unknown, fallback: boolean) {
  return typeof value === 'boolean' ? value : fallback
}

function getEnumValue<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  fallback: T[number],
): T[number] {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback
}

function getNullableString(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function getStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function getVector3(value: unknown, fallback: [number, number, number]): [number, number, number] {
  if (!Array.isArray(value) || value.length < 3) {
    return fallback
  }

  return [
    getFiniteNumber(value[0], fallback[0]),
    getFiniteNumber(value[1], fallback[1]),
    getFiniteNumber(value[2], fallback[2]),
  ]
}

function normalizeStairNode(node: Record<string, unknown>) {
  const hasTotalRise = 'totalRise' in node
  const sanitized = {
    ...node,
    position: getVector3(node.position, [0, 0, 0]),
    rotation: getFiniteNumber(node.rotation, 0),
    stairType: getEnumValue(node.stairType, ['straight', 'curved', 'spiral'] as const, 'straight'),
    fromLevelId: getNullableString(node.fromLevelId),
    toLevelId: getNullableString(node.toLevelId),
    slabOpeningMode: getEnumValue(node.slabOpeningMode, ['none', 'destination'] as const, 'none'),
    openingOffset: getFiniteNumber(node.openingOffset, 0),
    width: getFiniteNumber(node.width, 1),
    totalRise: hasTotalRise ? getFiniteNumber(node.totalRise, 2.5) : undefined,
    stepCount: getFiniteNumber(node.stepCount, 10),
    thickness: getFiniteNumber(node.thickness, 0.25),
    fillToFloor: getBoolean(node.fillToFloor, true),
    innerRadius: getFiniteNumber(node.innerRadius, 0.9),
    sweepAngle: getFiniteNumber(node.sweepAngle, Math.PI / 2),
    topLandingMode: getEnumValue(node.topLandingMode, ['none', 'integrated'] as const, 'none'),
    topLandingDepth: getFiniteNumber(node.topLandingDepth, 0.9),
    showCenterColumn: getBoolean(node.showCenterColumn, true),
    showStepSupports: getBoolean(node.showStepSupports, true),
    railingMode: getEnumValue(node.railingMode, ['none', 'left', 'right', 'both'] as const, 'none'),
    railingHeight: getFiniteNumber(node.railingHeight, 0.92),
    children: getStringArray(node.children),
  }

  const parsed = compiledNodeSchema(StairNodeSchema).safeParse(sanitized)
  if (!parsed.success) return null
  if (hasTotalRise) return parsed.data
  // Absent `totalRise` means "rise derives from the storey height" and must
  // survive the load: safeParse echoes the sanitized explicit-undefined key,
  // which would flip `'totalRise' in node` checks — strip it back off.
  const { totalRise: _totalRise, ...rest } = parsed.data
  return rest
}

function normalizeStairSegmentNode(node: Record<string, unknown>) {
  const sanitized = {
    ...node,
    position: getVector3(node.position, [0, 0, 0]),
    rotation: getFiniteNumber(node.rotation, 0),
    segmentType: getEnumValue(node.segmentType, ['stair', 'landing'] as const, 'stair'),
    width: getFiniteNumber(node.width, 1),
    length: getFiniteNumber(node.length, 3),
    height: getFiniteNumber(node.height, 2.5),
    stepCount: getFiniteNumber(node.stepCount, 10),
    attachmentSide: getEnumValue(node.attachmentSide, ['front', 'left', 'right'] as const, 'front'),
    fillToFloor: getBoolean(node.fillToFloor, true),
    thickness: getFiniteNumber(node.thickness, 0.25),
  }

  const parsed = compiledNodeSchema(StairSegmentNodeSchema).safeParse(sanitized)
  return parsed.success ? parsed.data : null
}

function normalizeDoorNode(node: Record<string, unknown>) {
  const parsed = compiledNodeSchema(DoorNodeSchema).safeParse(node)
  return parsed.success ? { ...node, ...parsed.data } : null
}

// Windows saved before a schema field existed (e.g. `columnRatios`/`rowRatios`/
// `frameThickness`) load without it; the mesh builder then reads undefined and
// throws every frame. Zod-parse on load so schema defaults land, like doors.
function normalizeWindowNode(node: Record<string, unknown>) {
  const parsed = compiledNodeSchema(WindowNodeSchema).safeParse(node)
  return parsed.success ? { ...node, ...parsed.data } : null
}

// Slabs and ceilings written by third-party exporters (scanning apps, IFC
// hand-offs) can legitimately omit `holes` / `holeMetadata` / `autoFromWalls`:
// the schema gives them defaults. The opening sync and the public viewer read
// those fields on the raw node, so a missing `holes` throws
// "Cannot read properties of undefined (reading 'map')" and the scene never
// renders. Only the hole fields are filled here — a full zod parse would also
// default `thickness`, which the vertical-model migration below must still see
// as absent on legacy solids.
function normalizeSurfaceHoleFields(node: Record<string, unknown>) {
  const holes = Array.isArray(node.holes) ? node.holes : []
  const holeMetadata = Array.isArray(node.holeMetadata) ? node.holeMetadata : []
  const autoFromWalls =
    node.type === 'slab' && node.autoFromWalls === undefined ? { autoFromWalls: false } : {}
  return { ...node, holes, holeMetadata, ...autoFromWalls }
}

function normalizeShelfNode(node: Record<string, unknown>) {
  const sanitized = {
    ...node,
    children: getStringArray(node.children),
    position: getVector3(node.position, [0, 0, 0]),
    rotation: getVector3(node.rotation, [0, 0, 0]),
    width: getFiniteNumberInRange(node.width, 1.2, 0.3, 3.0),
    depth: getFiniteNumberInRange(node.depth, 0.3, 0.1, 1.0),
    thickness: getFiniteNumberInRange(node.thickness, 0.04, 0.01, 0.1),
    height: getFiniteNumberInRange(node.height, 0.9, 0.05, 2.5),
    rows: Math.round(getFiniteNumberInRange(node.rows, 1, 1, 8)),
    columns: Math.round(getFiniteNumberInRange(node.columns, 1, 1, 6)),
    style: getEnumValue(
      node.style,
      ['wall-shelf', 'bookshelf', 'open-rack', 'cubby'] as const,
      'wall-shelf',
    ),
    withBack: getBoolean(node.withBack, false),
    withSides: getBoolean(node.withSides, true),
    withBottom: getBoolean(node.withBottom, false),
    bracketStyle: getEnumValue(
      node.bracketStyle,
      ['minimal', 'industrial', 'hidden'] as const,
      'minimal',
    ),
  }

  const parsed = compiledNodeSchema(ShelfNodeSchema).safeParse(sanitized)
  return parsed.success ? parsed.data : null
}

function normalizeElevatorNode(node: Record<string, unknown>) {
  const sanitized = {
    ...node,
    position: getVector3(node.position, [0, 0, 0]),
    rotation: getFiniteNumber(node.rotation, 0),
    width: getFiniteNumber(node.width, 1.84),
    depth: getFiniteNumber(node.depth, 1.84),
    shaftWidth: node.shaftWidth === undefined ? undefined : getFiniteNumber(node.shaftWidth, 1.84),
    shaftDepth: node.shaftDepth === undefined ? undefined : getFiniteNumber(node.shaftDepth, 1.84),
    shaftWallThickness: getFiniteNumber(node.shaftWallThickness, 0.09),
    cabHeight: getFiniteNumber(node.cabHeight, 2.35),
    doorWidth: getFiniteNumber(node.doorWidth, 0.95),
    doorHeight: getFiniteNumber(node.doorHeight, 2.1),
    fromLevelId: getNullableString(node.fromLevelId),
    toLevelId: getNullableString(node.toLevelId),
    servedLevelIds:
      node.servedLevelIds === undefined ? undefined : getStringArray(node.servedLevelIds),
    disabledLevelIds: getStringArray(node.disabledLevelIds),
    serviceOnlyLevelIds: getStringArray(node.serviceOnlyLevelIds),
    defaultLevelId: getNullableString(node.defaultLevelId),
    speed: getFiniteNumber(node.speed, 2.2),
    doorDurationMs: getFiniteNumber(node.doorDurationMs, 900),
    dwellMs: getFiniteNumber(node.dwellMs, 1400),
  }

  const parsed = compiledNodeSchema(ElevatorNodeSchema).safeParse(sanitized)
  return parsed.success ? parsed.data : null
}

function findBuildingIdForLevel(levelId: string, nodes: Record<string, any>): string | null {
  const level = nodes[levelId]
  const directBuildingId = typeof level?.parentId === 'string' ? level.parentId : null
  if (directBuildingId && nodes[directBuildingId]?.type === 'building') {
    return directBuildingId
  }

  for (const [candidateId, candidate] of Object.entries(nodes)) {
    if (candidate?.type !== 'building') continue
    if (getStringArray(candidate.children).includes(levelId)) {
      return candidateId
    }
  }

  return null
}

function migrateElevatorParent(
  id: string,
  node: Record<string, unknown>,
  nodes: Record<string, any>,
) {
  const parentId = typeof node.parentId === 'string' ? node.parentId : null
  if (!parentId) return node
  const parent = parentId ? nodes[parentId] : null
  if (parent?.type !== 'level') return node

  const buildingId = findBuildingIdForLevel(parentId, nodes)
  if (!buildingId) return node
  const building = buildingId ? nodes[buildingId] : null
  if (building?.type !== 'building') return node

  nodes[parentId] = {
    ...parent,
    children: getStringArray(parent.children).filter((childId) => childId !== id),
  }

  const buildingChildren = getStringArray(building.children)
  nodes[buildingId] = {
    ...building,
    children: buildingChildren.includes(id) ? buildingChildren : [...buildingChildren, id],
  }

  return {
    ...node,
    parentId: buildingId,
  }
}

function migrateRoleMaterialSlots(
  node: Record<string, any>,
  roles: readonly string[],
  mintedMaterials: Record<SceneMaterialId, SceneMaterial>,
) {
  const slots: Record<string, string> = { ...(node.slots ?? {}) }
  const next = { ...node }
  let changed = false

  for (const role of roles) {
    if (slots[role] === undefined) {
      const ref = legacySpecToMaterialRef(
        {
          material: node[`${role}Material`] ?? node.material,
          materialPreset: node[`${role}MaterialPreset`] ?? node.materialPreset,
        },
        mintedMaterials,
      )
      if (ref) {
        slots[role] = ref
        changed = true
      }
    }
    if (`${role}Material` in next || `${role}MaterialPreset` in next) changed = true
    delete next[`${role}Material`]
    delete next[`${role}MaterialPreset`]
  }

  return changed ? { ...next, slots } : node
}

function migrateRenamedSlot(node: Record<string, any>, previousId: string, nextId: string) {
  if (!node.slots || node.slots[previousId] === undefined) return node
  const slots = { ...node.slots }
  if (slots[nextId] === undefined) slots[nextId] = slots[previousId]
  delete slots[previousId]
  return { ...node, slots }
}

function migrateCupolaLouverSlot(node: Record<string, any>) {
  if (!node.slots || node.slots.louvers !== undefined || node.slots.body === undefined) return node
  return { ...node, slots: { ...node.slots, louvers: node.slots.body } }
}

// Stair carries per-role legacy fields (`treadMaterial*` / `sideMaterial*` /
// `railingMaterial*`) plus a catch-all. Map each to its slot via the same
// fallback chain the renderer uses (`getEffectiveStairSurfaceMaterial`):
// tread→treads, side→body, railing→railing. Runs after
// `migrateStairSurfaceMaterials` has normalised the legacy fields.
function migrateStairSurfaceSlots(
  node: Record<string, any>,
  mintedMaterials: Record<SceneMaterialId, SceneMaterial>,
) {
  if (node.slots && Object.keys(node.slots).length > 0) {
    return node
  }

  const roleToSlot = [
    ['tread', 'treads'],
    ['side', 'body'],
    ['railing', 'railing'],
  ] as const

  const slots: Record<string, string> = {}
  for (const [role, slotId] of roleToSlot) {
    const spec = getEffectiveStairSurfaceMaterial(
      node as Parameters<typeof getEffectiveStairSurfaceMaterial>[0],
      role,
    )
    const ref = legacySpecToMaterialRef(spec, mintedMaterials)
    if (ref) slots[slotId] = ref
  }

  if (Object.keys(slots).length === 0) {
    return node
  }

  return {
    ...node,
    slots,
    material: undefined,
    materialPreset: undefined,
    treadMaterial: undefined,
    treadMaterialPreset: undefined,
    sideMaterial: undefined,
    sideMaterialPreset: undefined,
    railingMaterial: undefined,
    railingMaterialPreset: undefined,
  }
}

function migrateStairSurfaceMaterials(node: Record<string, any>) {
  const hasRailing =
    node.railingMaterial !== undefined || typeof node.railingMaterialPreset === 'string'
  const hasTread = node.treadMaterial !== undefined || typeof node.treadMaterialPreset === 'string'
  const hasSide = node.sideMaterial !== undefined || typeof node.sideMaterialPreset === 'string'
  const legacyFinish = {
    material: node.material,
    materialPreset: typeof node.materialPreset === 'string' ? node.materialPreset : undefined,
  }

  const resolveBodyFallback = () => {
    if (node.treadMaterial !== undefined || typeof node.treadMaterialPreset === 'string') {
      return {
        material: node.treadMaterial,
        materialPreset:
          typeof node.treadMaterialPreset === 'string' ? node.treadMaterialPreset : undefined,
      }
    }

    if (node.sideMaterial !== undefined || typeof node.sideMaterialPreset === 'string') {
      return {
        material: node.sideMaterial,
        materialPreset:
          typeof node.sideMaterialPreset === 'string' ? node.sideMaterialPreset : undefined,
      }
    }

    return legacyFinish
  }

  if (!(hasRailing || hasTread || hasSide)) {
    if (legacyFinish.material === undefined && legacyFinish.materialPreset === undefined) {
      return node
    }

    return {
      ...node,
      railingMaterial: legacyFinish.material,
      railingMaterialPreset: legacyFinish.materialPreset,
      treadMaterial: legacyFinish.material,
      treadMaterialPreset: legacyFinish.materialPreset,
      sideMaterial: legacyFinish.material,
      sideMaterialPreset: legacyFinish.materialPreset,
    }
  }

  const next = { ...node }

  if (!hasTread) {
    const fallback =
      node.sideMaterial !== undefined || typeof node.sideMaterialPreset === 'string'
        ? {
            material: node.sideMaterial,
            materialPreset:
              typeof node.sideMaterialPreset === 'string' ? node.sideMaterialPreset : undefined,
          }
        : resolveBodyFallback()
    next.treadMaterial = fallback.material
    next.treadMaterialPreset = fallback.materialPreset
  }

  if (!hasSide) {
    const fallback =
      node.treadMaterial !== undefined || typeof node.treadMaterialPreset === 'string'
        ? {
            material: node.treadMaterial,
            materialPreset:
              typeof node.treadMaterialPreset === 'string' ? node.treadMaterialPreset : undefined,
          }
        : resolveBodyFallback()
    next.sideMaterial = fallback.material
    next.sideMaterialPreset = fallback.materialPreset
  }

  if (!hasRailing) {
    const fallback = resolveBodyFallback()
    next.railingMaterial = fallback.material
    next.railingMaterialPreset = fallback.materialPreset
  }

  return next
}

function migrateRoofSurfaceMaterials(node: Record<string, any>) {
  const hasTop = node.topMaterial !== undefined || typeof node.topMaterialPreset === 'string'
  const hasEdge = node.edgeMaterial !== undefined || typeof node.edgeMaterialPreset === 'string'
  const hasWall = node.wallMaterial !== undefined || typeof node.wallMaterialPreset === 'string'
  const legacyFinish = {
    material: node.material,
    materialPreset: typeof node.materialPreset === 'string' ? node.materialPreset : undefined,
  }

  if (!(hasTop || hasEdge || hasWall)) {
    if (legacyFinish.material === undefined && legacyFinish.materialPreset === undefined) {
      return node
    }

    return {
      ...node,
      topMaterial: legacyFinish.material,
      topMaterialPreset: legacyFinish.materialPreset,
      edgeMaterial: legacyFinish.material,
      edgeMaterialPreset: legacyFinish.materialPreset,
      wallMaterial: legacyFinish.material,
      wallMaterialPreset: legacyFinish.materialPreset,
    }
  }

  const next = { ...node }

  if (!hasTop) {
    next.topMaterial = legacyFinish.material
    next.topMaterialPreset = legacyFinish.materialPreset
  }

  if (!hasEdge) {
    if (node.wallMaterial !== undefined || typeof node.wallMaterialPreset === 'string') {
      next.edgeMaterial = node.wallMaterial
      next.edgeMaterialPreset =
        typeof node.wallMaterialPreset === 'string' ? node.wallMaterialPreset : undefined
    } else {
      next.edgeMaterial = legacyFinish.material
      next.edgeMaterialPreset = legacyFinish.materialPreset
    }
  }

  if (!hasWall) {
    if (node.edgeMaterial !== undefined || typeof node.edgeMaterialPreset === 'string') {
      next.wallMaterial = node.edgeMaterial
      next.wallMaterialPreset =
        typeof node.edgeMaterialPreset === 'string' ? node.edgeMaterialPreset : undefined
    } else {
      next.wallMaterial = legacyFinish.material
      next.wallMaterialPreset = legacyFinish.materialPreset
    }
  }

  return next
}

function migrateConstructionDimension(node: Record<string, any>) {
  const drawingOverrides = Array.isArray(node.drawingOverrides) ? node.drawingOverrides : []
  const hasLegacyDrawingOverride = drawingOverrides.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      entry.presentation === 'reference',
  )
  if (!('reference' in node || 'referenceStyle' in node || hasLegacyDrawingOverride)) return node

  const { reference: _reference, referenceStyle: _referenceStyle, ...dimension } = node
  return {
    ...dimension,
    drawingOverrides: drawingOverrides.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
      return entry.presentation === 'reference' ? { ...entry, presentation: 'shown' } : entry
    }),
  }
}

function migrateBlockRename(
  id: string,
  node: Record<string, any>,
  nodes: Record<string, any>,
): [string, Record<string, any>] {
  if (node.type !== 'custom-mesh') return [id, node]

  const desiredId = id.startsWith('custom-mesh_') ? `block_${id.slice('custom-mesh_'.length)}` : id
  let nextId = desiredId
  let suffix = 1
  while (nextId !== id && nodes[nextId]) {
    nextId = `${desiredId}_${suffix}`
    suffix += 1
  }
  const nextNode = { ...node, id: nextId, type: 'block' }

  if (nextId !== id) {
    for (const candidate of Object.values(nodes)) {
      if (!candidate || typeof candidate !== 'object') continue
      if (candidate.parentId === id) candidate.parentId = nextId
      if (Array.isArray(candidate.children)) {
        candidate.children = candidate.children.map((childId: unknown) =>
          childId === id ? nextId : childId,
        )
      }
    }
  }

  return [nextId, nextNode]
}

function migrateBlockHostedItem(node: Record<string, any>) {
  if (
    node.type !== 'item' ||
    node.blockFaceId !== undefined ||
    node.customMeshFaceId === undefined
  ) {
    return node
  }

  const { customMeshFaceId, ...item } = node
  return { ...item, blockFaceId: customMeshFaceId }
}

export function* migrateLegacyNodes(
  nodes: Record<string, any>,
  versions?: Readonly<Record<string, number>>,
  profile?: ConstructionProfile,
  currentVersions = false,
): Generator<
  void,
  {
    nodes: Record<string, AnyNode>
    mintedMaterials: Record<SceneMaterialId, SceneMaterial>
  }
> {
  // General shapes share a slug but have no native geometry. Keep marked natives
  // visible to child migrations and structural reconciliation across activations.
  const general = new Map<string, string>()
  const currentNative = new Set<string>()
  const historicalServices = new Map<string, string>()
  if (profile?.active) {
    nodes = yield* copyRecord(nodes)
    for (const id in nodes) {
      yield
      const node = nodes[id]
      // Do not fill SI or general-construction defaults into an inch profile.
      if (
        elementBaseKind(node?.type, profile.kinds)?.traits.includes('profile') &&
        elementBaseKind(node?.type, profile.kinds)?.traits.includes('ports') &&
        isHistoricalNative(node, versions?.[sourceFamily(node)], profile.kinds)
      ) {
        historicalServices.set(id, node.type)
        nodes[id] = { ...node, type: 'historical-service' }
        continue
      }
      if (
        !elementBaseKind(node?.type, profile.kinds) ||
        isHistoricalNative(node, versions?.[sourceFamily(node)], profile.kinds)
      )
        continue
      if (isNativeConstruction(node)) {
        currentNative.add(id)
        continue
      }
      general.set(id, node.type)
      nodes[id] = { ...node, type: 'current-occurrence' }
    }
  }
  // Repair pre-existing corruption (null children, zero-length walls) before
  // any per-type migration runs, so already-saved scenes load cleanly.
  const structured = yield* normalizeLegacyStructureSteps(nodes)
  yield
  const { nodes: healed } = yield* healSceneNodesSteps(structured)
  yield
  const patchedNodes: Record<string, any> = yield* copyRecord(
    (yield* removeRetiredDrawingSheetNodesSteps(healed)).nodes,
  )

  // Scene materials minted while moving legacy wall fields onto `node.slots`;
  // merged into the scene material map by the caller (`setScene`).
  const mintedMaterials: Record<SceneMaterialId, SceneMaterial> = {}

  for (const id of Object.keys(patchedNodes)) {
    yield
    const node = patchedNodes[id]
    const [nextId, nextNode] = migrateBlockRename(id, migrateElementShape(node), patchedNodes)
    if (nextId !== id) {
      delete patchedNodes[id]
    }
    patchedNodes[nextId] = migrateItemAmbientSound(
      sanitizeItemAssetUrls(migrateBlockHostedItem(nextNode)),
    )
  }

  // Pass 1: all node types except elevator.
  // Elevator migration (migrateElevatorParent) mutates level.children to remove
  // the elevator ID. If the elevator is processed before its parent level in
  // Object.entries order, the level migration in this same pass would then see
  // a children array that still contains the elevator ID and filter it out as
  // "missing" — corrupting the level. Running elevators in a second pass after
  // all levels are stable avoids the race entirely.
  for (const id of Object.keys(patchedNodes)) {
    yield
    const node = patchedNodes[id]
    if (currentNative.has(id)) continue
    // 1. Item scale migration
    if (node.type === 'item' && !('scale' in node)) {
      patchedNodes[id] = { ...node, scale: [1, 1, 1] }
    }
    // 2. Old roof to new roof + segment migration
    if (node.type === 'roof' && !('children' in node)) {
      const oldRoof = node
      const suffix = id.includes('_') ? id.split('_')[1] : Math.random().toString(36).slice(2)
      const segmentId = `rseg_${suffix}`

      const segWidth = oldRoof.length ?? 8
      const segDepth = (oldRoof.leftWidth ?? 2.2) + (oldRoof.rightWidth ?? 2.2)
      const legacyRoofHeight = oldRoof.height ?? 2.5
      const segment = {
        object: 'node',
        id: segmentId,
        type: 'roof-segment',
        parentId: id,
        visible: oldRoof.visible ?? true,
        metadata: {},
        position: [0, 0, 0],
        rotation: 0,
        roofType: 'gable',
        width: segWidth,
        depth: segDepth,
        // Schema default (0.5), NOT 0: a zero-height wall builds a flat,
        // degenerate CSG brush → "Coplanar clip not handled" + NaN geometry, so
        // the migrated legacy roof never renders. New roofs use 0.5 too.
        wallHeight: 0.5,
        pitch: getPitchFromActiveRoofHeight({
          roofType: 'gable',
          width: segWidth,
          depth: segDepth,
          roofHeight: legacyRoofHeight,
        }),
        wallThickness: 0.1,
        deckThickness: 0.1,
        overhang: 0.3,
        shingleThickness: 0.05,
      }

      patchedNodes[segmentId] = segment
      patchedNodes[id] = {
        ...oldRoof,
        children: [segmentId],
      }
    }

    // 2b. roof-segment: guarantee a valid positive pitch (degrees).
    // Saved scenes wrote `roofHeight` in metres; the schema now stores `pitch`
    // in degrees. Convert the legacy field when present, and — crucially — fall
    // back to the schema default for any segment that carries no usable pitch or
    // roofHeight (older/partial saves). Without this, the slope-frame guard
    // resolves a missing pitch to a FLAT frame, so the roof renders as a slab.
    // The migration result is cast, not zod-parsed, so the schema default never
    // applies on its own — this branch is the only place it lands.
    if (node.type === 'roof-segment') {
      if (node.glazing !== undefined) {
        const glazing = RoofGlazing.safeParse(node.glazing)
        if (glazing.success) patchedNodes[id] = { ...patchedNodes[id], glazing: glazing.data }
      }
      const currentPitch = (node as { pitch?: unknown }).pitch
      const hasValidPitch = typeof currentPitch === 'number' && currentPitch > 0
      if (!hasValidPitch) {
        const { roofHeight, ...rest } = patchedNodes[id] as RoofSegmentNode & {
          roofHeight?: unknown
        }
        const width = typeof node.width === 'number' ? node.width : 8
        const depth = typeof node.depth === 'number' ? node.depth : 6
        const roofType = (typeof node.roofType === 'string' ? node.roofType : 'gable') as RoofType
        const derived =
          typeof roofHeight === 'number' && roofHeight > 0
            ? getPitchFromActiveRoofHeight({ roofType, width, depth, roofHeight })
            : 0
        // 40° matches the RoofSegmentNode schema default.
        patchedNodes[id] = { ...rest, pitch: derived > 0 ? derived : 40 }
      }
    }

    if (node.type === 'door') {
      const normalized = normalizeDoorNode(node)
      if (normalized) {
        patchedNodes[id] = normalized
      }
    }

    if (node.type === 'window') {
      const normalized = normalizeWindowNode(node)
      if (normalized) {
        patchedNodes[id] = normalized
      }
    }

    if (node.type === 'slab' || node.type === 'ceiling') {
      patchedNodes[id] = normalizeSurfaceHoleFields(patchedNodes[id] ?? node) as AnyNode
    }

    // Dormers originally rendered one inline parametric window. Promote that
    // default to a real hosted WindowNode so additional windows can use the
    // regular window tool and inspector without changing the old appearance.
    if (node.type === 'dormer') {
      const hasLegacyInlineWindow = !Array.isArray(
        (patchedNodes[id] as { children?: unknown }).children,
      )
      if (!hasLegacyInlineWindow) continue
      const parsed = DormerNodeSchema.safeParse({
        ...patchedNodes[id],
        children: getStringArray((patchedNodes[id] as { children?: unknown }).children),
      })
      if (!parsed.success) {
        console.warn(
          '[scene load] dormer window migration failed; keeping stored node',
          parsed.error,
        )
        continue
      }
      const dormer = parsed.data
      const children = getStringArray(dormer.children)
      const hasHostedWindow = children.some((childId) => patchedNodes[childId]?.type === 'window')
      if (!hasHostedWindow) {
        const baseWindowId = `window_${id.replace(/^dormer_/, '')}_default`
        let windowId = baseWindowId
        let suffix = 1
        while (patchedNodes[windowId]) {
          windowId = `${baseWindowId}_${suffix}`
          suffix += 1
        }
        const host = dormer.roofSegmentId ? patchedNodes[dormer.roofSegmentId] : undefined
        const hostSegment = host?.type === 'roof-segment' ? (host as RoofSegmentNode) : undefined
        const window = createDormerDefaultWindow(
          dormer,
          windowId,
          getDormerDefaultWindowFace(dormer, hostSegment),
        )
        patchedNodes[windowId] = window
        patchedNodes[id] = { ...dormer, children: [...children, window.id] }
      }
    }

    if (node.type === 'construction-dimension') {
      patchedNodes[id] = migrateConstructionDimension(node)
    }

    if (node.type === 'stair') {
      const normalized = normalizeStairNode(migrateStairSurfaceMaterials(node))
      if (normalized) {
        patchedNodes[id] = normalized
      }
      patchedNodes[id] = migrateStairSurfaceSlots(patchedNodes[id], mintedMaterials)
    }

    if (node.type === 'stair-segment') {
      const normalized = normalizeStairSegmentNode(node)
      if (normalized) {
        patchedNodes[id] = normalized
      }
    }

    if (node.type === 'wall') {
      patchedNodes[id] = migrateWallSurfaceMaterials(patchedNodes[id], mintedMaterials)
    }

    // Cabinet v2→v3: node-level `doorStyle` was dead (geometry reads only the
    // per-compartment `doorType`) and was removed from both cabinet schemas;
    // `handlePosition: 'edge'` behaved identically to 'auto' and was dropped
    // from the enum; the compartment stack became a discriminated union that
    // rejects a `cooktopLayout` mismatched to its gas/induction type (the old
    // loose schema ignored it).
    if (node.type === 'cabinet' || node.type === 'cabinet-module') {
      const { doorStyle: _doorStyle, ...rest } = node
      const next: Record<string, any> = rest
      if (next.handlePosition === 'edge') next.handlePosition = 'auto'
      if (Array.isArray(next.stack)) {
        next.stack = next.stack.map((compartment: any) => {
          if (!compartment || typeof compartment !== 'object') return compartment
          const layout = compartment.cooktopLayout
          if (typeof layout !== 'string') return compartment
          if (compartment.type === 'cooktop-gas' && !layout.startsWith('gas-')) {
            return { ...compartment, cooktopLayout: 'gas-4burner' }
          }
          if (compartment.type === 'cooktop-induction' && !layout.startsWith('induction-')) {
            return { ...compartment, cooktopLayout: 'induction-4zone' }
          }
          return compartment
        })
      }
      patchedNodes[id] = next
    }

    if (node.type === 'slab' || node.type === 'ceiling') {
      patchedNodes[id] = migrateSingleMaterialSlots(patchedNodes[id], ['surface'], mintedMaterials)
    }

    if (node.type === 'fence') {
      patchedNodes[id] = migrateSingleMaterialSlots(
        patchedNodes[id],
        ['posts', 'infill', 'base', 'rail'],
        mintedMaterials,
      )
    }

    if (node.type === 'column') {
      patchedNodes[id] = migrateSingleMaterialSlots(
        patchedNodes[id],
        ['shaft', 'base', 'capital', 'frame'],
        mintedMaterials,
      )
    }

    if (node.type === 'gutter') {
      patchedNodes[id] = migrateRenamedSlot(patchedNodes[id], 'surface', 'gutter')
      patchedNodes[id] = migrateSingleMaterialSlots(patchedNodes[id], ['gutter'], mintedMaterials)
    }

    if (node.type === 'downspout') {
      patchedNodes[id] = migrateSingleMaterialSlots(patchedNodes[id], ['surface'], mintedMaterials)
    }

    if (node.type === 'box-vent') {
      patchedNodes[id] = migrateRoleMaterialSlots(
        patchedNodes[id],
        ['base', 'top'],
        mintedMaterials,
      )
    }

    if (node.type === 'cupola') {
      patchedNodes[id] = migrateCupolaLouverSlot(patchedNodes[id])
      patchedNodes[id] = migrateRoleMaterialSlots(
        patchedNodes[id],
        ['base', 'body', 'roof', 'louvers'],
        mintedMaterials,
      )
    }

    if (node.type === 'eyebrow-vent') {
      patchedNodes[id] = migrateRoleMaterialSlots(
        patchedNodes[id],
        ['hood', 'front'],
        mintedMaterials,
      )
    }

    if (node.type === 'turbine-vent') {
      patchedNodes[id] = migrateRoleMaterialSlots(
        patchedNodes[id],
        ['base', 'head'],
        mintedMaterials,
      )
    }

    if (node.type === 'shelf') {
      const normalized = normalizeShelfNode(node)
      if (normalized) {
        patchedNodes[id] = normalized
      }
      patchedNodes[id] = migrateSingleMaterialSlots(
        patchedNodes[id],
        ['shelves', 'frame', 'back'],
        mintedMaterials,
      )
    }

    // Roof-segment hosting was added in this migration cycle (the same
    // pattern as shelf above). Older segments saved before the schema
    // gained `children` need the field initialised so
    // `createNode(chimney, segmentId)` finds an array to append to —
    // without this every "Add Element" click on the roof panel results
    // in an orphaned accessory (parented in scene state but never
    // appended to `seg.children`, so the renderer's recursive
    // `<NodeRenderer>` mount never sees it).
    if (node.type === 'roof-segment' && !Array.isArray((node as { children?: unknown }).children)) {
      patchedNodes[id] = { ...node, children: [] } as AnyNode
    }

    // Roof-hosted wall children (door / window / item) originally stored
    // SEGMENT-LOCAL positions with the face yaw in rotation[1]; the
    // format moved to explicit `roofFace` + FACE-LOCAL coords so the
    // renderer's face frame can track segment edits live. Convert in
    // place: face from the old cardinal yaw, u/v from the outer-plane
    // projection, z re-based from the outer plane to the wall mid-plane.
    if (
      (node.type === 'door' || node.type === 'window' || node.type === 'item') &&
      typeof (node as { roofSegmentId?: unknown }).roofSegmentId === 'string' &&
      (node as { roofFace?: unknown }).roofFace === undefined
    ) {
      const current = patchedNodes[id] as AnyNode & {
        roofSegmentId: string
        position: [number, number, number]
        rotation: [number, number, number]
      }
      const segment = patchedNodes[current.roofSegmentId] as
        | (AnyNode & { wallThickness?: number })
        | undefined
      if (segment?.type === 'roof-segment') {
        const tau = Math.PI * 2
        const yaw = (((current.rotation?.[1] ?? 0) % tau) + tau) % tau
        const eps = 1e-3
        const face =
          yaw < eps || tau - yaw < eps
            ? ('front' as const)
            : Math.abs(yaw - Math.PI) < eps
              ? ('back' as const)
              : Math.abs(yaw - Math.PI / 2) < eps
                ? ('right' as const)
                : Math.abs(yaw - (3 * Math.PI) / 2) < eps
                  ? ('left' as const)
                  : null
        if (face) {
          const { u, v, dist } = segmentPointToRoofWallFace(
            segment as never,
            face,
            current.position,
          )
          patchedNodes[id] = {
            ...current,
            roofFace: face,
            position: [u, v, dist + (segment.wallThickness ?? 0.1) / 2],
            rotation: [0, 0, 0],
          } as AnyNode
        }
      }
    }

    if (node.type === 'roof') {
      patchedNodes[id] = migrateRoofSurfaceMaterials(patchedNodes[id])
    }

    // Level children normalization.
    // Pre-0.9.1 JSONs may carry child IDs that no longer exist in the node
    // map (e.g. elevator IDs that lived under a level before the elevator
    // parent migration moved them up to building). If those dangling IDs are
    // left in place, collectReachableNodeIds marks the level as having
    // reachable children that don't exist, which corrupts the scene graph
    // traversal and leaves the LevelNode in a broken state — making floors
    // impossible to drag or delete after import.
    // We intentionally do NOT filter by type prefix here; being permissive
    // about which types are allowed as children prevents data loss when new
    // child types are added to the schema in the future.
    if (node.type === 'level') {
      const validChildren: string[] = []
      for (const childId of Array.isArray(node.children) ? node.children : []) {
        yield
        if (typeof childId !== 'string') continue
        const exists = Boolean(patchedNodes[childId])
        if (!exists) {
          console.warn(
            '[migrateNodes] level',
            id,
            'references missing child',
            childId,
            '— dropping',
          )
        }
        if (exists) validChildren.push(childId)
      }
      const levelNumber = getFiniteNumber(node.level, 0)
      patchedNodes[id] = {
        ...node,
        baseElevation: normalizeLevelBaseElevation(node.baseElevation),
        level: levelNumber,
        children: validChildren,
      }
    }
    // These kinds are not all schema-parsed on load, so defaults must also
    // reach saved hosts that predate their children field.
    if (
      ['shelf', 'cabinet', 'cabinet-module', 'block', 'item', 'column'].includes(node.type) &&
      patchedNodes[id].children === undefined
    ) {
      patchedNodes[id] = { ...patchedNodes[id], children: [] }
    }
  }

  // Pass 2: elevator migration.
  // migrateElevatorParent mutates the parent level's children array (removes
  // the elevator ID from it). Running this after Pass 1 guarantees that the
  // level normalization above has already seen a clean children list — if we
  // ran elevator migration inside Pass 1, the order of Object.entries
  // iteration would be non-deterministic: processing an elevator before its
  // parent level would mutate the level's children mid-iteration, potentially
  // causing the level branch above to see a stale node reference.
  for (const id of Object.keys(patchedNodes)) {
    yield
    const node = patchedNodes[id]
    if (node.type !== 'elevator' || currentNative.has(id)) continue
    const parentMigrated = migrateElevatorParent(id, node, patchedNodes)
    const normalized = normalizeElevatorNode(parentMigrated)
    if (normalized) {
      patchedNodes[id] = normalized
    }
  }

  const walls = yield* migrateLegacyWallAssembliesSteps(patchedNodes)
  yield
  // A current stored graph can still need tree repair. Its storey ordinals,
  // optional heights and authored openings already have their current meaning.
  // Unversioned detached snapshots can still identify the current wall
  // model by its explicit join rows. These walls already use storey planes.
  const currentStoreys =
    currentVersions ||
    (!versions &&
      Object.values(nodes).some(
        (node) => typeof spatialOwner(node, 'storey')?.height === 'number',
      ) &&
      [...currentNative].some(
        (id) =>
          Array.isArray(nodes[id]?.links) &&
          elementBaseKind(nodes[id].type, profile?.kinds)?.traits.includes('joins'),
      ))
  const vertical = currentStoreys ? walls : yield* migrateVerticalSceneNodes.steps(walls.nodes)
  yield
  const rooms = yield* migrateRoomZones.steps(vertical.nodes)
  yield
  const ceilings = yield* migrateCeilingRoomLinks.steps(rooms.nodes)
  yield
  const legacyOpeningsPrepared =
    currentVersions ||
    (Object.values(ceilings.nodes).some((value) => {
      const node = value as AnyNode
      return isNativeSlab(node) && node.autoFromWalls && !node.plateRole
    }) &&
      Object.values(ceilings.nodes).some((value) => {
        const node = value as AnyNode
        return node.type === 'stair' || node.type === 'elevator'
      }))
  yield
  const openings = currentVersions
    ? ceilings.nodes
    : materializeLegacyAutoOpenings(ceilings.nodes, true)
  yield
  const plates = yield* migrateFloorPlates.steps(openings)
  yield
  const slots = yield* migrateSlabSlots.steps(plates.nodes)
  // M1 before M2: bands move onto geometric faces, then become paint regions.
  yield
  const wallFaces = yield* migrateWallFaceKeys.steps(slots.nodes)
  yield
  const bands = yield* migrateWallFaceBands.steps(wallFaces.nodes)
  yield
  const structure = yield* reconcileStructureOnLoad.steps(bands.nodes, vertical.nodes, {
    legacyOpeningsPrepared,
  })
  yield
  const result = (yield* materializeNodeDefaultsSteps(
    structure.nodes,
    undefined,
    historicalDefaults,
  )).nodes as Record<string, AnyNode>
  // Historical object parsers strip the shared fields when rebuilding a plate.
  // Retain the healed occurrence and apply the structural changes over it.
  for (const id of currentNative) {
    yield
    const repaired = result[id]
    if (repaired && !isNativeConstruction(repaired))
      result[id] = { ...(healed[id] as AnyNode), ...repaired } as AnyNode
  }
  for (const [id, type] of historicalServices) {
    yield
    const repaired = result[id]
    if (repaired) result[id] = { ...repaired, type } as AnyNode
  }
  for (const [id, type] of general) {
    const repaired = result[id]
    if (repaired) result[id] = { ...repaired, type } as AnyNode
  }
  return {
    nodes: result,
    mintedMaterials,
  }
}

export function getNodeChildIds(node: AnyNode): AnyNodeId[] {
  if (!('children' in node && Array.isArray(node.children))) {
    return []
  }

  return (node.children as unknown[])
    .map((child) => {
      if (typeof child === 'string') return child
      if (child && typeof child === 'object' && 'id' in child && typeof child.id === 'string') {
        return child.id
      }
      return null
    })
    .filter((id): id is AnyNodeId => typeof id === 'string')
}

export function normalizeRootNodeIds(
  nodes: Record<AnyNodeId, AnyNode>,
  rootNodeIds: AnyNodeId[],
): AnyNodeId[] {
  return normalizeSceneRoots(nodes, rootNodeIds)
}

export function collectReachableNodeIds(
  nodes: Record<AnyNodeId, AnyNode>,
  rootNodeIds: AnyNodeId[],
): Set<AnyNodeId> {
  return finishSteps(reachableNodeSteps(nodes, rootNodeIds))
}
export function* reachableNodeSteps(
  nodes: Record<AnyNodeId, AnyNode>,
  rootNodeIds: AnyNodeId[],
): Generator<void, Set<AnyNodeId>> {
  const reachable = new Set<AnyNodeId>()
  const stack = [...rootNodeIds]
  const childIdsByParentId = new Map<AnyNodeId, AnyNodeId[]>()

  for (const key in nodes) {
    yield
    const node = nodes[key as AnyNodeId]!
    if (!node.parentId) continue
    const parentId = node.parentId as AnyNodeId
    const children = childIdsByParentId.get(parentId) ?? []
    children.push(node.id as AnyNodeId)
    childIdsByParentId.set(parentId, children)
  }

  while (stack.length > 0) {
    yield
    const id = stack.pop()
    if (!id || reachable.has(id)) continue

    const node = nodes[id]
    if (!node) continue

    reachable.add(id)
    if ('children' in node && Array.isArray(node.children))
      for (const child of node.children as unknown[]) {
        yield
        const key = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
        if (typeof key === 'string') stack.push(key as AnyNodeId)
      }
    for (const child of childIdsByParentId.get(id) ?? []) {
      yield
      stack.push(child)
    }
  }

  return reachable
}
