import {
  type AnyNode,
  type DoorNode,
  getWallThickness,
  isCircularOpening,
  isNativeDoor,
  sceneRegistry,
  useDrawnOverrides,
  useInteractive,
  type WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import type { Aperture, WorldBox } from '../../engine/portal-graph'
import { validBounds } from '../../engine/portal-graph'
import { compiledSurfaces } from './compiled-surfaces'
import type { InteriorCullViewerState } from './interior-cull/cull-view'
import { opaqueFloorMaterial } from './interior-cull/floor-occlusion'
import { computeLevelWorldHullBox } from './interior-cull/level-hull'
import { EDGE_GUARD } from './interior-cull/plate-coverage'

/** A shut door stops hiding the room behind it from this close, beyond the 2.5 m reach of `E`. */
export const DOOR_PREOPEN_M = 3.5

/** Radians, or the share of a slide. Below it the leaf still covers its frame. */
const SHUT = 1e-3

/** Doors whose recipe builds one rigid leaf, or pair, across the whole frame when shut. A barn
 * leaf hangs clear of the wall, and folding, sliding and garage leaves are split by joints. */
const FILLING_LEAVES: ReadonlySet<string> = new Set(['hinged', 'double', 'french', 'pocket'])

type Nodes = Readonly<Record<string, AnyNode | undefined>>
type WorldPoint = readonly [number, number, number]
type Interactive = ReturnType<typeof useInteractive.getState>
export type OpeningStates = Pick<Interactive, 'doors' | 'doorAnimations'>

/** From the document alone: a solid leaf that fills its cut, whatever its position now. */
export function isOpaqueLeafDoor(node: AnyNode | undefined): node is DoorNode {
  return (
    isNativeDoor(node) &&
    node.visible !== false &&
    node.openingKind !== 'opening' &&
    ((node.openingShape ?? 'rectangle') === 'rectangle' || isCircularOpening(node)) &&
    FILLING_LEAVES.has(node.doorType ?? 'hinged') &&
    !node.source &&
    !node.roofSegmentId &&
    !node.sidelightLeft &&
    !node.sidelightRight &&
    !node.transomHeight &&
    !!node.segments?.length &&
    node.segments.every(({ type }) => type === 'panel')
  )
}

/** Opens on the frame the swing is asked for, before the leaf has moved. */
export function isDoorShut(door: DoorNode, { doors, doorAnimations }: OpeningStates): boolean {
  if (door.id in doorAnimations) return false
  const shown = doors[door.id]
  return (
    Math.abs(shown?.swingAngle ?? door.swingAngle ?? 0) <= SHUT &&
    Math.abs(shown?.operationState ?? door.operationState ?? 0) <= SHUT
  )
}

export function distanceToBounds(eye: WorldPoint, b: WorldBox): number {
  return Math.hypot(
    Math.max(b[0] - eye[0], 0, eye[0] - b[3]),
    Math.max(b[1] - eye[1], 0, eye[1] - b[4]),
    Math.max(b[2] - eye[2], 0, eye[2] - b[5]),
  )
}

/** A straight, solid wall that reaches the ceiling, so light only passes through its children. */
export function isPlainWall(wall: WallNode, storeyHeight: number): boolean {
  return (
    wall.visible !== false &&
    wall.wallType !== 'curtain' &&
    wall.wallType !== 'railing' &&
    !wall.curveOffset &&
    !wall.supportOffset &&
    !wall.endHeightOffset &&
    (wall.height === undefined || wall.height >= storeyHeight)
  )
}

function doorsShutBeyondReach(
  ids: readonly string[],
  nodes: Nodes,
  states: OpeningStates,
  eye: WorldPoint,
  bounds: WorldBox | undefined,
) {
  return (
    !!bounds &&
    validBounds(bounds) &&
    distanceToBounds(eye, bounds) >= DOOR_PREOPEN_M &&
    ids.every((id) => {
      const door = nodes[id]
      return isOpaqueLeafDoor(door) && isDoorShut(door, states)
    })
  )
}

/** Whether a wall hides the room behind it: only solid doors, all of them shut, none within reach. */
export function isWallClosedOpaqueDoor(
  wall: WallNode,
  nodes: Nodes,
  interactive: OpeningStates,
  eyeWorld: WorldPoint,
  doorBounds: WorldBox | undefined,
  storeyHeight = 0,
): boolean {
  return (
    !!wall.children?.length &&
    isPlainWall(wall, storeyHeight) &&
    doorsShutBeyondReach(wall.children, nodes, interactive, eyeWorld, doorBounds)
  )
}

/** The full storey height of a straight wall, which holds whatever can be seen through it. */
export function wallPortalBounds(
  wall: WallNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  levelMode: InteriorCullViewerState['levelMode'],
): WorldBox | undefined {
  if (wall.curveOffset || wall.supportOffset || wall.endHeightOffset) return
  const [ax, az] = wall.start
  const [bx, bz] = wall.end
  const reach = getWallThickness(wall) + EDGE_GUARD
  const ring = {
    minX: Math.min(ax, bx) - reach,
    maxX: Math.max(ax, bx) + reach,
    minZ: Math.min(az, bz) - reach,
    maxZ: Math.max(az, bz) + reach,
  }
  const box = computeLevelWorldHullBox(levelId, ring, nodes, levelMode, new THREE.Box3())
  return box.isEmpty() ? undefined : [...box.min.toArray(), ...box.max.toArray()]
}

/** Every material an opening is drawn with, or undefined until its parts have arrived. */
export function drawnMaterials(
  id: string,
): { slot: unknown; material: THREE.Material }[] | undefined {
  const root = sceneRegistry.nodes.get(id)
  for (let object = root ?? null; object; object = object.parent) if (!object.visible) return
  if (!root) return
  const parts: { slot: unknown; material: THREE.Material }[] = []
  if (root instanceof CompilerStandIn) {
    for (const { slotId, materials } of compiledSurfaces(root))
      for (const material of materials) parts.push({ slot: slotId, material })
    return parts.length ? parts : undefined
  }
  const visit = (object: THREE.Object3D) => {
    if (object.name === 'cutout' || !object.visible) return
    if (object instanceof THREE.Mesh && object.geometry.attributes.position?.count) {
      const slot = object.userData.slotId
      for (const material of [object.material].flat()) parts.push({ slot, material })
    }
    for (const child of object.children) visit(child)
  }
  // The root is a hit box without a picture.
  for (const child of root.children) visit(child)
  return parts.length ? parts : undefined
}

/**
 * An opaque material ignores the alpha of its colour graph, so only a discard could open it, and no
 * material of the viewer's own cache has one there.
 */
export function opaqueSurface(material: THREE.Material): boolean {
  const painted = 'colorNode' in material && material.colorNode
  return opaqueFloorMaterial(
    painted && material.userData.__pascalCachedMaterial
      ? Object.create(material, { colorNode: { value: null } })
      : material,
  )
}

/** A panel may be painted with glass, and a leaf still being built leaves its cut open. */
export function isOpaqueLeafDrawn(id: string): boolean {
  const parts = drawnMaterials(id)
  return (
    !!parts?.some(({ slot }) => slot === 'panel') &&
    parts.every(({ slot, material }) => slot === 'hardware' || opaqueSurface(material))
  )
}

/** Read again on every traversal, so neither a swing nor a step closer waits for a new graph. */
export function createClosedDoorPolicy(nodes: Nodes, isDrawn = isOpaqueLeafDrawn) {
  const interactive = useInteractive.getState()
  const { overrides } = useDrawnOverrides.getState()
  const drawn = new Map<string, boolean>()
  return ({ kind, openings, bounds }: Aperture, { pose }: { pose: WorldPoint }): boolean => {
    if (kind !== 'door' || !openings?.length) return false
    if (!doorsShutBeyondReach(openings, nodes, interactive, pose, bounds)) return false
    return openings.every((id) => {
      if (overrides.has(id)) return false
      let opaque = drawn.get(id)
      if (opaque === undefined) {
        opaque = isDrawn(id)
        drawn.set(id, opaque)
      }
      return opaque
    })
  }
}
