import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  findLevelAncestorId,
  getDoorOpeningSize,
  getLevelElevations,
  getStairFloorPlacedFootprints,
  getWallCurveLength,
  getWallTop,
  isOpenAirRoom,
  type MultiPolygon,
  openingHostFacing,
  openPlanRoomGroups,
  queryNodes,
  type Ring,
  sceneRegistry,
  union,
  useInteractive,
  useScene,
  type WallNode,
  type WindowNode,
  wallSupportForNodes,
  type ZoneNode,
} from '@pascal-app/core'
import { Box3, Color, type Material, MathUtils, type Mesh, type Object3D, Vector3 } from 'three'
import { materialEmissive, smoothstep, uniform, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { poseDoorMovingParts } from '../../systems/door/door-recipe'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { poseWindowMovingParts } from '../../systems/window/window-pose'
import { isHighlight } from '../editor-highlight'
import { setSurfaceRaycastLayers } from '../layers'
import { PROCEDURAL_EMISSIVE_FLAG } from '../procedural-emission'
import { heldReasons } from '../scene-visibility'
import { documentRoomMatrix, documentRoomOpening } from './document-openings'
import { DocumentWallCache } from './document-wall-cache'
import { usesDocumentRoomGeometry } from './document-walls'
import type { VerticalOpening } from './room-capture-bounds'
import type { MapLevel } from './room-map'
import type { RoomLamp, RoomOpeningRoot, RoomSceneInput, RoomZone } from './rooms'
import { daylightUniforms } from './runtime'

/**
 * Builds the room system's input from a scene: the live parametric graph (scene registry +
 * node data) or a baked artifact (identity `userData` stamped by the GLB export).
 */

/** A lamp as the item-light pools see it (live catalog/procedural items and baked items alike). */
export type LampFeedLight = {
  key: string
  color: string
  distance: number
  /** Fully-on intensity. */
  peak?: number
  getWorldPosition: (out: Vector3) => boolean
  /** The lamp's item: its node id (live) or object (baked). */
  nodeId?: string
  object?: Object3D
  /** A spotlight's cone (angle in degrees, full cone; softness = penumbra) and its aim. */
  spot?: { direction?: readonly [number, number, number]; angle?: number; softness?: number }
  getWorldDirection?: (out: Vector3) => void
}

type LampFeed = {
  lights: () => Iterable<LampFeedLight>
  intensity: (light: LampFeedLight) => number
}

/** Item-light pools hand their lamps to the room system while the daylight look is active. */
const feedListeners = new Set<() => void>()
export function subscribeLampFeeds(listener: () => void) {
  feedListeners.add(listener)
  return () => {
    feedListeners.delete(listener)
  }
}
export function notifyLampFeeds() {
  for (const listener of feedListeners) listener()
}
export const lampFeeds = new (class extends Set<LampFeed> {
  override add(feed: LampFeed) {
    const exists = this.has(feed)
    super.add(feed)
    if (!exists) notifyLampFeeds()
    return this
  }
  override delete(feed: LampFeed) {
    const removed = super.delete(feed)
    if (removed) notifyLampFeeds()
    return removed
  }
})()

const COVER_TYPES = {
  ceiling: 'ceiling',
  roof: 'roof',
  'roof-segment': 'roof',
  slab: 'slab',
} as const
const documentWallCache = new DocumentWallCache()
const OPENING_TYPES = ['window', 'door'] as const

/** Lamps from every registered feed, in the room system's units. */
export function feedLamps(): RoomLamp[] {
  const lamps: RoomLamp[] = []
  const position = new Vector3()
  for (const feed of lampFeeds) {
    for (const light of feed.lights()) {
      if (!light.getWorldPosition(position)) continue
      // Light effects mix conventions: artist numbers (0.6–2) and physical-looking ones
      // (110, 1800 cd with 55 m reach). Log-compress so both land in a sane band; rooms are
      // soft-capped later.
      const peak = light.peak ?? 1
      lamps.push({
        itemId: light.key,
        position: position.clone(),
        color: new Color(light.color || '#ffe6c4'),
        intensity: 4 + 3 * Math.log2(1 + Math.max(0, peak)),
        candela: Math.max(0, peak),
        range: MathUtils.clamp(light.distance || 5.5, 2.5, 9),
        on: feed.intensity(light) > 0,
        spot: light.spot ? lampSpot(light) : undefined,
      })
    }
  }
  return lamps
}

/** Feed registration/remounts are relevant only when their actual light geometry changes. */
export function lampGeometryKey(): string {
  return JSON.stringify(
    feedLamps()
      .map(({ on: _on, ...lamp }) => lamp)
      .sort((a, b) => (a.itemId ?? '').localeCompare(b.itemId ?? '')),
  )
}

/** A spot's cone, as the light pools read it (half-angle = angle / 2, penumbra = softness). */
function lampSpot(light: LampFeedLight): RoomLamp['spot'] {
  const direction = new Vector3(...(light.spot?.direction ?? [0, -1, 0]))
  if (light.getWorldDirection) light.getWorldDirection(direction)
  const half = Math.min(Math.PI / 2, MathUtils.degToRad((light.spot?.angle ?? 60) / 2))
  const penumbra = MathUtils.clamp(light.spot?.softness ?? 0, 0, 1)
  return {
    direction: direction.normalize(),
    cosOuter: Math.cos(half),
    cosInner: Math.cos(half * (1 - penumbra)),
  }
}

/** Current on/off of a fed lamp (by key). */
export function feedLampOn(key: string): boolean | undefined {
  for (const feed of lampFeeds) {
    for (const light of feed.lights()) if (light.key === key) return feed.intensity(light) > 0
  }
  return undefined
}

/** Meshes under a root, minus skipped subtrees and invisible helpers (hole-less collision proxies). */
function meshesOf(root: Object3D, skip: (object: Object3D) => boolean): Object3D[] {
  const out: Object3D[] = []
  const visit = (object: Object3D, isRoot: boolean) => {
    if (!isRoot && (skip(object) || !object.visible)) return
    if ((object as { isMesh?: boolean }).isMesh) out.push(object)
    for (const child of object.children) visit(child, false)
  }
  visit(root, true)
  return out
}

/** Every live level, in one stable order: its building and assembled world floor height. */
function liveLevels(): { ids: string[]; levels: MapLevel[] } {
  const { nodes } = useScene.getState()
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const buildings = new Map<string | null, number>()
  const ids: string[] = []
  const levels: MapLevel[] = []
  for (const node of queryNodes(nodes, { type: 'level' })) {
    const elevation = elevations.get(node.id)
    const buildingId = elevation?.buildingId ?? null
    if (!buildings.has(buildingId)) buildings.set(buildingId, buildings.size)
    const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
    const siteY = building?.type === 'building' ? building.position[1] : 0
    ids.push(node.id)
    levels.push({ y: siteY + (elevation?.baseY ?? 0), building: buildings.get(buildingId)! })
  }
  return { ids, levels }
}

// A finish on just one side of an opaque wall cannot transmit daylight.
export function glazedFacade(wall: AnyNode | undefined): wall is WallNode {
  if (!wall || !('frontSide' in wall) || wall.visible === false) return false
  if (wall.frontSide !== 'exterior' && wall.backSide !== 'exterior') return false
  const glass = (ref?: string) => /^library:preset-glass(?:-tinted|-frosted)?$/.test(ref ?? '')
  return (
    wall.wallType === 'curtain' ||
    ((!wall.wallType || wall.wallType === 'standard') &&
      glass(wall.slots?.a) &&
      glass(wall.slots?.b))
  )
}

/** The live parametric scene (registry + node data), or null while it has no zones. */
export function liveRoomScene(virtualLampsOn: boolean): RoomSceneInput | null {
  const zoneIds = sceneRegistry.byType.zone
  if (!zoneIds || zoneIds.size === 0) return null
  const { nodes } = useScene.getState()
  const { ids, levels } = liveLevels()
  const levelIndex = new Map<string, number>(ids.map((id, index) => [id, index]))

  const zoneNodes = Object.fromEntries(
    queryNodes(nodes, { type: 'zone' }).map((node) => [node.id, node]),
  )
  const groups = openPlanRoomGroups(zoneNodes)
  const zones: RoomZone[] = []
  const point = new Vector3()
  for (const id of zoneIds) {
    const node = nodes[id as AnyNodeId] as
      | (AnyNode & {
          polygon?: [number, number][]
          holes?: [number, number][][]
          parentId?: string | null
          visible?: boolean
        })
      | undefined
    const object = sceneRegistry.nodes.get(id)
    if (!node?.polygon || node.polygon.length < 3 || !object || node.visible === false) continue
    object.updateWorldMatrix(true, false)
    const toWorld = (ring: [number, number][]) =>
      ring.map(([x, z]) => {
        object.localToWorld(point.set(x, 0, z))
        return [point.x, point.z] as [number, number]
      })
    zones.push({
      id,
      polygon: toWorld(node.polygon),
      holes: (node.holes ?? []).filter((hole) => hole.length >= 3).map(toWorld),
      levelIndex: levelIndex.get(node.parentId ?? '') ?? 0,
      open: isOpenAirRoom(zoneNodes, node as unknown as ZoneNode),
      group: groups.get(id),
    })
  }
  if (!zones.length) return null

  const verticalOpenings: VerticalOpening[] = []
  for (const node of Object.values(nodes)) {
    if (node.type !== 'floor-opening' && node.type !== 'stair') continue
    const index = levelIndex.get(node.parentId ?? '')
    const frame = node.parentId && sceneRegistry.nodes.get(node.parentId)
    if (index === undefined || !frame) continue
    const add = (ring: [number, number][], direction: 1 | -1) => {
      const polygon = ring.map(([x, z]): [number, number] => {
        frame.localToWorld(point.set(x, 0, z))
        return [point.x, point.z]
      })
      verticalOpenings.push({ levelIndex: index, polygon, direction })
    }
    if (node.type === 'floor-opening') {
      if (!node.hostZoneId && node.cutsPrimary && node.cutsAdjacent)
        add(node.polygon, node.drawnOn === 'ceiling' ? 1 : -1)
    } else {
      for (const f of getStairFloorPlacedFootprints(node, nodes)) {
        const position = f.position ?? node.position
        const c = Math.cos(f.rotation[1]),
          s = Math.sin(f.rotation[1])
        const ring = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ] as const
        add(
          ring.map(([i, j]) => {
            const x = (i * f.dimensions[0]) / 2,
              z = (j * f.dimensions[2]) / 2
            return [position[0] + x * c + z * s, position[2] - x * s + z * c]
          }),
          1,
        )
      }
    }
  }

  const covers: RoomSceneInput['covers'] = []
  for (const [type, kind] of Object.entries(COVER_TYPES)) {
    for (const id of sceneRegistry.byType[type] ?? []) {
      const object = sceneRegistry.nodes.get(id)
      if (!object) continue
      const owner = findLevelAncestorId(id as AnyNodeId, nodes)
      covers.push({ object, kind, levelIndex: levelIndex.get(owner ?? '') })
    }
  }
  const documentWalls = documentWallCache.read(nodes, ids)
  const glazedWalls: RoomSceneInput['glazedWalls'] = documentWalls.filter(({ wall }) =>
    glazedFacade(wall),
  )
  const documentWallIds = new Set(documentWalls.map((wall) => wall.id))
  const walls: RoomSceneInput['walls'] = []
  for (const id of sceneRegistry.byType.wall ?? []) {
    if (documentWallIds.has(id)) continue
    const object = sceneRegistry.nodes.get(id)
    if (!object) continue
    const wall = nodes[id as AnyNodeId]
    const wallLevel = levelIndex.get(wall?.parentId ?? '') ?? 0
    // Curtain walls and walls with custom geometry use mesh obstruction tests. Their
    // glazing still needs the wall's assembled frame and the spans of its hosted cuts.
    if (glazedFacade(wall) && wall.parentId) {
      const level = nodes[wall.parentId]
      const length = getWallCurveLength(wall)
      if (level && length > 0) {
        const base = wallSupportForNodes(wall, nodes).elevation
        const world = documentRoomMatrix(level, nodes)
        const { elements: e } = world
        const top = (t: number) => e[13] + getWallTop(wall, level.id, nodes, base, t)
        const cuts = queryNodes<DoorNode | WindowNode>(nodes, { parentId: id, type: OPENING_TYPES })
        glazedWalls.push({
          wall,
          levelIndex: wallLevel,
          frame: [e[12], e[14], Math.atan2(e[8], e[0])],
          bottom: e[13] + base,
          top: [top(0), top(1)],
          openings: cuts.map((opening) => {
            const size = getDoorOpeningSize(opening)
            const x = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
            return { t0: (x - size.width / 2) / length, t1: (x + size.width / 2) / length }
          }),
        })
      }
    }
    const registered = new Set(
      queryNodes(nodes, { parentId: id }).map((child) => sceneRegistry.nodes.get(child.id)),
    )
    // Doors, windows and items hang under their wall: a closed leaf mustn't close its doorway.
    for (const mesh of meshesOf(object, (child) => registered.has(child)))
      walls.push({ object: mesh, levelIndex: wallLevel })
  }
  const openings: RoomOpeningRoot[] = []
  for (const node of queryNodes(nodes, { type: ['door', 'window'] })) {
    if (node.type !== 'door' && node.type !== 'window') continue
    const parent = nodes[node.parentId as AnyNodeId]
    if (
      parent?.type === 'wall'
        ? documentWallIds.has(parent.id)
        : usesDocumentRoomGeometry(node, nodes)
    ) {
      let object: Object3D | undefined
      // The sliced snapshot evaluates one builder per opening, never the whole scene in prepare.
      openings.push({
        id: node.id,
        kind: node.type,
        get object() {
          object ??= documentRoomOpening(node, nodes)
          return object
        },
      })
    } else {
      const object = sceneRegistry.nodes.get(node.id)
      if (object) openings.push({ id: node.id, kind: node.type, object })
    }
  }

  const bounds = new Box3()
  for (const zone of zones)
    for (const [x, z] of zone.polygon) bounds.expandByPoint(point.set(x, 0, z))
  return {
    bounds,
    levels,
    verticalOpenings,
    zones,
    covers,
    walls,
    documentWalls,
    glazedWalls,
    openings,
    lamps: feedLamps(),
    virtualLampsOn,
    configureRaycaster: (raycaster) => setSurfaceRaycastLayers(raycaster.layers),
  }
}

