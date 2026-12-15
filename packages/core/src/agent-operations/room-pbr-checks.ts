import { isOutdoorRoom, roomUseOfName } from '../building/room-use'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import {
  getCatalogMaterialById,
  getLibraryMaterialIdFromRef,
  getSceneMaterialIdFromRef,
  isCommunityMaterialId,
  parseMaterialColor,
  parseMaterialRef,
} from '../material-library'
import type { AnyNode, AnyNodeId, ItemNode, SceneMaterial, ZoneNode } from '../schema'
import { getLevelElevations } from '../services/storey'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import { pointInPolygon, type Vec2 } from './plan-geometry'
import { roomWallFaces } from './room-faces'
import { type RoomReading, readRooms } from './room-readings'
import { queryNodes } from './scene-queries'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

/**
 * Physics- and schema-grounded PBR / lighting scene checks, registered into `verify_scene`
 * alongside `room-checks.ts`.
 *
 * Design rules (aligned with `room-checks.ts` & Filament / Frostbite PBR laws):
 * - Zero scene-specific heuristics or hardcoded project names.
 * - Unknown / opaque external refs (`library:mtl_*`, missing `materials` table) fire nothing.
 * - Never duplicates `room-checks.ts` codes (skips `floor.atDefault === true` because
 *   `rooms_floors_default` already owns unset floors).
 */

export const PBR_CHECK_CODES = [
  'room_floor_flat_material',
  'room_wall_material_unset',
  'structure_slots_unset',
  'script_unbound_slots',
  'script_all_flat_materials',
  'script_textile_missing_sheen',
  'script_interior_glass_hijack',
  'room_no_active_light',
  'room_blind_no_light',
  'material_unphysical_pbr',
  'roof_material_flat_or_unset',
  'procedural_item_all_flat',
  'scene_envelope_all_flat',
  'site_terrain_unshaped',
] as const

export type PbrCheckCode = (typeof PBR_CHECK_CODES)[number]

export type PbrCheckIssue = {
  type: PbrCheckCode
  severity: 'warning' | 'info'
  message: string
  nodeIds: string[]
  details?: Record<string, unknown>
}

export type MaterialClassification =
  | { kind: 'textured'; ref: string }
  | {
      kind: 'flat'
      ref: string
      source: 'scene' | 'preset'
      color?: string
      roughness?: number
      metalness?: number
      opacity?: number
      transparent?: boolean
    }
  | { kind: 'unknown'; ref: string }

type RawNode = Record<string, any>

// --- Physical PBR constants (Filament / Frostbite / LearnOpenGL) ---
const LINEAR_LUM_MAX_DIELECTRIC = 0.9
const LINEAR_LUM_MIN_DIELECTRIC = 0.015
const SEMI_METAL_MIN = 0.28
const SEMI_METAL_MAX = 0.78
const PLASTIC_ROUGHNESS_MIN = 0.25
const PLASTIC_ROUGHNESS_MAX = 0.55

const HABITABLE_ROOM_USES = new Set([
  'living',
  'dining',
  'kitchen',
  'bedroom',
  'office',
  'bathroom',
  'garage',
  'laundry',
])

const WORDS_SHOWN = 6
const listed = (names: readonly string[]) =>
  names.length <= WORDS_SHOWN
    ? names.join(', ')
    : `${names.slice(0, WORDS_SHOWN).join(', ')} and ${names.length - WORDS_SHOWN} more`

function hexToSrgb01(hex: string | undefined): [number, number, number] | null {
  if (typeof hex !== 'string') return null
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = Number.parseInt(m[1]!, 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** Linear Rec.709 luminance (physical reflectance energy). */
export function linearLuminance(hex: string | undefined): number | null {
  const srgb = hexToSrgb01(hex)
  if (!srgb) return null
  return (
    0.2126 * srgbToLinear(srgb[0]) + 0.7152 * srgbToLinear(srgb[1]) + 0.0722 * srgbToLinear(srgb[2])
  )
}

/**
 * Mirrors viewer `hasCustomGlassStyle`: returns true when a glass material carries an explicit
 * tint, opacity, frost or metallic finish rather than default clear window glass (`#87ceeb`).
 */
export function passesViewerCustomGlassStyle(props: {
  color?: string
  opacity?: number
  roughness?: number
  metalness?: number
}): boolean {
  const lum = linearLuminance(props.color) ?? 1
  return (
    lum < 0.45 ||
    (props.opacity ?? 0.3) > 0.45 ||
    (props.roughness ?? 0.1) > 0.25 ||
    (props.metalness ?? 0) > 0.15
  )
}

function sceneMaterialHasMaps(mat: SceneMaterial | RawNode): boolean {
  const inner = (mat as RawNode)?.material ?? mat
  if (!inner || typeof inner !== 'object') return false
  if (inner.texture && (inner.texture.url || inner.texture.normalMap || inner.texture.bumpMap)) {
    return true
  }
  if (inner.maps && typeof inner.maps === 'object') {
    return Object.values(inner.maps).some((v) => typeof v === 'string' && v.length > 0)
  }
  return false
}

type InlineMaterialInfo = {
  color?: string
  roughness?: number
  metalness?: number
  opacity?: number
  transparent?: boolean
  hasMaps: boolean
}

function extractInlineMaterial(value: unknown): InlineMaterialInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as RawNode
  const inner =
    raw.material && typeof raw.material === 'object' && !Array.isArray(raw.material)
      ? raw.material
      : raw
  const props = inner?.properties
  const hasMaps = sceneMaterialHasMaps(inner)
  const hasProps = Boolean(props && typeof props === 'object' && !Array.isArray(props))
  if (!hasProps && !hasMaps) return null
  return {
    color: typeof props?.color === 'string' ? props.color : undefined,
    roughness: typeof props?.roughness === 'number' ? props.roughness : undefined,
    metalness: typeof props?.metalness === 'number' ? props.metalness : undefined,
    opacity: typeof props?.opacity === 'number' ? props.opacity : undefined,
    transparent: props?.transparent === true,
    hasMaps,
  }
}

function classifyMaterialValue(
  value: unknown,
  materials?: Readonly<Record<string, SceneMaterial>>,
): MaterialClassification | null {
  if (typeof value === 'string' && value.length > 0) {
    return classifyMaterialRef(value, materials)
  }
  const inline = extractInlineMaterial(value)
  if (!inline) return null
  if (inline.hasMaps) return { kind: 'textured', ref: 'inline:textured' }
  return {
    kind: 'flat',
    ref: `inline:${inline.color ?? 'flat'}`,
    source: 'scene',
    color: inline.color,
    roughness: inline.roughness,
    metalness: inline.metalness,
    opacity: inline.opacity,
    transparent: inline.transparent,
  }
}

export function classifyMaterialRef(
  ref: string | undefined,
  materials?: Readonly<Record<string, SceneMaterial>>,
): MaterialClassification {
  if (!ref || typeof ref !== 'string') return { kind: 'unknown', ref: '' }
  const parsed = parseMaterialRef(ref.includes(':') ? ref : `library:${ref}`)
  if (!parsed) return { kind: 'unknown', ref }

  if (parsed.kind === 'library') {
    if (isCommunityMaterialId(parsed.id)) {
      return { kind: 'textured', ref }
    }
    const entry = getCatalogMaterialById(parsed.id)
    if (!entry) return { kind: 'unknown', ref }
    const maps = entry.preset?.maps ?? {}
    const hasMaps = Object.values(maps).some((v) => typeof v === 'string' && v.length > 0)
    if (hasMaps) return { kind: 'textured', ref }
    const mp = entry.preset?.mapProperties
    return {
      kind: 'flat',
      ref,
      source: 'preset',
      color: mp?.color ?? entry.previewColor,
      roughness: mp?.roughness,
      metalness: mp?.metalness,
      opacity: mp?.opacity,
      transparent: mp?.transparent,
    }
  }

  if (parsed.kind === 'scene') {
    const mat = materials?.[parsed.id]
    if (!mat) return { kind: 'unknown', ref }
    if (sceneMaterialHasMaps(mat)) return { kind: 'textured', ref }
    const props = (mat as RawNode)?.material?.properties ?? {}
    return {
      kind: 'flat',
      ref,
      source: 'scene',
      color: props.color,
      roughness: props.roughness,
      metalness: props.metalness,
      opacity: props.opacity,
      transparent: props.transparent,
    }
  }

  return { kind: 'unknown', ref }
}

function queryIdSet(nodes: Record<string, RawNode>, type: AnyNode['type']): Set<string> {
  return new Set(queryNodes(nodes as SceneNodes, { type }).map((n) => n.id))
}

function queryNodeMap(nodes: Record<string, RawNode>, type: AnyNode['type']): Map<string, RawNode> {
  return new Map((queryNodes(nodes as SceneNodes, { type }) as RawNode[]).map((n) => [n.id, n]))
}

function resolveNodeLevelId(
  nodes: Record<string, RawNode>,
  node: RawNode,
  levelIds: ReadonlySet<string> = queryIdSet(nodes, 'level'),
): string | null {
  let cur: RawNode | undefined = node
  for (let i = 0; i < 8 && cur; i++) {
    if (levelIds.has(cur.id)) return cur.id
    cur = cur.parentId ? nodes[cur.parentId] : undefined
  }
  return null
}

function resolveNodePositionXZ(
  nodes: Record<string, RawNode>,
  node: RawNode,
  wallsById: ReadonlyMap<string, RawNode> = queryNodeMap(nodes, 'wall'),
): Vec2 | null {
  if (!Array.isArray(node.position) || node.position.length < 3) return null
  const x = Number(node.position[0])
  const z = Number(node.position[2])
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null

  const parent = node.parentId ? wallsById.get(node.parentId) : undefined
  if (parent && Array.isArray(parent.start) && Array.isArray(parent.end)) {
    const dx = parent.end[0] - parent.start[0]
    const dz = parent.end[1] - parent.start[1]
    const len = Math.hypot(dx, dz) || 1
    const t = typeof node.wallT === 'number' ? node.wallT : x / len
    return [parent.start[0] + dx * t, parent.start[1] + dz * t]
  }
  return [x, z]
}

function resolveNodeBuildingId(
  nodes: Record<string, RawNode>,
  node: RawNode,
  buildingIds: ReadonlySet<string> = queryIdSet(nodes, 'building'),
): string | null {
  let cur: RawNode | undefined = node
  for (let i = 0; i < 8 && cur; i++) {
    if (buildingIds.has(cur.id)) return cur.id
    cur = cur.parentId ? nodes[cur.parentId] : undefined
  }
  return null
}

function pointToSegmentDist(p: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0]
  const vz = b[1] - a[1]
  const len2 = vx * vx + vz * vz
  if (len2 < 1e-10) return Math.hypot(p[0] - a[0], p[1] - a[1])
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vz) / len2))
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vz))
}

