import { type DrawnOutline, type MessageDescriptor, nodeRegistry } from '@pascal-app/core'
import { outlineExtension } from './drawing-outline-extension'
export type ContinuationContext = 'wall' | 'fence' | 'point' | 'cabinet' | 'canopy'
export type ContinuationMode = string

export const CONTINUATION_PROFILES: Record<
  ContinuationContext,
  {
    options: ContinuationMode[]
    default: ContinuationMode
    labels: Record<string, MessageDescriptor>
    icons: Record<string, string>
    /**
     * Picked once from the Build panel before drawing (`wall-draw-variant.ts`),
     * never cycled by C or a HUD chip mid-draw.
     */
    chosenInPanel?: boolean
    /** The outline each mode draws, for a kind on the drawing family. */
    outlines?: Readonly<Record<ContinuationMode, DrawnOutline['source']>>
    /** What T goes through, as it is named: C cycles only the modes that share the first one. */
    shapes?: Readonly<Record<ContinuationMode, MessageDescriptor>>
  }
> = {
  // The wall tool's drawing mode: a chain that closes into a room ('room', the
  // Build panel's Polygon), one wall per two clicks ('single', Walls), or a
  // two-corner box of four walls ('rectangle', Rectangle). The last one picked
  // is what B arms; Rectangle until one is.
  wall: {
    options: ['room', 'single', 'rectangle'],
    default: 'rectangle',
    labels: {
      room: /* i18n */ { id: 'editor.lib.continuation.polygonRoom', message: 'Polygon room' },
      single: /* i18n */ { id: 'editor.lib.continuation.walls', message: 'Walls' },
      rectangle: /* i18n */ {
        id: 'editor.lib.continuation.rectangleRoom',
        message: 'Rectangle room',
      },
    },
    icons: { room: 'lucide:pentagon', single: 'lucide:minus', rectangle: 'lucide:square' },
    chosenInPanel: true,
    outlines: { room: 'polygon', single: 'line', rectangle: 'rectangle' },
  },
  fence: {
    options: ['single', 'continuous', 'curved', 'freehand'],
    default: 'continuous',
    labels: {
      continuous: /* i18n */ { id: 'editor.lib.continuation.continuous', message: 'Continuous' },
      single: /* i18n */ { id: 'editor.lib.continuation.singleFence', message: 'Single fence' },
      curved: /* i18n */ { id: 'editor.lib.continuation.curvedFence', message: 'Curved fence' },
      freehand: /* i18n */ {
        id: 'editor.lib.continuation.freehandFence',
        message: 'Freehand fence',
      },
    },
    icons: {
      continuous: 'lucide:waypoints',
      single: 'lucide:minus',
      curved: 'lucide:spline',
      freehand: 'lucide:scribble',
    },
    outlines: { continuous: 'polygon', single: 'line', curved: 'curve' },
    shapes: {
      continuous: /* i18n */ {
        id: 'editor.lib.continuation.fenceTypeStraight',
        message: 'Straight',
      },
      curved: /* i18n */ { id: 'editor.lib.continuation.fenceTypeCurved', message: 'Curved' },
      freehand: /* i18n */ { id: 'editor.lib.continuation.fenceTypeFreehand', message: 'Freehand' },
    },
  },
  point: {
    options: ['once', 'repeat'],
    default: 'once',
    labels: {
      once: /* i18n */ { id: 'editor.lib.continuation.placeOnce', message: 'Place once' },
      repeat: /* i18n */ { id: 'editor.lib.continuation.placeMultiple', message: 'Place multiple' },
    },
    icons: { once: 'lucide:target', repeat: 'lucide:copy-plus' },
  },
  cabinet: {
    options: ['single', 'continuous'],
    default: 'single',
    labels: {
      single: /* i18n */ { id: 'editor.lib.continuation.singleCabinet', message: 'Single cabinet' },
      continuous: /* i18n */ {
        id: 'editor.lib.continuation.continuousRun',
        message: 'Continuous run',
      },
    },
    icons: { single: 'lucide:minus', continuous: 'lucide:waypoints' },
  },
  canopy: {
    options: ['single', 'continuous'],
    default: 'single',
    labels: {
      single: /* i18n */ { id: 'editor.lib.continuation.singleCanopy', message: 'Single canopy' },
      continuous: /* i18n */ {
        id: 'editor.lib.continuation.continuousCanopy',
        message: 'Continuous canopy',
      },
    },
    icons: { single: 'lucide:minus', continuous: 'lucide:waypoints' },
  },
}

const POINT_KINDS = new Set(['item', 'door', 'window', 'shelf', 'column'])

export function nextContinuation(
  context: ContinuationContext,
  current: ContinuationMode,
): ContinuationMode {
  const profile = CONTINUATION_PROFILES[context]
  const own = Object.keys(profile.shapes ?? {}).slice(1)
  if (own.includes(current)) return current
  const options = profile.options.filter((option) => !own.includes(option))
  const index = options.indexOf(current)
  if (index === -1) return profile.default
  return options[(index + 1) % options.length] ?? profile.default
}

/** The next shape T draws, where the context has some: a mode without its own is of the first. */
export function nextShape(
  context: ContinuationContext | null,
  current: ContinuationMode,
): ContinuationMode | null {
  const shapes = Object.keys((context && CONTINUATION_PROFILES[context].shapes) ?? {})
  return shapes[(Math.max(0, shapes.indexOf(current)) + 1) % shapes.length] ?? null
}

/**
 * The context C and the HUD chip may cycle — null when there is none, or when
 * its mode is chosen in the Build panel instead.
 */
export function keyCyclableContinuationContext(
  context: ContinuationContext | null,
): ContinuationContext | null {
  return context && !CONTINUATION_PROFILES[context].chosenInPanel ? context : null
}

export function continuationContextOf(kind: string): ContinuationContext | null {
  if (kind === 'wall') return 'wall'
  if (kind === 'fence') return 'fence'
  if (kind === 'cabinet') return 'cabinet'
  const profile = outlineExtension(kind)?.continues
  if (typeof profile === 'string') return profile
  return nodeRegistry.get(kind)?.placement || POINT_KINDS.has(kind) ? 'point' : null
}
