import {
  type AnyNode,
  type GroundRead,
  isNodeKindEnabled,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import type { Box3, BufferGeometry, Mesh, Object3D } from 'three'

type Point2 = readonly [number, number]
type Point3 = readonly [number, number, number]
type Nodes = Readonly<Record<string, AnyNode | undefined>>

/** A flat piece that keeps the rain off what is under it, in the metres of its level. */
export type RainPlate = {
  outline: readonly Point2[]
  holes?: readonly (readonly Point2[])[]
  low: number
  high: number
  /** It is walked on: the one of the lowest storey has nothing indoors under it. */
  floor?: boolean
}

/** A flat solid of the house, in the metres of its level: what light does not go through. */
export type SolidPlate = {
  outline: readonly Point2[]
  holes?: readonly (readonly Point2[])[]
  low: number
  high: number
  /** The side that is looked at. A plate too thin to be sampled is thickened away from it. */
  face: 'top' | 'bottom'
  /** It is walked on: the stairs and lifts that go through it are cut out of it. */
  floor?: boolean
  /** There is water over it. */
  pool?: boolean
}

/** A piece of furniture seen from across a street. */
export type FurnitureProxy = {
  /** Width, height and depth, in metres. */
  size: readonly [number, number, number]
  /** Its finish until its model is there to be read. */
  color?: string
}

/** A solid that stops a walker, or a surface to walk on, in the frame of the Site it stands on. */
export type WalkObstacle = {
  bounds: Box3
  /** An open sheet to walk on (a bed's soil), not a solid to be kept out of. */
  surface: boolean
  /** Built once the walk comes near, a step at a time: positions and normals, with no index. */
  extract: () => Generator<true, BufferGeometry | null>
}

/** The same object for every node of a Site that is read in one go. */
export type WalkObstacleContext = {
  nodes: Readonly<Record<string, AnyNode>>
  ground: GroundRead
}

/** A ring that the ground stands open over, in the plan of the Site. */
export type GroundOpening = {
  outline: readonly Point2[]
  /** Height in the world of the floor in it. The ground stays closed where that is no lower. */
  floor: number
}

export type GroundOpeningContext = {
  nodes: Readonly<Record<string, AnyNode>>
  /** Height in the world of a level's own zero. */
  levelY: (levelId: string | null) => number
  /** Height in the world of the lowest point that a node is drawn with. Null before it is mounted. */
  bottomOf: (nodeId: string) => number | null
}

/** What tells of a thing whether it is a plant: what it is called, filed under and made of. */
export type ThingLabels = {
  names: readonly (string | undefined)[]
  category?: string
  tags?: readonly string[]
  parts?: readonly { id: string; label: string }[]
}

/** What a kind tells the viewer of itself, as `extensions['pascal:viewer']` of its definition. */
export type ViewerContribution = {
  /** One of `VIEWER_FAMILIES`. Null leaves the kind out of them. */
  family?: string | null
  /** A visitor opens and closes it: its solid and its pipelines change while the house stands. */
  opens?: true
  /** What it keeps the rain off: a plate, or what the triangles of its model cover. */
  rainShelter?: 'model' | ((node: AnyNode, nodes: Nodes) => RainPlate | null)
  /**
   * The triangles that keep the rain off, for a kind whose model comes frames after the document:
   * their corners, three by three, in the metres of the level.
   */
  rainCover?: (node: AnyNode, nodes: Nodes) => readonly Point3[]
  /** The solid that a node is to the distance field. */
  solidPlate?: (node: AnyNode, nodes: Nodes) => SolidPlate | null
  /** Its meshes are its solid in the distance field, where the document gives it none. */
  solidMeshes?: true
  /** What it is in a room behind a far pane. Null for what is no furniture. */
  furniture?: (node: AnyNode) => FurnitureProxy | null
  /** The line past which its ground is not drawn, in the plan of the node. */
  lot?: (node: AnyNode) => readonly Point2[]
  /** Water sheets owned by a mounted node for underwater detection (`open` = sea/pond, else basin). */
  waterBodies?: (
    node: AnyNode,
    object: Object3D,
  ) => readonly { mesh: Mesh; open: boolean; bedY?: (surfaceY: number) => number }[]
  /** Preferred face side when sampling multi-part albedo for GI (`-1`, `0`, `1`). */
  albedoSide?: (node: AnyNode) => number | undefined
  /** What of it stops a walker, where its drawn meshes do not say so: a trunk under its leaves. */
  walkObstacles?: (node: AnyNode, context: WalkObstacleContext) => Iterable<WalkObstacle>
  /** Names of its meshes that are only drawn, and neither stop a walker nor hold one up: water. */
  excludedColliderMeshes?: (name: string) => boolean
  /** Where it is dug into the ground: what is walked on there is the floor of it. */
  groundOpenings?: (node: AnyNode, context: GroundOpeningContext) => Iterable<GroundOpening>
  /** A car neither stands on it nor stops at it: a lawn, a pond, the marks of a zone. */
  drivenThrough?: true
  /** A node of it may be a plant, whose box is mostly air. */
  thingLabels?: (node: AnyNode) => ThingLabels
  /** How a camera frames it, for a kind that draws more than what it is. */
  framing?: {
    /** Whether it is worth a look by itself. Every node is, without this. */
    stands?: (node: AnyNode) => boolean
    expand: (bounds: Box3, object: Object3D) => void
  }
}

const read = (definition: { extensions?: Readonly<Record<string, unknown>> } | undefined) =>
  definition?.extensions?.['pascal:viewer'] as ViewerContribution | undefined

/** What the kind of a node tells the viewer. Undefined where no definition is registered. */
export const viewerContribution = (node: AnyNode) => read(nodeRegistry.forNode(node))

/** The same for a kind by its name, as a published scene has it. */
export const viewerContributionOfKind = (kind: string) => read(nodeRegistry.get(kind))

/** Whether the scene has the plugin of a kind. What is left of the others is neither drawn nor solid. */
export const isKindInstalled = (kind: string) =>
  isNodeKindEnabled(kind, useScene.getState().installedPlugins)

/** What the kind of a node tells a scene that has its plugin. */
export const installedContribution = (node: AnyNode) =>
  isKindInstalled(node.type) ? viewerContribution(node) : undefined

/** The same for a kind by its name. */
export const installedContributionOfKind = (kind: string) =>
  isKindInstalled(kind) ? viewerContributionOfKind(kind) : undefined