function pointToPolygonBoundaryDist(p: Vec2, poly: readonly Vec2[]): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    const d = pointToSegmentDist(p, a, b)
    if (d < best) best = d
  }
  return best
}

function findContainingIndoorRoom(
  nodes: Record<string, RawNode>,
  rooms: readonly RoomReading[],
  node: RawNode,
  elevations: ReturnType<typeof getLevelElevations>,
  levelIds: ReadonlySet<string>,
  buildingIds: ReadonlySet<string>,
  wallsById: ReadonlyMap<string, RawNode>,
): RoomReading | null {
  const levelId = resolveNodeLevelId(nodes, node, levelIds)
  const buildingId = resolveNodeBuildingId(nodes, node, buildingIds)
  const xz = resolveNodePositionXZ(nodes, node, wallsById)

  for (const room of rooms) {
    if (!room.indoor) continue
    if (levelId && room.levelId !== levelId) continue
    if (room.pieces.some((p) => p.id === node.id)) return room
  }

  if (!xz) return null

  if (levelId) {
    for (const room of rooms) {
      if (!room.indoor || room.levelId !== levelId) continue
      const zone = nodes[room.id]
      if (
        Array.isArray(zone?.polygon) &&
        zone.polygon.length >= 3 &&
        pointInPolygon(xz, zone.polygon)
      ) {
        return room
      }
    }
    return null
  }

  // Transversal items (multi-floor shafts, staircases, atriums) are parented to `building`
  // rather than a single level: filter by vertical Y overlap against each level's elevation band
  // so exterior under-building viaducts or cliff piers never falsely match upper indoor rooms.
  if (buildingId || node.transversal) {
    const posY = Array.isArray(node.position) ? Number(node.position[1]) : Number.NaN
    const dimH =
      typeof node.asset?.dimensions?.[1] === 'number'
        ? node.asset.dimensions[1] * (Number(node.scale?.[1]) || 1)
        : 0
    const hasVerticalSpan = Number.isFinite(posY)
    const itemBottomY = posY
    const itemTopY = posY + Math.max(dimH, 0.2)

    for (const room of rooms) {
      if (!room.indoor) continue
      const levelNode = nodes[room.levelId]
      if (buildingId && levelNode?.parentId && levelNode.parentId !== buildingId) continue
      const elev = elevations.get(room.levelId)
      if (hasVerticalSpan && elev) {
        const levelBottom = elev.baseY - 0.1
        const levelTop = elev.baseY + elev.height + 0.1
        if (itemTopY < levelBottom || itemBottomY > levelTop) continue
      }
      const zone = nodes[room.id]
      if (
        Array.isArray(zone?.polygon) &&
        zone.polygon.length >= 3 &&
        pointInPolygon(xz, zone.polygon)
      ) {
        return room
      }
    }
  }
  return null
}

function isActiveProceduralLightNode(node: RawNode): boolean {
  if (!node || node.visible === false) return false
  const recipe = typeof node.recipe === 'string' ? node.recipe : node.recipe?.name
  return /sconce|light|lamp|pendant|chandelier/i.test(`${recipe ?? ''} ${node.name ?? ''}`)
}

function isActiveItemLightNode(node: RawNode): boolean {
  if (!node || node.visible === false) return false
  const fx = node.asset?.interactive?.effects
  if (Array.isArray(fx) && fx.some((e: any) => e?.kind === 'light')) return true
  const mLights = node.source?.kind === 'script' ? node.source?.manifest?.lights : null
  if (Array.isArray(mLights) && mLights.length > 0) return true
  return false
}

