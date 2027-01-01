import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getLevelElevations,
  getStairFloorPlacedFootprints,
  isNativeDoor,
  isNativeSlab,
  isNativeStair,
  isNativeWall,
  isNativeWindow,
  openAirRoomIds,
  openPlanRoomGroups,
  queryNodes,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Box3, Color, MathUtils, Mesh, Object3D, Vector3 } from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { poseDoorMovingParts } from '../../systems/door/door-recipe'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { poseWindowMovingParts } from '../../systems/window/window-pose'
import { setSurfaceRaycastLayers } from '../layers'
import { bakedFootprint } from './baked-footprint'
import { documentRoomOpening } from './document-openings'
import { DocumentWallCache } from './document-wall-cache'
import { glazedFacade, placeRoomWall, usesDocumentRoomGeometry } from './document-walls'
import { type LinkedFloor, linkedFloors, transformRing } from './linked-floors'
import type { VerticalOpening } from './room-capture-bounds'
import type { MapLevel } from './room-map'
import type { RoomLamp, RoomOpeningRoot, RoomSceneInput, RoomZone } from './rooms'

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
  /** Single-object harvested sources can use the daylight per-draw emission uniform. */
  managedEmitter?: boolean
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
/** A lamp's reach in m: what one without a distance has, and the shortest and longest it can be. */
const LAMP_REACH = { default: 5.5, min: 2.5, max: 32 } as const
const documentWallCache = new DocumentWallCache()
const OPENING_TYPES = ['window', 'door'] as const

/** Lamps from every registered feed, in the room system's units. */
export function feedLamps(onLamp?: (light: LampFeedLight, lamp: RoomLamp) => void): RoomLamp[] {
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
        range: MathUtils.clamp(
          light.distance || LAMP_REACH.default,
          LAMP_REACH.min,
          LAMP_REACH.max,
        ),
        on: feed.intensity(light) > 0,
        spot: light.spot ? lampSpot(light) : undefined,
      })
      onLamp?.(light, lamps[lamps.length - 1]!)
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

/** Read immutable compiled buffers directly for the irregular-wall daylight fallback.
 * A sampler may traverse these detached wrappers without turning the registry frame into meshes. */
function compiledRoomObject(frame: CompilerStandIn) {
  const root = new Object3D()
  // This detached view represents the same source on each collection. Snapshot
  // comparison still checks its transforms, buffers and materials for changes.
  root.uuid = frame.uuid
  root.matrixAutoUpdate = false
  root.matrix.copy(frame.matrixWorld)
  const inverse = root.matrix.clone().invert()
  frame.compiler.forEachGeometry(
    frame.nodeId,
    (geometry, matrix, part, material) => {
      const mesh = new Mesh(geometry, material)
      mesh.uuid = `${frame.uuid}:${root.children.length}`
      mesh.matrixAutoUpdate = false
      mesh.matrix.multiplyMatrices(inverse, matrix)
      mesh.name = part.name ?? ''
      mesh.userData.slotId = part.metadata?.slotId ?? part.materialSlot
      root.add(mesh)
    },
    true,
  )
  root.updateMatrixWorld(true)
  return root
}

/** Meshes under a root, minus skipped subtrees and invisible helpers (hole-less collision proxies). */
function meshesOf(root: Object3D, skip: (object: Object3D) => boolean): Object3D[] {
  const out: Object3D[] = []
  const visit = (object: Object3D, isRoot: boolean) => {
    if (!isRoot && (skip(object) || !object.visible)) return
    if ((object as { isMesh?: boolean }).isMesh) out.push(object)
    for (const child of object.children) visit(child, false)
  }
  visit(root.userData.compilerStandIn ? compiledRoomObject(root as CompilerStandIn) : root, true)
  return out
}