/** Live level objects in the room system's level order (explode offsets, visibility, focus). */
export function liveLevelObjects(): (Object3D | undefined)[] {
  return liveLevels().ids.map((id) => sceneRegistry.nodes.get(id))
}

/** A baked artifact's levels: their objects and, per level, its building and floor height. */
function bakedLevels(root: Object3D): { objects: Object3D[]; levels: MapLevel[] } {
  const objects: Object3D[] = []
  root.traverse((object) => {
    if ((object.userData as BakedExtras).kind === 'level') objects.push(object)
  })
  root.updateWorldMatrix(true, true)
  const buildings = new Map<Object3D | null, number>()
  const point = new Vector3()
  const levels = objects.map((object) => {
    let building = object.parent
    while (building && (building.userData as BakedExtras).kind !== 'building')
      building = building.parent
    if (!buildings.has(building)) buildings.set(building, buildings.size)
    return { y: object.getWorldPosition(point).y, building: buildings.get(building)! }
  })
  return { objects, levels }
}

/** A baked artifact's level objects in the room system's level order. */
export function bakedLevelObjects(root: Object3D | null): Object3D[] {
  return root ? bakedLevels(root).objects : []
}

/**
 * Room rays and fed lamp positions must share the assembled frame in every presentation mode.
 * Restore presentation (including descendant matrices) synchronously, before the hook sends the
 * live level offsets or anything renders.
 */
