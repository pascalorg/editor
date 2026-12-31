import {
  type AnyNode,
  type DrawnOutline,
  type FitContext,
  type Fitted,
  type MessageDescriptor,
  nodeRegistry,
  type PlacedDefinition,
  type placementEditPreview,
} from '@pascal-app/core'
import type { ComponentType } from 'react'
import type { ContinuationContext } from './continuation'
import type { DrawingPreview } from './drawing-family'
import type { LegRecipe } from './drawing-recipe'

export type OutlineSource = DrawnOutline['source']

/**
 * The outlines a draw-area kind takes besides the point by point polygon, as data: the shared
 * family owns every pick and snap. The first one that applies is the default.
 */
export type DrawingOutlineExtension = {
  outlines: readonly {
    source: OutlineSource
    /** Tool defaults that force this outline (a cone always follows a curved wall). */
    when?: Readonly<Record<string, unknown>>
    /** What to say over what this outline follows, while another one is being drawn. */
    otherwise?: MessageDescriptor
  }[]
  /** Snaps to, and picks from, the level below as well: what is drawn stands on its walls. */
  below?: boolean
  /** R turns the form over the outline by a quarter. */
  turns?: boolean
  /** Stays for the next one, always or according to the named continuation profile. */
  continues?: boolean | ContinuationContext
  /**
   * Its ends join what they land on: they catch corners and bodies, the whole drawing is planned
   * once when it is placed, and the tool stays in hand for the next one.
   */
  joins?: boolean
  /** What Tab does before anything is typed: opens the angle, or steps the next leg by 15° (default). */
  tab?: 'angle' | 'ray'
}
export const DRAWING_OUTLINE_EXTENSION_KEY = 'pascal:editor/drawing-outline'

export function outlineExtension(kind: string): DrawingOutlineExtension | undefined {
  return nodeRegistry.get(kind)?.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY] as
    | DrawingOutlineExtension
    | undefined
}

/** A leg is drawn by its recipe. Only a pickup uses its surface fit. */
export const DRAWING_LEG_EXTENSION_KEY = 'pascal:editor/drawing-leg'
export type LegPicture = {
  preview?: () => ReturnType<typeof placementEditPreview>
  selection?: string[]
}
export type LegMove<N = AnyNode> = Omit<PlacedDefinition<N>, 'fit'> & {
  fit: (
    node: N,
    input: FitContext<N> & {
      view?: '2d' | '3d'
      /** First contact on the original host, in that host's frame. */
      contact?: [number, number, number]
    },
  ) => Fitted<N> & LegPicture
}
export type DrawingLegExtension = {
  recipe: LegRecipe<any>
  move?: LegMove<any>
  Preview?: ComponentType<{ preview: DrawingPreview }>
}

export function legExtension(kind: string): DrawingLegExtension | undefined {
  return nodeRegistry.get(kind)?.extensions?.[DRAWING_LEG_EXTENSION_KEY] as
    | DrawingLegExtension
    | undefined
}

export function placementOf(definition: ReturnType<typeof nodeRegistry.get>) {
  return definition?.placement ?? (definition && legExtension(definition.kind)?.move)
}
