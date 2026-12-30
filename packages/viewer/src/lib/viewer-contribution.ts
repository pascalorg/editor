import { type AnyNode, nodeRegistry } from '@pascal-app/core'
import type { Box3, Object3D } from 'three'

type Point2 = readonly [number, number]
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