export function restRoomLevels(live: boolean, root: Object3D | null): () => void {
  const { nodes } = useScene.getState()
  const elevations = live ? getLevelElevations(nodes) : null
  const ids = live ? queryNodes(nodes, { type: 'level' }).map((node) => node.id) : []
  const objects = live ? ids.map((id) => sceneRegistry.nodes.get(id)) : bakedLevelObjects(root)
  const moved: { object: Object3D; y: number }[] = []
  for (const [index, object] of objects.entries()) {
    if (!object) continue
    const y = elevations ? (elevations.get(ids[index]!)?.baseY ?? 0) : bakedLevelBaseY(object)
    if (object.position.y === y) continue
    moved.push({ object, y: object.position.y })
    object.position.y = y
  }
  for (const { object } of moved) object.updateWorldMatrix(true, true)
  return () => {
    for (const { object, y } of moved) object.position.y = y
    for (const { object } of moved) object.updateWorldMatrix(true, true)
  }
}

/** Read closed apertures even while their leaves animate; restore before anything renders. */
export function restRoomOpenings(): () => void {
  const restores: (() => void)[] = []
  for (const kind of OPENING_TYPES)
    for (const id of sceneRegistry.byType[kind] ?? []) {
      const object = sceneRegistry.nodes.get(id)
      if (object) restores.push(restRoomOpening(object, id))
    }
  return () => {
    for (const restore of restores) restore()
  }
}