function roomHasExteriorOpening(
  nodes: Record<string, RawNode>,
  room: RoomReading,
  levelIndoorZones: readonly Vec2[][],
  skylights: readonly RawNode[],
  openings: readonly RawNode[],
  levelIds: ReadonlySet<string>,
  wallsById: ReadonlyMap<string, RawNode>,
): boolean {
  const zone = nodes[room.id]
  const poly: Vec2[] | null =
    Array.isArray(zone?.polygon) && zone.polygon.length >= 3 ? zone.polygon : null
  const wallIds = new Set<string>(Array.isArray(zone?.boundaryWallIds) ? zone.boundaryWallIds : [])

  for (const n of skylights) {
    if (!n || n.visible === false) continue
    const xz = resolveNodePositionXZ(nodes, n, wallsById)
    if (xz && poly && pointInPolygon(xz, poly)) return true
  }

  for (const n of openings) {
    if (!n || n.visible === false) continue
    if (resolveNodeLevelId(nodes, n, levelIds) !== room.levelId) continue

    const wall = n.parentId ? wallsById.get(n.parentId) : undefined
    if (!wall) continue

    const openingXZ = resolveNodePositionXZ(nodes, n, wallsById)
    const wallReach = Math.max(Number(wall.thickness ?? 0.25) + 0.35, 0.55)

    const touchesRoom =
      (wallIds.size > 0 && wallIds.has(wall.id)) ||
      Boolean(
        openingXZ &&
          poly &&
          (pointInPolygon(openingXZ, poly) ||
            pointToPolygonBoundaryDist(openingXZ, poly) <= wallReach),
      )
    if (!touchesRoom) continue

    const explicitExterior = wall.frontSide === 'exterior' || wall.backSide === 'exterior'
    let touchingZoneCount = 0
    if (explicitExterior || !openingXZ) return true
    for (const polygon of levelIndoorZones) {
      if (
        pointInPolygon(openingXZ, polygon) ||
        pointToPolygonBoundaryDist(openingXZ, polygon) <= wallReach
      ) {
        if (++touchingZoneCount > 1) break
      }
    }
    if (touchingZoneCount <= 1) return true
  }
  return false
}

function nodeHasAnyFinish(node: RawNode): boolean {
  if (
    node.slots &&
    typeof node.slots === 'object' &&
    Object.values(node.slots).some((v) => typeof v === 'string' && v.length > 0)
  ) {
    return true
  }
  if (typeof node.materialPreset === 'string' && node.materialPreset.length > 0) return true
  if (node.material && typeof node.material === 'object' && Object.keys(node.material).length > 0)
    return true
  if (typeof node.topMaterialPreset === 'string' && node.topMaterialPreset.length > 0) return true
  if (typeof node.roofMaterialPreset === 'string' && node.roofMaterialPreset.length > 0) return true
  return false
}

/** Check 1: Indoor rooms whose explicit floor finish is a flat mapless color material (ref or inline). */
export function roomFloorFlatMaterialIssue(
  rooms: readonly RoomReading[],
  materials?: Readonly<Record<string, SceneMaterial>>,
  nodes?: Record<string, RawNode>,
): PbrCheckIssue | null {
  const flatRooms: { id: string; name: string; ref: string }[] = []
  for (const room of rooms) {
    if (!room.indoor) continue
    if (!room.floor.atDefault) {
      const ref = room.floor.fact?.ref
      if (ref) {
        const cls = classifyMaterialRef(ref, materials)
        if (cls.kind === 'flat') {
          flatRooms.push({ id: room.id, name: room.name, ref })
          continue
        }
      }
    }
    const floor = nodes?.[room.id]?.floor
    if (!floor || floor.script) continue
    const regions: RawNode[] = Array.isArray(floor.regions) ? floor.regions : []
    const regionClasses: MaterialClassification[] = regions
      .map((r: RawNode) => classifyMaterialValue(r?.finish, materials))
      .filter((c): c is MaterialClassification => c !== null)
    if (
      regionClasses.some(
        (c: MaterialClassification) => c.kind === 'textured' || c.kind === 'unknown',
      )
    )
      continue

    const finishCls =
      typeof floor.finish === 'string' ? null : classifyMaterialValue(floor.finish, materials)
    if (finishCls?.kind === 'flat' && !finishCls.transparent) {
      flatRooms.push({ id: room.id, name: room.name, ref: finishCls.ref })
      continue
    }
    if (
      !floor.finish &&
      regionClasses.length > 0 &&
      regionClasses.every((c: MaterialClassification) => c.kind === 'flat' && !c.transparent)
    ) {
      flatRooms.push({ id: room.id, name: room.name, ref: regionClasses[0]!.ref })
    }
  }
  if (flatRooms.length === 0) return null
  return {
    type: 'room_floor_flat_material',
    severity: 'warning',
    nodeIds: flatRooms.map((r) => r.id),
    message: `Flat mapless floor material on ${listed(flatRooms.map((r) => `${r.name} (${r.ref})`))} (${flatRooms.length} room${flatRooms.length === 1 ? '' : 's'}). Large floors carry dominant GI bounce and grazing specular cues; assign a textured library:* material instead of a solid-color material.`,
    details: { rooms: flatRooms },
  }
}

// A room may share the storey's slab (hasFloor: false) and be absent from readRooms.
function accommodationWallIssue(nodes: SceneNodes): PbrCheckIssue | null {
  const rooms = queryNodes<ZoneNode>(nodes, { type: 'zone' }).filter((zone) => {
    if (
      zone.visible === false ||
      zone.spaceRole !== 'room' ||
      zone.enclosureStatus !== 'enclosed' ||
      zone.roomType ||
      isOutdoorRoom(zone) ||
      roomUseOfName(zone.name ?? '') !== 'bedroom' ||
      /\balcove\b/i.test(zone.name) ||
      (typeof zone.wallMaterial === 'string' && zone.wallMaterial.trim())
    )
      return false
    if (!zone.wallOverrides?.length) return true
    const faces = roomWallFaces(nodes, zone)
    return (
      !faces.length ||
      faces.some(
        ({ wallId, face }) =>
          !zone.wallOverrides?.some(
            (o) => o.wallId === wallId && o.face === face && o.finish?.trim(),
          ),
      )
    )
  })
  if (!rooms.length) return null
  return {
    type: 'room_wall_material_unset',
    severity: 'warning',
    nodeIds: rooms.map((room) => room.id),
    message: `Missing room-level wall finishes in ${rooms.length} enclosed accommodation room${rooms.length === 1 ? '' : 's'} (${listed(rooms.map((r) => r.name))}). Check the underlying wall faces and set Zone.wallMaterial or finish each interior face with wallOverrides.`,
    details: { rooms: rooms.map(({ id, name }) => ({ id, name })) },
  }
}