/** Every live level, in one stable order: its building and assembled world floor height. */
function liveLevels(): { ids: string[]; levels: MapLevel[] } {
  const { nodes } = useScene.document.retainedView()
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

/** Stairwells and authored floor openings, per level: where daylight passes between storeys. */
function* liveVerticalOpenings(
  nodes: Readonly<Record<string, AnyNode>>,
  levelIndex: ReadonlyMap<string, number>,
): Generator<void, VerticalOpening[]> {
  const openings: VerticalOpening[] = []
  for (const node of queryNodes(nodes, { type: ['floor-opening', 'stair'] })) {
    yield
    const index = levelIndex.get(node.parentId ?? '')
    const frame = node.parentId && sceneRegistry.nodes.get(node.parentId)
    if (index === undefined || !frame) continue
    frame.updateWorldMatrix(true, false)
    const add = (ring: [number, number][], direction: 1 | -1) =>
      openings.push({
        levelIndex: index,
        polygon: transformRing(frame.matrixWorld, ring),
        direction,
      })
    if (node.type === 'floor-opening') {
      if (!node.hostZoneId && node.cutsPrimary && node.cutsAdjacent)
        add(node.polygon, node.drawnOn === 'ceiling' ? 1 : -1)
    } else if (isNativeStair(node)) {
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
  return openings
}

/** The live parametric scene (registry + node data), or null while it has no zones. */
export function liveRoomScene(virtualLampsOn: boolean): RoomSceneInput | null {
  const steps = liveRoomSceneSteps(virtualLampsOn)
  let result = steps.next()
  while (!result.done) result = steps.next()
  return result.value
}

export function* liveRoomSceneSteps(
  virtualLampsOn: boolean,
): Generator<void, RoomSceneInput | null> {
  const zoneIds = sceneRegistry.byType.zone
  if (!zoneIds || zoneIds.size === 0) return null
  const { nodes } = useScene.document.retainedView()
  const { ids, levels } = liveLevels()
  const levelIndex = new Map<string, number>(ids.map((id, index) => [id, index]))
  const links = linkedFloors(nodes, levelIndex)
  const ownerLevel = (id: string) =>
    levelIndex.get(findLevelAncestorId(id as AnyNodeId, nodes) ?? '')

  const zoneNodes = Object.fromEntries(
    queryNodes(nodes, { type: 'zone' }).map((node) => [node.id, node]),
  )
  const openRooms = openAirRoomIds(zoneNodes)
  const groups = openPlanRoomGroups(zoneNodes, openRooms)
  const zones: RoomZone[] = []
  const point = new Vector3()
  for (const id of zoneIds) {
    yield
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
      open: openRooms.has(id),
      group: groups.get(id),
    })
  }
  if (!zones.length) return null

  for (const zone of zones.slice()) {
    for (const link of links.get(zone.levelIndex) ?? []) {
      yield
      zones.push({
        ...zone,
        id: `${link.linkedLevelId}:${zone.id}`,
        group: zone.group ? `${link.linkedLevelId}:${zone.group}` : undefined,
        polygon: link.ring(zone.polygon),
        holes: zone.holes?.map(link.ring),
        levelIndex: link.levelIndex,
      })
    }
  }

  const verticalOpenings = yield* liveVerticalOpenings(nodes, levelIndex)
  const covers: RoomSceneInput['covers'] = []
  for (const [type, kind] of Object.entries(COVER_TYPES)) {
    for (const id of sceneRegistry.byType[type] ?? []) {
      yield
      const registered = sceneRegistry.nodes.get(id)
      if (!registered) continue
      const object = registered.userData.compilerStandIn
        ? compiledRoomObject(registered as CompilerStandIn)
        : registered
      const index = ownerLevel(id)
      const node = nodes[id as AnyNodeId]
      const cuts = isNativeSlab(node) || node?.type === 'ceiling' ? node.holes : undefined
      const frame = index === undefined ? undefined : sceneRegistry.nodes.get(ids[index]!)
      let holes: [number, number][][] | undefined
      if (cuts?.length && frame && index !== undefined) {
        frame.updateWorldMatrix(true, false)
        holes = cuts
          .filter((ring) => ring.length >= 3)
          .map((ring) => transformRing(frame.matrixWorld, ring))
        for (const polygon of holes)
          verticalOpenings.push({ levelIndex: index, direction: kind === 'slab' ? -1 : 1, polygon })
      }
      covers.push({ object, kind, levelIndex: index, holes })
      if (index === undefined) continue
      for (const link of links.get(index) ?? []) {
        yield
        covers.push({
          object,
          kind,
          instance: link,
          levelIndex: link.levelIndex,
          holes: holes?.map(link.ring),
        })
      }
    }
  }
  for (const opening of verticalOpenings.slice()) {
    for (const link of links.get(opening.levelIndex) ?? []) {
      yield
      verticalOpenings.push({
        ...opening,
        levelIndex: link.levelIndex,
        polygon: link.ring(opening.polygon),
        holes: opening.holes?.map(link.ring),
      })
    }
  }
  const documentWalls = yield* documentWallCache.readSteps(nodes, ids)
  const documentWallIds = new Set(documentWalls.map((wall) => wall.id))
  for (const wall of documentWalls.slice()) {
    for (const link of links.get(wall.levelIndex) ?? []) {
      yield
      documentWalls.push(placeRoomWall(wall, link.levelIndex, link.linkedLevelId, link.transform))
    }
  }
  const walls: RoomSceneInput['walls'] = []
  for (const id of sceneRegistry.byType.wall ?? []) {
    yield
    if (documentWallIds.has(id)) continue
    const object = sceneRegistry.nodes.get(id)
    if (!object) continue
    const wallLevel = levelIndex.get(nodes[id as AnyNodeId]?.parentId ?? '') ?? 0
    const registered = new Set(
      queryNodes(nodes, { parentId: id }).map((child) => sceneRegistry.nodes.get(child.id)),
    )
    // Doors, windows and items hang under their wall: a closed leaf mustn't close its doorway.
    for (const mesh of meshesOf(object, (child) => registered.has(child)))
      walls.push({ object: mesh, levelIndex: wallLevel })
  }
  for (const wall of walls.slice()) {
    for (const link of links.get(wall.levelIndex) ?? []) {
      yield
      walls.push({ object: wall.object, levelIndex: link.levelIndex, instance: link })
    }
  }
  const openings: RoomOpeningRoot[] = []
  for (const node of queryNodes(nodes, { type: ['door', 'window'] })) {
    yield
    if (!isNativeDoor(node) && !isNativeWindow(node)) continue
    const parent = nodes[node.parentId as AnyNodeId]
    if (
      isNativeWall(parent) ? documentWallIds.has(parent.id) : usesDocumentRoomGeometry(node, nodes)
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
      if (object?.userData.compilerStandIn && node.source) {
        const frame = object as CompilerStandIn
        const first = frame.compiler.identity.nodes.get(node.id)?.values().next().value
        if (
          !first ||
          !frame.compiler.identity.slots.get(first)?.primitive.part.metadata?.authoredMaterial
        )
          continue
      }
      if (object)
        openings.push({
          id: node.id,
          kind: node.type,
          object: object.userData.compilerStandIn
            ? compiledRoomObject(object as CompilerStandIn)
            : object,
        })
    }
  }
  for (const opening of openings.slice()) {
    for (const link of links.get(ownerLevel(opening.id) ?? -1) ?? []) {
      yield
      openings.push({
        id: opening.id,
        kind: opening.kind,
        instance: link,
        get object() {
          return opening.object
        },
      })
    }
  }

  // Repeated lights share the prototype switch key, never its position or spotlight direction.
  const repeats: { lamp: RoomLamp; link: LinkedFloor }[] = []
  const lamps = feedLamps((light, lamp) => {
    if (!links.size) return
    for (const link of links.get(ownerLevel(light.nodeId ?? light.key) ?? -1) ?? [])
      repeats.push({ lamp, link })
  })
  for (const { lamp, link } of repeats) {
    yield
    lamps.push({
      ...lamp,
      position: lamp.position.clone().applyMatrix4(link.transform),
      spot: lamp.spot && {
        ...lamp.spot,
        direction: lamp.spot.direction.clone().transformDirection(link.transform),
      },
    })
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
    glazedWalls: documentWalls.filter(({ wall }) => glazedFacade(wall)),
    openings,
    lamps,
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
export function restRoomLevels(
  live: boolean,
  root: Object3D | null,
  bakedObjects?: readonly (Object3D | undefined)[],
): () => void {
  const elevations = live ? getLevelElevations(useScene.document.retainedView().nodes) : null
  const ids = live ? liveLevels().ids : []
  // The observer refreshes this list when the baked tree changes. Walking
  // and recomposing the entire GLB on every slice can consume the slice
  // before the daylight solver advances. Only moved floors need refitting.
  const objects = live
    ? ids.map((id) => sceneRegistry.nodes.get(id))
    : (bakedObjects ?? bakedLevelObjects(root))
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
  const node = id ? useScene.document.retainedView().nodes[id as AnyNodeId] : undefined
  if (!node || object.userData.compilerStandIn) return () => {}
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
  if (isNativeWindow(node)) poseWindowMovingParts(node, object, 0)
  if (isNativeDoor(node)) {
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
  const node = useScene.document.retainedView().nodes[id as AnyNodeId] as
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