/** Pose just the opening being copied, and restore it before the task yields. */
export function restRoomOpening(object: Object3D, id?: string): () => void {
  const node = id ? useScene.getState().nodes[id as AnyNodeId] : undefined
  if (!node) return () => {}
  const saved: (() => void)[] = []
  object.traverse((part) => {
    const position = part.position.clone(),
      quaternion = part.quaternion.clone(),
      scale = part.scale.clone()
    saved.push(() => {
      part.position.copy(position)
      part.quaternion.copy(quaternion)
      part.scale.copy(scale)
    })
  })
  if (node.type === 'window') poseWindowMovingParts(node, object, 0)
  if (node.type === 'door') {
    poseDoorMovingParts(node, object, 0)
    object.traverse((part) => {
      if (part.userData.pascalSwingLeaf) part.rotation.set(0, 0, 0)
    })
  }
  object.updateWorldMatrix(true, true)
  return () => {
    for (const restore of saved) restore()
    object.updateWorldMatrix(true, true)
  }
}

/** How open a live door is (0 closed … 1 fully open), the transient state first. */
export function liveDoorOpenness(id: string): number {
  const node = useScene.getState().nodes[id as AnyNodeId] as
    | { doorType?: string; operationState?: number; swingAngle?: number }
    | undefined
  const transient = (
    useInteractive.getState().doors as Record<
      string,
      { swingAngle?: number; operationState?: number } | undefined
    >
  )[id]
  const swing = transient?.swingAngle ?? node?.swingAngle ?? 0
  const operation = transient?.operationState ?? node?.operationState ?? 0
  return Math.max(operation, swing / (Math.PI / 2))
}

type BakedExtras = {
  kind?: string
  pascalId?: string
  polygon?: [number, number][]
  drawnOn?: 'floor' | 'ceiling'
  holes?: [number, number][][]
  /** Open to the outside — stamped by the GLB export (core `isOpenAirRoom`). */
  open?: boolean
  /** Open-plan group id — stamped by the GLB export (core `openPlanRoomGroups`). */
  group?: string
}

// GLBs can retain the cut plate mesh without exporting the floor-opening node.
// Recover through-holes from its projected triangles. A slab's top, underside
// and reveals may be separate primitives. Project the whole plate together.
const bakedFootprints = new WeakMap<Object3D, { key: string; footprint: MultiPolygon }>()