/** Check 2: Structural columns and standalone non-base slabs with unset finish slots. */
export function structureSlotsUnsetIssue(nodes: Record<string, RawNode>): PbrCheckIssue | null {
  const unsetColumns: RawNode[] = []
  const unsetSlabs: RawNode[] = []

  for (const node of queryNodes(nodes as SceneNodes, { type: 'column' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    if (!nodeHasAnyFinish(node)) unsetColumns.push(node)
  }
  for (const node of queryNodes(nodes as SceneNodes, { type: 'slab' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    if (node.plateRole === 'base' || node.autoFromWalls === true) continue
    if (!nodeHasAnyFinish(node)) unsetSlabs.push(node)
  }

  const all = [...unsetColumns, ...unsetSlabs]
  if (all.length === 0) return null

  const parts: string[] = []
  if (unsetColumns.length)
    parts.push(`${unsetColumns.length} column${unsetColumns.length === 1 ? '' : 's'}`)
  if (unsetSlabs.length)
    parts.push(`${unsetSlabs.length} architectural slab${unsetSlabs.length === 1 ? '' : 's'}`)

  return {
    type: 'structure_slots_unset',
    severity: 'warning',
    nodeIds: all.map((n) => n.id),
    message: `Structural geometry with unset finish slots: ${parts.join(' and ')} (${listed(all.map((n) => n.name || n.id))}). Bind slots (e.g. library:concrete-plate / library:wood-*) so columns and terraces do not fall back to untextured default grey.`,
    details: {
      columns: unsetColumns.length,
      slabs: unsetSlabs.length,
    },
  }
}

/** Check 3: Compiled script items with unbound non-emissive manifest slots. */
export function scriptUnboundSlotsIssue(nodes: Record<string, RawNode>): PbrCheckIssue | null {
  const offending: { id: string; name: string; missingSlots: string[] }[] = []

  for (const node of queryNodes(nodes as SceneNodes, { type: 'item' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    if (node.source?.kind !== 'script') continue
    const manifestSlots = node.source?.manifest?.slots
    if (!Array.isArray(manifestSlots) || manifestSlots.length === 0) continue

    const bound = node.slots ?? {}
    const missing: string[] = []
    for (const s of manifestSlots) {
      if (!s || typeof s !== 'object') continue
      if (s.emissive === true) continue
      const key = typeof s.id === 'string' ? s.id : typeof s.name === 'string' ? s.name : null
      if (!key) continue
      if (!bound[key]) missing.push(key)
    }
    if (missing.length > 0) {
      offending.push({ id: node.id, name: node.name || node.id, missingSlots: missing })
    }
  }

  if (offending.length === 0) return null
  return {
    type: 'script_unbound_slots',
    severity: 'warning',
    nodeIds: offending.map((o) => o.id),
    message: `Authored script items with unbound non-emissive material slots: ${listed(offending.map((o) => `${o.name} [${o.missingSlots.join(', ')}]`))} (${offending.length} item${offending.length === 1 ? '' : 's'}). Unbound slots render with hardcoded flat RGB; bind them via paint to library:* or PBR materials.`,
    details: { items: offending },
  }
}

const TEXTILE =
  /\b(?:textiles?|fabrics?|velvets?|drapes?|drapery|draperies|curtains?(?! (?:walls?|rods?|rails?|tracks?)\b)|rugs?|carpets?|upholstery|upholstered|silks?|damasks?|wool)\b/i
const words = (label: string) => label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\d-]+/g, ' ')

function textileSheenIssue(
  nodes: SceneNodes,
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const slots: { id: string; slot: string; ref: string; missing: string[] }[] = []
  for (const item of queryNodes<ItemNode>(nodes, { type: 'item' })) {
    if (item.visible === false || !item.source) continue
    const bindings = Object.entries(item.slots ?? {})
    const name = words(item.name ?? item.asset?.name ?? '')
    const textileItem = bindings.length === 1 && TEXTILE.test(name)
    for (const [slot, ref] of bindings) {
      if (typeof ref !== 'string') continue
      const hints = item.source.manifest?.slots
      const hint = Array.isArray(hints) ? hints.find((s) => s?.id === slot) : undefined
      if (hint?.emissive) continue
      const sceneId = getSceneMaterialIdFromRef(ref)
      const libraryId = getLibraryMaterialIdFromRef(ref)
      const scene = sceneId ? materials?.[sceneId] : undefined
      const library =
        libraryId && !isCommunityMaterialId(libraryId)
          ? getCatalogMaterialById(libraryId)
          : undefined
      if (!scene && !library && !parseMaterialColor(ref)) continue
      const props = scene?.material?.properties ?? library?.preset.mapProperties
      const role = words(`${slot} ${hint?.label ?? ''}`)
      const materialName = words(scene?.name ?? library?.label ?? '')
      if (/\bpaper\b/i.test(role) || /\bleather\b/i.test(materialName)) continue
      if (!textileItem && !TEXTILE.test(role) && !TEXTILE.test(materialName)) continue
      const missing: string[] = []
      const { sheen, sheenRoughness, sheenColor } = props ?? {}
      if (!(typeof sheen === 'number' && sheen > 0 && sheen <= 1)) missing.push('sheen')
      if (!(typeof sheenRoughness === 'number' && sheenRoughness >= 0 && sheenRoughness <= 1))
        missing.push('sheenRoughness')
      if (typeof sheenColor !== 'string' || /^(?:black|#000(?:000)?)?$/i.test(sheenColor.trim()))
        missing.push('sheenColor')
      if (missing.length) slots.push({ id: item.id, slot, ref, missing })
    }
  }
  if (!slots.length) return null
  return {
    type: 'script_textile_missing_sheen',
    severity: 'warning',
    nodeIds: [...new Set(slots.map((s) => s.id))],
    message: `Missing or ineffective sheen on ${slots.length} textile slots including ${listed(slots.map((s) => `${s.id}.${s.slot} [${s.missing.join(', ')}]`))}. Set positive sheen, sheenRoughness in [0, 1] and a non-black sheenColor.`,
    details: { slots },
  }
}

/** Check 4: Multi-slot authored script items bound exclusively to flat mapless materials. */
export function scriptAllFlatMaterialsIssue(
  nodes: Record<string, RawNode>,
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const offending: { id: string; name: string; slotCount: number }[] = []

  for (const node of queryNodes(nodes as SceneNodes, { type: 'item' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    if (node.source?.kind !== 'script') continue
    const boundEntries = Object.entries<string>(node.slots ?? {}).filter(
      ([, v]) => typeof v === 'string' && v.length > 0,
    )
    if (boundEntries.length < 2) continue

    const opaqueSlots = boundEntries.filter(([slotKey, ref]) => {
      if (/glass|lens|glazing/i.test(slotKey)) return false
      const cls = classifyMaterialRef(ref, materials)
      return !(cls.kind === 'flat' && cls.transparent === true)
    })
    if (opaqueSlots.length < 2) continue

    const classifications = opaqueSlots.map(([, ref]) => classifyMaterialRef(ref, materials))
    if (classifications.some((c) => c.kind === 'unknown')) continue
    if (classifications.every((c) => c.kind === 'flat')) {
      offending.push({ id: node.id, name: node.name || node.id, slotCount: opaqueSlots.length })
    }
  }

  if (offending.length === 0) return null
  return {
    type: 'script_all_flat_materials',
    severity: 'warning',
    nodeIds: offending.map((o) => o.id),
    message: `Multi-slot authored items using only flat mapless materials (0 textured PBR slots): ${listed(offending.map((o) => `${o.name} (${o.slotCount} flat slots)`))} (${offending.length} item${offending.length === 1 ? '' : 's'}). Bind key surfaces (wood, leather, fabric, stone, brushed metal) to textured library:* materials.`,
    details: { items: offending },
  }
}

/** Check 5: Interior item glass slots left at untuned default clear facade glass (`/glass/i`). */
export function scriptInteriorGlassHijackIssue(
  nodes: Record<string, RawNode>,
  rooms: readonly RoomReading[],
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const offending: { id: string; name: string; room: string; slot: string; ref: string }[] = []
  let elevations: ReturnType<typeof getLevelElevations>
  try {
    elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  } catch {
    elevations = new Map()
  }

  const levelIds = queryIdSet(nodes, 'level')
  const buildingIds = queryIdSet(nodes, 'building')
  const wallsById = queryNodeMap(nodes, 'wall')

  for (const node of queryNodes(nodes as SceneNodes, { type: 'item' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    const room = findContainingIndoorRoom(
      nodes,
      rooms,
      node,
      elevations,
      levelIds,
      buildingIds,
      wallsById,
    )
    if (!room) continue

    const bound = node.slots ?? {}
    const manifestSlots: any[] =
      node.source?.kind === 'script' && Array.isArray(node.source?.manifest?.slots)
        ? node.source.manifest.slots
        : []

    const checkedSlots = new Set<string>()
    for (const [slotKey, ref] of Object.entries<string>(bound)) {
      if (!/glass/i.test(slotKey) || typeof ref !== 'string') continue
      checkedSlots.add(slotKey)
      const cls = classifyMaterialRef(ref, materials)
      if (cls.kind === 'flat' && cls.transparent && !passesViewerCustomGlassStyle(cls)) {
        offending.push({
          id: node.id,
          name: node.name || node.id,
          room: room.name,
          slot: slotKey,
          ref,
        })
      }
    }

    for (const ms of manifestSlots) {
      const key = typeof ms?.id === 'string' ? ms.id : ''
      if (!key || checkedSlots.has(key) || !/glass/i.test(key)) continue
      if (ms.transparent === true && !passesViewerCustomGlassStyle(ms)) {
        offending.push({
          id: node.id,
          name: node.name || node.id,
          room: room.name,
          slot: key,
          ref: '(unbound script glass)',
        })
      }
    }
  }

  if (offending.length === 0) return null
  return {
    type: 'script_interior_glass_hijack',
    severity: 'warning',
    nodeIds: [...new Set(offending.map((o) => o.id))],
    message: `Interior item glass using default untinted sky-blue glass (/glass/i without custom style) in ${listed(offending.map((o) => `${o.name} [${o.room}, slot:${o.slot} → ${o.ref}]`))} (${offending.length} hit${offending.length === 1 ? '' : 's'}). Give interior vitrines/furniture a custom low-opacity or tinted glass material instead of default facade glass.`,
    details: { hits: offending },
  }
}

/** Checks 6 & 7: Indoor rooms lacking active light emitters, split into blind vs daylit rooms. */
export function roomLightingIssues(
  nodes: Record<string, RawNode>,
  rooms: readonly RoomReading[],
): PbrCheckIssue[] {
  const levelIds = queryIdSet(nodes, 'level')
  const wallsById = queryNodeMap(nodes, 'wall')
  const skylights = queryNodes(nodes as SceneNodes, { type: 'skylight' })
  const openings = queryNodes(nodes as SceneNodes, { type: ['window', 'door'] })
  const indoorZonesByLevel = new Map<string, Vec2[][]>()
  for (const room of rooms) {
    const polygon = nodes[room.id]?.polygon
    if (!room.indoor || !Array.isArray(polygon) || polygon.length < 3) continue
    const peers = indoorZonesByLevel.get(room.levelId)
    if (peers) peers.push(polygon)
    else indoorZonesByLevel.set(room.levelId, [polygon])
  }
  const lightNodes = [
    ...(queryNodes(nodes as SceneNodes, { type: 'item' }) as RawNode[]).filter(
      isActiveItemLightNode,
    ),
    ...(queryNodes(nodes as SceneNodes, { type: 'procedural-item' }) as RawNode[]).filter(
      isActiveProceduralLightNode,
    ),
  ]

  const blindUnlit: { id: string; name: string; levelName: string }[] = []
  const daylitUnlit: { id: string; name: string; levelName: string }[] = []

  for (const room of rooms) {
    if (!room.indoor) continue
    const requiresLight = HABITABLE_ROOM_USES.has(room.use) || room.pieces.length > 0
    if (!requiresLight) continue

    const zone = nodes[room.id]
    const poly = zone?.polygon
    const hasLight = lightNodes.some((ln) => {
      if (resolveNodeLevelId(nodes, ln, levelIds) !== room.levelId) return false
      const wall = ln.parentId ? wallsById.get(ln.parentId) : undefined
      if (!wall && room.pieces.some((p) => p.id === ln.id)) return true
      const xz = resolveNodePositionXZ(nodes, ln, wallsById)
      if (!xz || !Array.isArray(poly) || poly.length < 3) return false
      if (!wall) return pointInPolygon(xz, poly)
      const faces = getWallFaceOffsets({
        thickness: wall.thickness,
        justification: wall.justification,
      })
      if (!Array.isArray(wall.start) || !Array.isArray(wall.end)) return false
      if (ln.side === 'front' || ln.side === 'back') {
        const dx = wall.end[0] - wall.start[0]
        const dz = wall.end[1] - wall.start[1]
        const offset =
          (ln.side === 'front' ? faces.a + 0.01 : faces.b - 0.01) / (Math.hypot(dx, dz) || 1)
        return pointInPolygon([xz[0] - dz * offset, xz[1] + dx * offset], poly)
      }
      return (
        pointInPolygon(xz, poly) ||
        pointToPolygonBoundaryDist(xz, poly) <= Math.max(faces.a, -faces.b) + 0.01
      )
    })

    if (!hasLight) {
      const hasExt = roomHasExteriorOpening(
        nodes,
        room,
        indoorZonesByLevel.get(room.levelId) ?? [],
        skylights,
        openings,
        levelIds,
        wallsById,
      )
      if (!hasExt) {
        blindUnlit.push({ id: room.id, name: room.name, levelName: room.levelName })
      } else {
        daylitUnlit.push({ id: room.id, name: room.name, levelName: room.levelName })
      }
    }
  }

  const out: PbrCheckIssue[] = []
  if (blindUnlit.length > 0) {
    out.push({
      type: 'room_blind_no_light',
      severity: 'warning',
      nodeIds: blindUnlit.map((r) => r.id),
      message: `Windowless / blind indoor room with no active light emitter: ${listed(blindUnlit.map((r) => `${r.name} (${r.levelName})`))} (${blindUnlit.length}). With zero exterior portals (skyVisibility = 0), this room receives no daylight until a luminaire with active light effects is added.`,
      details: { rooms: blindUnlit },
    })
  }
  if (daylitUnlit.length > 0) {
    out.push({
      type: 'room_no_active_light',
      severity: 'warning',
      nodeIds: daylitUnlit.map((r) => r.id),
      message: `Habitable room with no active light emitter: ${listed(daylitUnlit.map((r) => `${r.name} (${r.levelName})`))} (${daylitUnlit.length}). Add a ceiling/wall/floor luminaire with interactive light effects so the room stays lit at dusk and blue hour.`,
      details: { rooms: daylitUnlit },
    })
  }
  return out
}

export type UnphysicalReason =
  | 'semi_metal'
  | 'albedo_too_bright'
  | 'albedo_too_dark'
  | 'flat_plastic_roughness'

function collectReferencedSceneMaterials(nodes: Record<string, RawNode>): Map<string, Set<string>> {
  const usage = new Map<string, Set<string>>()
  const record = (ref: unknown, nodeId: string) => {
    if (typeof ref !== 'string') return
    const parsed = parseMaterialRef(ref)
    if (parsed?.kind === 'scene') {
      let set = usage.get(parsed.id)
      if (!set) {
        set = new Set<string>()
        usage.set(parsed.id, set)
      }
      set.add(nodeId)
    }
  }

  // biome-ignore lint/plugin: verify_scene reads every node's material references across all kinds
  for (const node of Object.values(nodes)) {
    if (!node || node.visible === false) continue
    if (node.slots && typeof node.slots === 'object') {
      for (const v of Object.values(node.slots)) record(v, node.id)
    }
    record(node.materialPreset, node.id)
    record(node.topMaterialPreset, node.id)
    record(node.edgeMaterialPreset, node.id)
    record(node.wallMaterialPreset, node.id)
    record(node.wallMaterial, node.id)
    if (Array.isArray(node.wallOverrides)) {
      for (const override of node.wallOverrides) record(override?.finish, node.id)
    }
    record(node.fasciaMaterialPreset, node.id)
    record(node.floor?.finish, node.id)
    record(node.ceiling?.finish, node.id)
    for (const regions of [node.floor?.regions, node.ceiling?.regions, node.faceRegions]) {
      if (Array.isArray(regions)) for (const reg of regions) record(reg?.finish, node.id)
    }
  }
  return usage
}

function collectInlineMaterials(nodes: Record<string, RawNode>) {
  const inlineMap = new Map<
    string,
    { label: string; info: InlineMaterialInfo; nodeIds: Set<string> }
  >()
  const recordInline = (raw: unknown, node: RawNode, tag: string) => {
    const info = extractInlineMaterial(raw)
    if (!info || info.transparent || info.hasMaps) return
    const key = `${info.color ?? ''}|${info.roughness ?? ''}|${info.metalness ?? ''}`
    let entry = inlineMap.get(key)
    if (!entry) {
      entry = {
        label: `${node.name || node.id} (${tag})`,
        info,
        nodeIds: new Set<string>(),
      }
      inlineMap.set(key, entry)
    }
    entry.nodeIds.add(node.id)
  }

  // biome-ignore lint/plugin: verify_scene reads every node's inline material definitions across all kinds
  for (const node of Object.values(nodes)) {
    if (!node || node.visible === false) continue
    if (typeof node.material === 'object') {
      recordInline(node.material, node, 'material')
    }
    if (typeof node.topMaterial === 'object') {
      recordInline(node.topMaterial, node, 'topMaterial')
    }
    if (typeof node.floor?.finish === 'object') {
      recordInline(node.floor.finish, node, 'floor')
    }
    if (Array.isArray(node.floor?.regions)) {
      for (const reg of node.floor.regions) {
        if (typeof reg?.finish === 'object') recordInline(reg.finish, node, 'floor-region')
      }
    }
    if (typeof node.ceiling?.finish === 'object') {
      recordInline(node.ceiling.finish, node, 'ceiling')
    }
    if (Array.isArray(node.ceiling?.regions)) {
      for (const reg of node.ceiling.regions) {
        if (typeof reg?.finish === 'object') recordInline(reg.finish, node, 'ceiling-region')
      }
    }
    if (Array.isArray(node.faceRegions)) {
      for (const reg of node.faceRegions) {
        if (typeof reg?.finish === 'object') recordInline(reg.finish, node, 'face-region')
      }
    }
  }
  return inlineMap
}

/** Check 8: Unphysical scalar PBR parameters on referenced scene and inline materials. */
export function materialUnphysicalPbrIssue(
  nodes: Record<string, RawNode>,
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const referenced = materials
    ? collectReferencedSceneMaterials(nodes)
    : new Map<string, Set<string>>()
  const inlineMaterials = collectInlineMaterials(nodes)
  if (referenced.size === 0 && inlineMaterials.size === 0) return null

  const violations: {
    matId: string
    name: string
    reasons: UnphysicalReason[]
    nodeIds: string[]
    props: { color?: string; lum?: number | null; roughness: number; metalness: number }
  }[] = []

  const byReason: Record<UnphysicalReason, number> = {
    semi_metal: 0,
    albedo_too_bright: 0,
    albedo_too_dark: 0,
    flat_plastic_roughness: 0,
  }

  const evaluateCandidate = (
    id: string,
    name: string,
    props: {
      color?: string
      roughness?: number
      metalness?: number
      transparent?: boolean
      hasMaps: boolean
    },
    nodeIds: Set<string>,
  ) => {
    if (props.transparent === true) return
    const roughness = typeof props.roughness === 'number' ? props.roughness : 0.5
    const metalness = typeof props.metalness === 'number' ? props.metalness : 0
    const lum = linearLuminance(props.color)
    const reasons: UnphysicalReason[] = []

    if (!props.hasMaps && metalness > SEMI_METAL_MIN && metalness < SEMI_METAL_MAX) {
      reasons.push('semi_metal')
      byReason.semi_metal++
    }
    if (!props.hasMaps && metalness < 0.2 && lum !== null && lum > LINEAR_LUM_MAX_DIELECTRIC) {
      reasons.push('albedo_too_bright')
      byReason.albedo_too_bright++
    }
    if (!props.hasMaps && metalness < 0.2 && lum !== null && lum < LINEAR_LUM_MIN_DIELECTRIC) {
      reasons.push('albedo_too_dark')
      byReason.albedo_too_dark++
    }
    if (
      !props.hasMaps &&
      metalness < 0.1 &&
      roughness >= PLASTIC_ROUGHNESS_MIN &&
      roughness <= PLASTIC_ROUGHNESS_MAX
    ) {
      reasons.push('flat_plastic_roughness')
      byReason.flat_plastic_roughness++
    }

    if (reasons.length > 0) {
      violations.push({
        matId: id,
        name,
        reasons,
        nodeIds: [...nodeIds],
        props: {
          color: props.color,
          lum: lum !== null ? Number(lum.toFixed(4)) : null,
          roughness,
          metalness,
        },
      })
    }
  }

  for (const [matId, nodeIds] of referenced.entries()) {
    const mat = materials?.[matId] as RawNode | undefined
    if (!mat) continue
    const props = mat.material?.properties ?? {}
    evaluateCandidate(
      matId,
      mat.name || matId,
      {
        color: props.color,
        roughness: props.roughness,
        metalness: props.metalness,
        transparent: props.transparent === true,
        hasMaps: sceneMaterialHasMaps(mat),
      },
      nodeIds,
    )
  }

  for (const [key, entry] of inlineMaterials.entries()) {
    evaluateCandidate(
      `inline:${key}`,
      entry.label,
      {
        color: entry.info.color,
        roughness: entry.info.roughness,
        metalness: entry.info.metalness,
        transparent: entry.info.transparent === true,
        hasMaps: entry.info.hasMaps,
      },
      entry.nodeIds,
    )
  }

  const totalCount = referenced.size + inlineMaterials.size
  if (violations.length === 0) return null
  const summaryParts = (Object.entries(byReason) as [UnphysicalReason, number][])
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason}: ${count}`)

  const affectedNodeIds = [...new Set(violations.flatMap((v) => v.nodeIds))]
  return {
    type: 'material_unphysical_pbr',
    severity: 'warning',
    nodeIds: affectedNodeIds,
    message: `Materials with unphysical PBR values (${violations.length} of ${totalCount} materials — ${summaryParts.join(', ')}): ${listed(violations.map((v) => `${v.name} [${v.reasons.join('+')}]`))}. Follow Filament/Frostbite bounds: binary metalness (0 or >=0.85), dielectric linear luminance in [0.015, 0.90], and add roughness/normal maps instead of flat 0.25–0.55 plastic roughness.`,
    details: {
      referencedCount: totalCount,
      violationCount: violations.length,
      byReason,
      violations,
    },
  }
}

const ROOF_TRIM_SLOT_RE = /soffit|fascia|trim|gutter|edge|wall|frame|heel|gable/i

function resolveRoofCoveringCandidate(node: RawNode): unknown {
  if (node.slots && typeof node.slots === 'object') {
    for (const key of ['roof', 'top', 'shingles', 'covering']) {
      if (typeof node.slots[key] === 'string' && node.slots[key].length > 0) {
        return node.slots[key]
      }
    }
    for (const [k, v] of Object.entries<string>(node.slots)) {
      if (!ROOF_TRIM_SLOT_RE.test(k) && typeof v === 'string' && v.length > 0) return v
    }
  }
  if (node.topMaterial !== undefined) return node.topMaterial
  if (typeof node.topMaterialPreset === 'string' && node.topMaterialPreset.length > 0)
    return node.topMaterialPreset
  if (typeof node.roofMaterialPreset === 'string' && node.roofMaterialPreset.length > 0)
    return node.roofMaterialPreset
  if (node.material !== undefined) return node.material
  if (typeof node.materialPreset === 'string' && node.materialPreset.length > 0)
    return node.materialPreset
  return null
}

function collectRoofCoveringTargets(
  nodes: Record<string, RawNode>,
): Array<{ node: RawNode; parent: RawNode | null; containerOnly: boolean }> {
  const roofsById = queryNodeMap(nodes, 'roof')
  const segmentIds = queryIdSet(nodes, 'roof-segment')
  const out: Array<{ node: RawNode; parent: RawNode | null; containerOnly: boolean }> = []
  for (const node of queryNodes(nodes as SceneNodes, {
    type: ['roof-segment', 'roof'],
  }) as RawNode[]) {
    if (!node || node.visible === false) continue
    if (segmentIds.has(node.id)) {
      const parent = node.parentId ? nodes[node.parentId] : null
      if (parent && parent.visible === false) continue
      out.push({
        node,
        parent: (node.parentId ? roofsById.get(node.parentId) : null) ?? null,
        containerOnly: false,
      })
      continue
    }
    const hasSegmentChild =
      Array.isArray(node.children) && node.children.some((id: string) => segmentIds.has(id))
    if (!hasSegmentChild) out.push({ node, parent: null, containerOnly: true })
  }
  return out
}

function isRoofCoveringTexturedOrModeled(
  node: RawNode,
  parent: RawNode | null,
  materials?: Readonly<Record<string, SceneMaterial>>,
): boolean {
  if (node.covering?.profile || parent?.covering?.profile) return true
  const raw =
    resolveRoofCoveringCandidate(node) ?? (parent ? resolveRoofCoveringCandidate(parent) : null)
  if (!raw) return false
  const cls = classifyMaterialValue(raw, materials)
  return cls !== null && (cls.kind === 'textured' || cls.kind === 'unknown')
}

/** Check 9: Roofs and roof segments with unset or flat mapless covering finishes. */
export function roofMaterialFlatOrUnsetIssue(
  nodes: Record<string, RawNode>,
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const targets = collectRoofCoveringTargets(nodes)
  if (targets.length === 0) return null

  const offending: { id: string; label: string; reason: string }[] = []
  for (const { node, parent, containerOnly } of targets) {
    if (node.covering?.profile || parent?.covering?.profile) continue
    const raw =
      resolveRoofCoveringCandidate(node) ?? (parent ? resolveRoofCoveringCandidate(parent) : null)
    const label = node.name || (parent?.name ? `${parent.name} (${node.id})` : node.id)
    if (!raw) {
      // An empty RoofNode container with no segments and no explicit material renders no geometry.
      if (!containerOnly) {
        offending.push({ id: node.id, label: `${label} (unset)`, reason: 'unset' })
      }
      continue
    }
    const cls = classifyMaterialValue(raw, materials)
    if (cls?.kind === 'flat' && !cls.transparent) {
      offending.push({ id: node.id, label: `${label} (${cls.ref})`, reason: 'flat' })
    }
  }

  if (offending.length === 0) return null
  return {
    type: 'roof_material_flat_or_unset',
    severity: 'warning',
    nodeIds: offending.map((o) => o.id),
    message: `Roof coverings with flat mapless or unset finishes: ${listed(offending.map((o) => o.label))} (${offending.length} roof surface${offending.length === 1 ? '' : 's'}). Bind textured roof slate, clay tile or standing-seam metal library:* finishes via paint.`,
    details: { roofs: offending },
  }
}

const isProceduralNonOpaqueSlot = (slot: RawNode): boolean => {
  if (!slot || typeof slot !== 'object') return false
  if (slot.emissive === true || slot.finish === 'emissive' || slot.transparent === true) return true
  const text = `${slot.id ?? ''} ${slot.label ?? ''}`
  return /glass|lens|glazing|flame|glow|emissive|light|bulb/i.test(text)
}

/** Check 10: Procedural recipe items left completely unbound or bound only to flat materials. */
export function proceduralItemAllFlatIssue(
  nodes: Record<string, RawNode>,
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const offending: { id: string; name: string; slotCount: number; reason: string }[] = []

  for (const node of queryNodes(nodes as SceneNodes, { type: 'procedural-item' }) as RawNode[]) {
    if (!node || node.visible === false) continue
    const recipeSlots = Array.isArray(node.recipe?.slots) ? node.recipe.slots : []
    if (recipeSlots.length < 2) continue
    const opaqueSlots = recipeSlots.filter((s: RawNode) => !isProceduralNonOpaqueSlot(s))
    if (opaqueSlots.length < 2) continue

    const bound = node.slots ?? {}
    let hasTexturedOrExternal = false
    for (const s of opaqueSlots) {
      const key = typeof s.id === 'string' ? s.id : typeof s.name === 'string' ? s.name : null
      if (!key) continue
      const ref = bound[key]
      if (typeof ref === 'string' && ref.length > 0) {
        const cls = classifyMaterialRef(ref, materials)
        if (cls.kind === 'textured' || cls.kind === 'unknown') {
          hasTexturedOrExternal = true
          break
        }
      }
    }
    if (!hasTexturedOrExternal) {
      const boundCount = opaqueSlots.filter((s: RawNode) => {
        const key = typeof s.id === 'string' ? s.id : typeof s.name === 'string' ? s.name : ''
        return Boolean(key && typeof bound[key] === 'string' && bound[key].length > 0)
      }).length
      offending.push({
        id: node.id,
        name: node.name || node.recipe?.name || node.id,
        slotCount: opaqueSlots.length,
        reason: boundCount === 0 ? 'unbound' : 'flat',
      })
    }
  }

  if (offending.length === 0) return null
  return {
    type: 'procedural_item_all_flat',
    severity: 'warning',
    nodeIds: offending.map((o) => o.id),
    message: `Procedural recipe items with 0 textured PBR slots: ${listed(offending.map((o) => `${o.name} (${o.slotCount} ${o.reason} slots)`))} (${offending.length} item${offending.length === 1 ? '' : 's'}). Bind key surfaces via paint to textured library:* materials, or replace flat primitive props with catalog/scripted PBR assets.`,
    details: { count: offending.length, items: offending.slice(0, 20) },
  }
}

const isTexturedSurface = (
  value: unknown,
  materials?: Readonly<Record<string, SceneMaterial>>,
): boolean => {
  const cls = classifyMaterialValue(value, materials)
  return cls !== null && (cls.kind === 'textured' || cls.kind === 'unknown')
}

/** Check 11: Multi-room architectural envelope with zero textured PBR materials on exterior walls, roofs and indoor floors. */
export function sceneEnvelopeAllFlatIssue(
  nodes: Record<string, RawNode>,
  rooms: readonly RoomReading[],
  materials?: Readonly<Record<string, SceneMaterial>>,
): PbrCheckIssue | null {
  const indoor = rooms.filter((r) => r.indoor)
  if (indoor.length < 3) return null

  const walls = queryNodes(nodes as SceneNodes, { type: 'wall' }) as RawNode[]
  let exteriorFaces = 0
  let texturedExteriorFaces = 0
  const exteriorWallIds: string[] = []

  for (const wall of walls) {
    if (
      !wall ||
      wall.visible === false ||
      wall.wallType === 'curtain' ||
      wall.wallType === 'railing'
    )
      continue
    const checkSide = (side: 'front' | 'back') => {
      const sideRole = side === 'front' ? wall.frontSide : wall.backSide
      if (sideRole !== 'exterior') return
      exteriorFaces++
      exteriorWallIds.push(wall.id)
      const slotKey = side === 'front' ? 'a' : 'b'
      const finishCandidate =
        wall.slots?.[slotKey] ?? wall.slots?.[side] ?? wall.materialPreset ?? wall.material
      if (isTexturedSurface(finishCandidate, materials)) {
        texturedExteriorFaces++
        return
      }
      const hasTexturedRegion =
        Array.isArray(wall.faceRegions) &&
        wall.faceRegions.some(
          (reg: RawNode) =>
            (reg?.face === slotKey || reg?.face === side) &&
            isTexturedSurface(reg?.finish, materials),
        )
      if (hasTexturedRegion) texturedExteriorFaces++
    }
    checkSide('front')
    checkSide('back')
  }

  if (exteriorFaces < 8) return null

  const roofTargets = collectRoofCoveringTargets(nodes)
  const roofCount = roofTargets.length
  const texturedRoofs = roofTargets.filter(({ node, parent }) =>
    isRoofCoveringTexturedOrModeled(node, parent, materials),
  ).length

  let texturedIndoorFloors = 0
  for (const room of indoor) {
    const floor = nodes[room.id]?.floor
    if (floor?.script) {
      texturedIndoorFloors++
      continue
    }
    if (!room.floor.atDefault && room.floor.fact?.ref) {
      const cls = classifyMaterialRef(room.floor.fact.ref, materials)
      if (cls.kind === 'textured' || cls.kind === 'unknown') {
        texturedIndoorFloors++
        continue
      }
    }
    if (
      isTexturedSurface(floor?.finish, materials) ||
      (Array.isArray(floor?.regions) &&
        floor.regions.some((r: RawNode) => isTexturedSurface(r?.finish, materials)))
    ) {
      texturedIndoorFloors++
    }
  }

  if (
    texturedExteriorFaces > 0 ||
    (roofCount > 0 && texturedRoofs > 0) ||
    texturedIndoorFloors > 0
  ) {
    return null
  }

  return {
    type: 'scene_envelope_all_flat',
    severity: 'warning',
    nodeIds: [...new Set(exteriorWallIds)].slice(0, 24),
    message: `Entire architectural envelope has 0 textured PBR materials (${exteriorFaces} exterior wall faces, ${roofCount} roofs, ${indoor.length} indoor floors all flat/unset). Assign textured stone/brick/plaster/slate library:* finishes across exterior walls, roofs and primary floors.`,
    details: {
      exteriorFaces,
      texturedExteriorFaces,
      roofCount,
      texturedRoofs,
      indoorRooms: indoor.length,
      texturedIndoorFloors,
    },
  }
}

const SITE_DRESSING_TYPES = new Set(['lawn', 'rock', 'tree', 'hedge', 'planting'])

function isOutdoorLevelDressing(
  node: RawNode | undefined,
  slabIds: ReadonlySet<string>,
  stairIds: ReadonlySet<string>,
): boolean {
  if (!node || node.visible === false) return false
  if (slabIds.has(node.id)) {
    const flatwork = node.metadata?.flatwork
    return typeof flatwork === 'string' && flatwork.trim().length > 0
  }
  if (stairIds.has(node.id)) {
    return node.toLevelId === null && node.supportSlabId === GROUND_SUPPORT_ID
  }
  return false
}

function siteHasDressing(
  site: RawNode,
  nodes: Record<string, RawNode>,
  ids: {
    slabIds: ReadonlySet<string>
    stairIds: ReadonlySet<string>
    buildingIds: ReadonlySet<string>
    levelIds: ReadonlySet<string>
  },
): boolean {
  const siteChildren = Array.isArray(site.children) ? site.children : []
  for (const id of siteChildren) {
    const child = nodes[id]
    if (!child || child.visible === false) continue
    if (SITE_DRESSING_TYPES.has(child.type)) return true
    if (!ids.buildingIds.has(child.id)) continue
    const levelIds = Array.isArray(child.children) ? child.children : []
    for (const levelId of levelIds) {
      const level = nodes[levelId]
      if (!level || level.visible === false || !ids.levelIds.has(level.id)) continue
      const levelChildren = Array.isArray(level.children) ? level.children : []
      if (
        levelChildren.some((nodeId: string) =>
          isOutdoorLevelDressing(nodes[nodeId], ids.slabIds, ids.stairIds),
        )
      ) {
        return true
      }
    }
  }
  return false
}

/** Check 12: Multi-room building sitting on a flat unshaped site plane with no terrain relief or landscaping. */
export function siteTerrainUnshapedIssue(
  nodes: Record<string, RawNode>,
  rooms: readonly RoomReading[],
): PbrCheckIssue | null {
  if (rooms.filter((r) => r.indoor).length < 3) return null
  const sites = queryNodes(nodes as SceneNodes, { type: 'site' }) as RawNode[]
  if (sites.length === 0) return null

  const ids = {
    slabIds: queryIdSet(nodes, 'slab'),
    stairIds: queryIdSet(nodes, 'stair'),
    buildingIds: queryIdSet(nodes, 'building'),
    levelIds: queryIdSet(nodes, 'level'),
  }
  const unshaped: RawNode[] = []
  for (const site of sites) {
    if (!site || site.visible === false) continue
    if (site.terrain) continue
    if (!siteHasDressing(site, nodes, ids)) unshaped.push(site)
  }

  if (unshaped.length === 0) return null
  return {
    type: 'site_terrain_unshaped',
    severity: 'info',
    nodeIds: unshaped.map((s) => s.id),
    message: `Building sits on an unshaped flat site plane with no terrain relief, outcrops or site plantings (${listed(unshaped.map((s) => s.name || s.id))}). Add surrounding site context (add_rock, add_site_surface, add_tree, add_hedge, add_steps) so the building is grounded in its setting.`,
    details: { sites: unshaped.map((s) => s.id) },
  }
}

/** Run every PBR & lighting check on a scene (read-only, deterministic). */
export function roomPbrCheckIssues(
  nodes: SceneNodes,
  options: { materials?: Readonly<Record<string, SceneMaterial>> } = {},
): PbrCheckIssue[] {
  const rawNodes = nodes as unknown as Record<string, RawNode>
  const rooms = readRooms(nodes, { materials: options.materials })

  const issues: PbrCheckIssue[] = []
  const floorFlat = roomFloorFlatMaterialIssue(rooms, options.materials, rawNodes)
  if (floorFlat) issues.push(floorFlat)

  const walls = accommodationWallIssue(nodes)
  if (walls) issues.push(walls)

  const structUnset = structureSlotsUnsetIssue(rawNodes)
  if (structUnset) issues.push(structUnset)

  const roofFlat = roofMaterialFlatOrUnsetIssue(rawNodes, options.materials)
  if (roofFlat) issues.push(roofFlat)

  const envelopeFlat = sceneEnvelopeAllFlatIssue(rawNodes, rooms, options.materials)
  if (envelopeFlat) issues.push(envelopeFlat)

  const unbound = scriptUnboundSlotsIssue(rawNodes)
  if (unbound) issues.push(unbound)

  const allFlat = scriptAllFlatMaterialsIssue(rawNodes, options.materials)
  if (allFlat) issues.push(allFlat)

  const sheen = textileSheenIssue(nodes, options.materials)
  if (sheen) issues.push(sheen)

  const procFlat = proceduralItemAllFlatIssue(rawNodes, options.materials)
  if (procFlat) issues.push(procFlat)

  const glassHijack = scriptInteriorGlassHijackIssue(rawNodes, rooms, options.materials)
  if (glassHijack) issues.push(glassHijack)

  issues.push(...roomLightingIssues(rawNodes, rooms))

  const unphys = materialUnphysicalPbrIssue(rawNodes, options.materials)
  if (unphys) issues.push(unphys)

  const bareSite = siteTerrainUnshapedIssue(rawNodes, rooms)
  if (bareSite) issues.push(bareSite)

  return issues
}

registerSceneCheck({
  name: 'room pbr checks',
  order: 75,
  run: (nodes, _input, context) => {
    try {
      return roomPbrCheckIssues(nodes as SceneNodes, { materials: context?.materials })
    } catch {
      return []
    }
  },
})
