import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  openAirRoomIds,
  openPlanRoomGroups,
  queryNodes,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Box3, Color, type Material, MathUtils, Mesh, Object3D, Vector3 } from 'three'
import { materialEmissive, smoothstep, uniform, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { poseDoorMovingParts } from '../../systems/door/door-recipe'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { poseWindowMovingParts } from '../../systems/window/window-pose'
import { isHighlight } from '../editor-highlight'
import { setSurfaceRaycastLayers } from '../layers'
import { documentRoomOpening } from './document-openings'
import { DocumentWallCache } from './document-wall-cache'
import { usesDocumentRoomGeometry } from './document-walls'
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

  const covers: RoomSceneInput['covers'] = []
  for (const [type, kind] of Object.entries(COVER_TYPES)) {
    for (const id of sceneRegistry.byType[type] ?? []) {
      yield
      const object = sceneRegistry.nodes.get(id)
      if (object)
        covers.push({
          object: object.userData.compilerStandIn
            ? compiledRoomObject(object as CompilerStandIn)
            : object,
          kind,
        })
    }
  }
  const documentWalls = yield* documentWallCache.readSteps(nodes, ids)
  const documentWallIds = new Set(documentWalls.map((wall) => wall.id))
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

  const bounds = new Box3()
  for (const zone of zones)
    for (const [x, z] of zone.polygon) bounds.expandByPoint(point.set(x, 0, z))
  return {
    bounds,
    levels,
    zones,
    covers,
    walls,
    documentWalls,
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
  const wallRoots: Object3D[] = []
  const openings: RoomOpeningRoot[] = []
  root.traverse((object) => {
    const extras = object.userData as BakedExtras
    switch (extras.kind) {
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
    (material.emissiveIntensity ?? 1) > 0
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
    if (key === 'type' || key === 'uuid' || key === 'id' || key === 'defines') continue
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

type LampEmitter = {
  original: Material | Material[]
  installed: Material | Material[]
  clones: Material[]
  on: ReturnType<typeof uniform>
}
const lampEmitters = new Map<Mesh, LampEmitter>()
const compiledLamps = new Map<
  CompilerStandIn,
  { parts?: object; on: ReturnType<typeof uniform>; release: () => void }
>()

/** What a lamp can be a part of. A storey or a wall only carries it, beside other lamps. */
const LAMP_HOSTS = ['item', 'door', 'window'] as const
function isLampHost(object: Object3D): boolean {
  const id = object.userData.compilerStandIn
    ? (object as CompilerStandIn).nodeId
    : sceneRegistry.mountedId(object)
  return !!id && LAMP_HOSTS.some((kind) => sceneRegistry.byType[kind]?.has(id))
}

/**
 * Lamp shades and bulbs follow their own lamp (the enhanced viewer's isolated emitters): each
 * lamp's emissive meshes get private materials whose emission follows that lamp's switch. A light
 * can sit on a child item while the glowing mesh belongs to its parent item: search the item, then
 * its nearest item ancestor. Re-installed if the item swaps its materials.
 */
export function syncLampEmitters(): void {
  const active = new Set<CompilerStandIn>()
  for (const feed of lampFeeds) {
    for (const light of feed.lights()) {
      const root =
        light.object ?? (light.nodeId ? sceneRegistry.nodes.get(light.nodeId) : undefined)
      if (!root) continue
      if (root.userData.compilerStandIn) {
        const frame = root as CompilerStandIn
        const parts = frame.compiler.identity.nodes.get(frame.nodeId)
        active.add(frame)
        let lamp = compiledLamps.get(frame)
        if (!lamp || lamp.parts !== parts) {
          lamp?.release()
          const on = uniform(0)
          const release = frame.compiler.previewDraws(frame.nodeId, (_, entry) => {
            if (!isEmitter(entry.material as EmitterMaterial)) return
            const material = lampEmitterMaterial(entry.material as EmitterMaterial, on)
            return { material, dispose: () => material.dispose() }
          })
          lamp = { parts, release, on }
          compiledLamps.set(frame, lamp)
        }
        lamp.on.value = feed.intensity(light) > 0 ? 1 : 0
        continue
      }
      let meshes = emissiveMeshes(root)
      for (let parent = root.parent; !meshes.length && parent; parent = parent.parent) {
        const extras = parent.userData as { pascalId?: string; kind?: string }
        if (extras.pascalId || isLampHost(parent)) {
          if (extras.kind === undefined || extras.kind === 'item') meshes = emissiveMeshes(parent)
          break
        }
      }
      const on = feed.intensity(light) > 0 ? 1 : 0
      for (const mesh of meshes) {
        let emitter = lampEmitters.get(mesh)
        if (emitter && mesh.material !== emitter.installed) {
          for (const clone of emitter.clones) clone.dispose()
          emitter = undefined
        }
        if (!emitter) {
          const lit = uniform(on)
          const originals = (
            Array.isArray(mesh.material) ? mesh.material : [mesh.material]
          ) as EmitterMaterial[]
          const clones: Material[] = []
          const next = originals.map((material) => {
            if (!isEmitter(material)) return material
            const clone = lampEmitterMaterial(material, lit)
            clones.push(clone)
            return clone
          })
          const installed = Array.isArray(mesh.material) ? next : next[0]!
          emitter = { original: mesh.material, installed, clones, on: lit }
          lampEmitters.set(mesh, emitter)
          mesh.material = installed
        }
        emitter.on.value = on
      }
    }
  }
  for (const [frame, lamp] of compiledLamps)
    if (!active.has(frame)) {
      lamp.release()
      compiledLamps.delete(frame)
    }
}

/** The lamps' own materials back (the daylight look left). */
export function restoreLampEmitters(): void {
  for (const lamp of compiledLamps.values()) lamp.release()
  compiledLamps.clear()
  for (const [mesh, emitter] of lampEmitters) {
    if (mesh.material === emitter.installed) mesh.material = emitter.original
    for (const clone of emitter.clones) clone.dispose()
  }
  lampEmitters.clear()
}