function bakedFootprint(root: Object3D): MultiPolygon {
  const meshes: Mesh[] = []
  root.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.isMesh && mesh.geometry?.attributes.position) meshes.push(mesh)
  })
  const key = meshes
    .map(({ geometry, matrixWorld }) => {
      const position = geometry.attributes.position!
      return [
        geometry.uuid,
        'data' in position ? position.data.version : position.version,
        geometry.index?.version,
        geometry.drawRange.start,
        geometry.drawRange.count,
        ...matrixWorld.elements,
      ].join(',')
    })
    .join('|')
  const cached = bakedFootprints.get(root)
  if (cached?.key === key) return cached.footprint
  const triangles: Ring[] = []
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  for (const { geometry, matrixWorld } of meshes) {
    const position = geometry.attributes.position!,
      index = geometry.index
    const vertex = (i: number, out: Vector3) =>
      out.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrixWorld)
    const start = geometry.drawRange.start
    const end = Math.min(index?.count ?? position.count, start + geometry.drawRange.count)
    for (let i = start; i + 2 < end; i += 3) {
      vertex(i, a)
      vertex(i + 1, b)
      vertex(i + 2, c)
      // Vertical triangles cover no area in plan.
      if (Math.abs((b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z)) > 1e-8)
        triangles.push([
          [a.x, a.z],
          [b.x, b.z],
          [c.x, c.z],
        ])
    }
  }
  const footprint = union(triangles)
  bakedFootprints.set(root, { key, footprint })
  return footprint
}

/** A baked artifact's identity tree (levels, zones, covers, walls, openings), or null. */
export function bakedRoomScene(root: Object3D, virtualLampsOn: boolean): RoomSceneInput | null {
  const zoneObjects: Object3D[] = []
  const covers: RoomSceneInput['covers'] = []
  const verticalObjects: Object3D[] = []
  const wallRoots: Object3D[] = []
  const openings: RoomOpeningRoot[] = []
  root.traverse((object) => {
    const extras = object.userData as BakedExtras
    switch (extras.kind) {
      case 'stair':
      case 'floor-opening':
        verticalObjects.push(object)
        break
      case 'zone':
        zoneObjects.push(object)
        break
      case 'ceiling':
      case 'roof':
      case 'roof-segment':
      case 'slab':
        covers.push({ object, kind: COVER_TYPES[extras.kind] })
        break
      case 'wall':
        wallRoots.push(object)
        break
      case 'window':
      case 'door':
        openings.push({ object, kind: extras.kind, id: extras.pascalId ?? object.uuid })
        break
    }
  })
  if (!zoneObjects.length) return null
  const levels = bakedLevels(root)
  const levelOf = (object: Object3D) => {
    for (let x: Object3D | null = object; x; x = x.parent) {
      const index = levels.objects.indexOf(x)
      if (index >= 0) return { index, frame: x }
    }
    return { index: 0, frame: null }
  }
  const point = new Vector3()
  const verticalOpenings: VerticalOpening[] = []
  for (const cover of covers) {
    const { object, kind } = cover
    const { index, frame } = levelOf(object)
    if (frame) cover.levelIndex = index
    if (kind === 'roof') continue
    const level = levels.levels[index]
    const direction = kind === 'slab' ? -1 : 1
    if (
      !level ||
      !levels.levels.some(
        (other) => other.building === level.building && (other.y - level.y) * direction > 0,
      )
    )
      continue
    for (const piece of bakedFootprint(object))
      for (const polygon of piece.holes)
        verticalOpenings.push({ levelIndex: index, direction, polygon })
  }
  for (const object of verticalObjects) {
    const { index, frame } = levelOf(object)
    const extras = object.userData as BakedExtras
    if (extras.kind === 'stair') {
      for (const { outer, holes } of bakedFootprint(object))
        verticalOpenings.push({ levelIndex: index, direction: 1, polygon: outer, holes })
    } else if (frame && extras.polygon) {
      verticalOpenings.push({
        levelIndex: index,
        direction: extras.drawnOn === 'ceiling' ? 1 : -1,
        polygon: extras.polygon.map(([x, z]) => {
          point.set(x, 0, z).applyMatrix4(frame.matrixWorld)
          return [point.x, point.z]
        }),
      })
    }
  }
  const zones: RoomZone[] = []
  for (const object of zoneObjects) {
    const { polygon, holes } = object.userData as BakedExtras
    if (!polygon || polygon.length < 3) continue
    const level = levelOf(object)
    // Polygons are level-local [x, z]: bring them to world XZ through the level's frame.
    const frame = level.frame ?? object.parent ?? object
    const toWorld = (ring: [number, number][]) =>
      ring.map(([x, z]) => {
        point.set(x, 0, z).applyMatrix4(frame.matrixWorld)
        return [point.x, point.z] as [number, number]
      })
    zones.push({
      id: (object.userData as BakedExtras).pascalId ?? object.uuid,
      polygon: toWorld(polygon),
      holes: (holes ?? []).filter((hole) => hole.length >= 3).map(toWorld),
      levelIndex: level.index,
      open: (object.userData as BakedExtras).open === true,
      group: (object.userData as BakedExtras).group,
    })
  }
  if (!zones.length) return null
  const isIdentity = (object: Object3D) => {
    const kind = (object.userData as BakedExtras).kind
    return kind === 'door' || kind === 'window' || kind === 'item'
  }
  const walls = wallRoots.flatMap((object) => {
    const levelIndex = levelOf(object).index
    return meshesOf(object, isIdentity).map((mesh) => ({ object: mesh, levelIndex }))
  })
  const bounds = new Box3()
  for (const zone of zones)
    for (const [x, z] of zone.polygon) bounds.expandByPoint(point.set(x, 0, z))
  return {
    bounds,
    levels: levels.levels,
    verticalOpenings,
    zones,
    covers,
    walls,
    openings,
    lamps: feedLamps(),
    virtualLampsOn,
    configureRaycaster: (raycaster) => setSurfaceRaycastLayers(raycaster.layers),
  }
}

type EmitterMaterial = Material & {
  emissive?: { getHex(): number }
  emissiveIntensity?: number
}

function isEmitter(material: EmitterMaterial): boolean {
  return (
    !material.transparent &&
    // An editor highlight's tint isn't a glow: a selected lamp's frame must not light up.
    !isHighlight(material) &&
    !!material.emissive &&
    material.emissive.getHex() !== 0 &&
    (Boolean(material.userData?.[PROCEDURAL_EMISSIVE_FLAG]) ||
      (material.emissiveIntensity ?? 1) > 0)
  )
}

function emissiveMeshes(root: Object3D): Mesh[] {
  const out: Mesh[] = []
  root.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh || !mesh.material) return
    const materials = (
      Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    ) as EmitterMaterial[]
    if (materials.some(isEmitter)) out.push(mesh)
  })
  return out
}

/**
 * A lamp's private emitter material: the exported hue at a fixed display brightness (× display
 * white, ÷ exposure) while its lamp is on — always reads as lit and blooms; dark when off, even
 * by day. Dark emissive parts (cords, trims) stay dark.
 */
function lampEmitterMaterial(source: EmitterMaterial, on: { value: number }): Material {
  const material = new MeshStandardNodeMaterial()
  for (const key of Object.keys(source)) {
    if (
      key === 'type' ||
      key === 'uuid' ||
      key === 'id' ||
      key === 'defines' ||
      key === 'version' ||
      key === '_version' ||
      key === '_listeners' ||
      key === 'needsUpdate'
    )
      continue
    ;(material as unknown as Record<string, unknown>)[key] = (
      source as unknown as Record<string, unknown>
    )[key]
  }
  material.name = source.name
  material.userData = { ...source.userData, daylightLampMaterial: true }
  const emissive: any = materialEmissive
  const lum = emissive.dot(vec3(0.2126, 0.7152, 0.0722)).max(1e-4)
  material.emissiveNode = emissive
    .div(lum)
    .mul(smoothstep(0.02, 0.08, lum))
    .mul(on)
    .mul(daylightUniforms.emitterDisplay)
    .mul(daylightUniforms.emitterExpInv)
  return material
}

function materialsMatch(a: Material | Material[], b: Material | Material[]): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  return false
}

type LampEmitter = {
  original: Material | Material[]
  installed: Material | Material[]
  clones: Material[]
  switchKey: string
  on: ReturnType<typeof uniform>
}
const lampEmitters = new Map<Mesh, LampEmitter>()
const lampCloneRefCounts = new Map<Material, number>()

function retainLampClones(clones: readonly Material[]) {
  for (const clone of clones) {
    lampCloneRefCounts.set(clone, (lampCloneRefCounts.get(clone) ?? 0) + 1)
  }
}

function releaseLampClones(clones: readonly Material[]) {
  for (const clone of clones) {
    const remaining = (lampCloneRefCounts.get(clone) ?? 1) - 1
    if (remaining <= 0) {
      lampCloneRefCounts.delete(clone)
      clone.dispose()
    } else {
      lampCloneRefCounts.set(clone, remaining)
    }
  }
}

/**
 * Lamp shades and bulbs follow their own lamp (the enhanced viewer's isolated emitters): each
 * lamp's emissive meshes get private materials whose emission follows that lamp's switch. A light
 * can sit on a child item while the glowing mesh belongs to its parent item: search the item, then
 * its nearest item ancestor. Re-installed only if the item actually swaps its materials; repeated
 * updates mutate the existing uniform in place without cloning or flagging `needsUpdate`.
 */
export function syncLampEmitters(): void {
  let registered: Set<Object3D> | null = null
  const active = new Map<Mesh, { on: number; switches: string[] }>()
  for (const feed of lampFeeds) {
    for (const light of feed.lights()) {
      const root =
        light.object ?? (light.nodeId ? sceneRegistry.nodes.get(light.nodeId) : undefined)
      if (!root) continue
      let meshes = emissiveMeshes(root)
      if (!meshes.length && root.parent) {
        registered ??= new Set(sceneRegistry.nodes.values())
        for (
          let parent: Object3D | null = root.parent;
          !meshes.length && parent;
          parent = parent.parent
        ) {
          const extras = parent.userData as { pascalId?: string; kind?: string }
          if (extras.pascalId || registered.has(parent)) {
            if (extras.kind === undefined || extras.kind === 'item') {
              meshes = emissiveMeshes(parent)
            }
            break
          }
        }
      }
      const on = feed.intensity(light) > 0 ? 1 : 0
      for (const mesh of meshes) {
        const prev = active.get(mesh)
        if (prev) {
          prev.switches.push(light.key)
          if (on > prev.on) prev.on = on
        } else {
          active.set(mesh, { on, switches: [light.key] })
        }
      }
    }
  }

  // Bulbs controlled by the same switches share materials across on/off transitions.
  const groupState = new Map<
    string,
    { lit: ReturnType<typeof uniform>; clonesBySource: Map<Material, Material> }
  >()
  for (const [mesh, { on, switches }] of active) {
    const group = JSON.stringify(switches.sort())
    let emitter = lampEmitters.get(mesh)
    if (
      emitter &&
      emitter.switchKey === group &&
      materialsMatch(mesh.material, emitter.installed)
    ) {
      if (emitter.on.value !== on) emitter.on.value = on
      continue
    }
    if (emitter) {
      if (materialsMatch(mesh.material, emitter.installed))
        setEmitterMaterial(mesh, emitter.original)
      releaseLampClones(emitter.clones)
      emitter = undefined
    }
    let state = groupState.get(group)
    if (!state) {
      state = { lit: uniform(on), clonesBySource: new Map() }
      groupState.set(group, state)
    }
    const originals = (
      Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    ) as EmitterMaterial[]
    const clones: Material[] = []
    const next = originals.map((material) => {
      if (!isEmitter(material)) return material
      let clone = state.clonesBySource.get(material)
      if (!clone) {
        clone = lampEmitterMaterial(material, state.lit as { value: number })
        state.clonesBySource.set(material, clone)
      }
      clones.push(clone)
      return clone
    })
    retainLampClones(clones)
    const installed = Array.isArray(mesh.material) ? next : next[0]!
    emitter = { original: mesh.material, installed, clones, switchKey: group, on: state.lit }
    lampEmitters.set(mesh, emitter)
    setEmitterMaterial(mesh, installed)
    if (emitter.on.value !== on) emitter.on.value = on
  }

  for (const [mesh, emitter] of lampEmitters) {
    if (active.has(mesh)) continue
    if (materialsMatch(mesh.material, emitter.installed)) setEmitterMaterial(mesh, emitter.original)
    releaseLampClones(emitter.clones)
    lampEmitters.delete(mesh)
  }
}

// The node-batch system consumes core dirty marks. A material swap on a held
// source must release and recollect its owning node with the new material.
function setEmitterMaterial(mesh: Mesh, material: Material | Material[]) {
  mesh.material = material
  if (!heldReasons(mesh)?.has('batched')) return
  const scene = useScene.getState()
  for (let parent: Object3D | null = mesh; parent; parent = parent.parent) {
    for (const [id, root] of sceneRegistry.nodes) {
      if (root !== parent) continue
      if (scene.nodes[id as AnyNodeId]) scene.markDirty(id as AnyNodeId)
      return
    }
  }
}

/** The lamps' own materials back (the daylight look left). */
export function restoreLampEmitters(): void {
  for (const [mesh, emitter] of lampEmitters) {
    if (materialsMatch(mesh.material, emitter.installed)) setEmitterMaterial(mesh, emitter.original)
    releaseLampClones(emitter.clones)
  }
  lampEmitters.clear()
  lampCloneRefCounts.clear()
}

type OpeningGlassEntry = {
  original: Material | Material[]
  installed: Material | Material[]
}
const openingGlassMeshes = new Map<Mesh, OpeningGlassEntry>()
const openingGlassClones = new Map<Material, Material>()
const fritGlassClones = new Map<Material, Material>()
const facadePanes = new Map<Mesh, OpeningGlassEntry>()

/** Wall cutaway can restore its visible palette after the daylight scan. Reapply only
 * known glass replacements, leaving previews, hidden walls and new finishes alone. */
export function presentFacadeGlass() {
  for (const [mesh, entry] of facadePanes) {
    if (mesh.material === entry.original) mesh.material = entry.installed
  }
}

// A material override can replace the GLB name while retaining the facade slot.
const FRIT = /(?:^|[ _-])frit(?:ted)?(?:$|[ _-])/i

function isFrit(material: Material, slot: unknown) {
  return FRIT.test(material.name) || (typeof slot === 'string' && FRIT.test(slot))
}

function getOpeningGlassClone(source: Material, frit: boolean): Material {
  if (source.userData.isOpeningGlass === true) return source
  const clones = frit ? fritGlassClones : openingGlassClones
  const existing = clones.get(source)
  if (existing) return existing
  const clone = source.clone()
  clone.userData = { ...source.userData, isOpeningGlass: true }
  // Some translucent ceramic frit bakes the sky into its emission. Replace
  // that simulation only on the daylight clone. Retain non-emissive tints.
  const pane = clone as MeshStandardNodeMaterial
  if (frit && pane.emissive && pane.emissiveIntensity > 0 && pane.emissive.getHex() !== 0) {
    pane.userData.daylightFrit = true
    pane.emissive.set(0)
    pane.roughness = 0.1
  }
  clone.needsUpdate = true
  clones.set(source, clone)
  return clone
}

function qualifiesAsOpeningGlass(material: Material | undefined, slot: unknown, envelope: boolean) {
  if (
    !material?.transparent ||
    material.userData.isWaterReflector ||
    'isMeshPhysicalMaterial' in material ||
    'isMeshPhysicalNodeMaterial' in material
  )
    return false
  return (
    material.userData.isGlass === true ||
    material.userData.isOpeningGlass === true ||
    slot === 'glass' ||
    isFrit(material, slot) ||
    /glass/i.test(material.name) ||
    (envelope &&
      (slot === 'a' ||
        slot === 'b' ||
        /glazing/i.test(material.name) ||
        (typeof slot === 'string' && /glass|glazing/i.test(slot))))
  )
}

/** Keep envelope panels out of the room aperture list. Only rendered panes get the clone,
 * so a shared preset on a vitrine or lift keeps its original shader. */
export function syncOpeningGlassMaterials(openings?: readonly RoomOpeningRoot[]): void {
  facadePanes.clear()
  const activeMeshes = new Set<Mesh>()
  const activeClones = new Set<Material>()
  const install = (mesh: Mesh, slots: unknown, envelope: boolean) => {
    if (!mesh.material || activeMeshes.has(mesh)) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const slot = (i: number) => (Array.isArray(slots) ? slots[i] : slots)
    const pane = (material: Material, i: number) =>
      qualifiesAsOpeningGlass(material, slot(i), envelope)
    if (!materials.some(pane)) return

    activeMeshes.add(mesh)
    const prev = openingGlassMeshes.get(mesh)
    if (prev && materialsMatch(mesh.material, prev.installed)) {
      if (envelope) facadePanes.set(mesh, prev)
      for (const mat of materials) activeClones.add(mat)
      return
    }

    const next = materials.map((material, i) =>
      pane(material, i) ? getOpeningGlassClone(material, isFrit(material, slot(i))) : material,
    )
    for (const mat of next) activeClones.add(mat)
    if (next.every((material, i) => material === materials[i])) return
    const installed = Array.isArray(mesh.material) ? next : next[0]!
    const entry = { original: mesh.material, installed }
    openingGlassMeshes.set(mesh, entry)
    if (envelope) facadePanes.set(mesh, entry)
    mesh.material = installed
  }
  const visit = (root: Object3D, envelope: boolean) => {
    if (root instanceof CompilerStandIn) {
      // Transparent pages are single-owner. Traversing the stand-in would materialize
      // picking proxies and a proxy material write would split each slot into a new draw.
      const { identity, pages } = root.compiler
      for (const key of identity.nodes.get(root.nodeId) ?? []) {
        const slot = identity.slots.get(key)
        if (!slot?.primitive.material.transparent) continue
        const mesh = pages.get(slot.pageId)?.mesh
        const { part } = slot.primitive
        if (mesh) install(mesh, part.metadata?.slotId ?? part.materialSlot, envelope)
      }
      return
    }
    if ((root as Mesh).isMesh) install(root as Mesh, root.userData.slotId, envelope)
    for (const child of root.children) {
      if (child.userData.nodeId && sceneRegistry.nodes.get(child.userData.nodeId) === child)
        continue
      visit(child, envelope)
    }
  }
  const visitRegistered = (id: string, envelope = false) => {
    const root = sceneRegistry.nodes.get(id)
    if (root) visit(root, envelope)
    return root
  }
  if (openings) {
    for (const opening of openings) {
      // Lazy document getters create CPU-only bounds. Standalone and baked
      // openings carry their rendered mesh directly when there is no registry entry.
      if (visitRegistered(opening.id)) continue
      if (!Object.getOwnPropertyDescriptor(opening, 'object')?.get) visit(opening.object, false)
    }
  } else {
    for (const kind of OPENING_TYPES)
      for (const id of sceneRegistry.byType[kind] ?? []) visitRegistered(id)
  }
  const { nodes } = useScene.getState()
  for (const wall of queryNodes<WallNode>(nodes, { type: 'wall' })) {
    if (glazedFacade(wall)) visitRegistered(wall.id, true)
  }
  for (const item of queryNodes(nodes, { type: 'item' })) {
    if ('transversal' in item && item.transversal === 'envelope') visitRegistered(item.id, true)
  }

  for (const [mesh, entry] of openingGlassMeshes) {
    if (activeMeshes.has(mesh)) continue
    if (materialsMatch(mesh.material, entry.installed)) mesh.material = entry.original
    openingGlassMeshes.delete(mesh)
  }

  for (const clones of [openingGlassClones, fritGlassClones]) {
    for (const [source, clone] of clones) {
      if (activeClones.has(clone)) continue
      clone.dispose()
      clones.delete(source)
    }
  }
}

/** Restore architectural opening panes to their original materials and dispose clones. */
export function restoreOpeningGlassMaterials(): void {
  for (const [mesh, entry] of openingGlassMeshes) {
    if (materialsMatch(mesh.material, entry.installed)) mesh.material = entry.original
  }
  openingGlassMeshes.clear()
  facadePanes.clear()
  for (const clones of [openingGlassClones, fritGlassClones]) {
    for (const clone of clones.values()) clone.dispose()
    clones.clear()
  }
}
