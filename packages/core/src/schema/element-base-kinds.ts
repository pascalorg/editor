import type { ElementClassName } from './element-class-names'

type Frame = 'level-path' | 'level-polygon' | 'placed' | 'part' | 'feature'
type Trait =
  | 'ownDatum'
  | 'explicitIntent'
  | 'slabSupport'
  | 'wallCut'
  | 'verticalTravel'
  | 'flight'
  | 'roofSurface'
  | 'canopy'
  | 'outlets'
  | 'path'
  | 'polygon'
  | 'assembly'
  | 'layered'
  | 'sectioned'
  | 'aperture'
  | 'profile'
  | 'ports'
  | 'joins'
export type ElementBaseKind = {
  readonly frame: Frame
  readonly traits: readonly Trait[]
  readonly recipes: readonly string[]
  readonly bimClass: ElementClassName
  readonly classVariant?: Readonly<{ field: string; value: string; bimClass: ElementClassName }>
  readonly predefinedType?: string
  readonly version: number
}

function kind<const T extends readonly Trait[]>(
  bimClass: ElementClassName,
  version: number,
  frame: Frame,
  traits: T,
  recipe: string = bimClass,
  predefinedType?: string,
): Omit<ElementBaseKind, 'traits'> & { readonly traits: T } {
  return Object.freeze({
    bimClass,
    version,
    frame,
    traits: Object.freeze(traits),
    recipes: Object.freeze([recipe]),
    predefinedType,
  })
}

/** Historical boundaries are fixed even when a later release adds another step. */
export const ELEMENT_ACTIVATIONS = Object.freeze({
  slab: kind('slab', 2, 'level-polygon', ['layered', 'polygon', 'ownDatum', 'explicitIntent']),
  column: kind('column', 4, 'placed', ['sectioned', 'profile', 'ownDatum', 'slabSupport']),
  beam: kind('beam', 2, 'level-path', [
    'path',
    'profile',
    'sectioned',
    'ownDatum',
    'slabSupport',
    'explicitIntent',
  ]),
  roof: kind('roof', 5, 'placed', ['layered', 'assembly', 'canopy']),
  'roof-segment': kind('slab', 8, 'part', ['roofSurface'], 'roof-segment', 'ROOF'),
  gutter: kind('pipe-segment', 6, 'feature', ['ports', 'outlets'], 'gutter', 'GUTTER'),
  downspout: kind('pipe-segment', 4, 'feature', ['ports'], 'downspout', 'RIGIDSEGMENT'),
  'roof-vent': Object.freeze({
    ...kind('air-terminal', 1, 'feature', [], 'roof-vent', 'USERDEFINED'),
    recipes: Object.freeze(['box-vent', 'eyebrow-vent', 'ridge-vent', 'turbine-vent']),
  }),
  cupola: kind('discrete-accessory', 6, 'feature', [], 'cupola', 'USERDEFINED'),
  chimney: kind('chimney', 3, 'feature', []),
  'solar-panel': kind('solar-device', 3, 'feature', [], 'solar-panel'),
  skylight: kind('window', 3, 'feature', ['aperture'], 'skylight'),
  wall: kind('wall', 13, 'level-path', [
    'path',
    'assembly',
    'layered',
    'joins',
    'slabSupport',
    'explicitIntent',
  ]),
  window: kind('window', 5, 'feature', ['aperture', 'wallCut', 'explicitIntent']),
  door: kind('door', 3, 'feature', ['aperture', 'wallCut', 'explicitIntent']),
  'pipe-segment': kind('pipe-segment', 4, 'level-path', ['path', 'profile', 'ports']),
  'duct-segment': kind('duct-segment', 4, 'level-path', ['path', 'profile', 'ports']),
  'pipe-fitting': kind('pipe-fitting', 4, 'placed', ['profile', 'ports']),
  'duct-fitting': kind('duct-fitting', 5, 'placed', ['profile', 'ports']),
  'pipe-trap': kind('pipe-fitting', 4, 'placed', ['profile', 'ports'], 'pipe-trap'),
  'duct-terminal': kind('air-terminal', 4, 'placed', ['profile', 'ports'], 'duct-terminal'),
  'hvac-equipment': kind('unitary-equipment', 4, 'placed', ['profile', 'ports'], 'hvac-equipment'),
  lineset: kind('pipe-segment', 3, 'level-path', ['path', 'profile', 'ports'], 'lineset'),
  'liquid-line': kind('pipe-segment', 3, 'level-path', ['path', 'profile', 'ports'], 'liquid-line'),
  stair: kind('stair', 3, 'placed', ['assembly', 'verticalTravel', 'slabSupport']),
  'stair-segment': Object.freeze({
    ...kind('stair-flight', 3, 'part', ['flight'], 'stair-segment'),
    classVariant: Object.freeze({ field: 'segmentType', value: 'landing', bimClass: 'slab' }),
  }),
  elevator: kind('transport-element', 3, 'placed', ['verticalTravel'], 'elevator', 'ELEVATOR'),
})
export type ElementBaseSlug = keyof typeof ELEMENT_ACTIVATIONS
export type ElementBaseKinds = Readonly<Partial<Record<ElementBaseSlug, ElementBaseKind>>>
export function elementBaseKinds(...slugs: ElementBaseSlug[]): ElementBaseKinds {
  return Object.freeze(Object.fromEntries(slugs.map((slug) => [slug, ELEMENT_ACTIVATIONS[slug]])))
}
export const ELEMENT_BASE_KINDS = elementBaseKinds(
  'stair',
  'stair-segment',
  'elevator',
  'wall',
  'door',
  'window',
  'roof',
  'roof-segment',
  'gutter',
  'downspout',
  'roof-vent',
  'cupola',
  'chimney',
  'solar-panel',
  'skylight',
  'slab',
  'column',
  'beam',
  'pipe-segment',
  'duct-segment',
  'pipe-fitting',
  'duct-fitting',
  'pipe-trap',
  'duct-terminal',
  'hvac-equipment',
  'lineset',
  'liquid-line',
)
export function elementBaseKind(slug: unknown, kinds = ELEMENT_BASE_KINDS) {
  return typeof slug === 'string' && Object.hasOwn(kinds, slug)
    ? kinds[slug as ElementBaseSlug]
    : undefined
}
export function isNativeConstruction(
  node: unknown,
): node is { shapeSource: { kind: 'native'; recipeId: string } } {
  return (node as { shapeSource?: { kind?: unknown } } | null)?.shapeSource?.kind === 'native'
}
export function nativeKindFor(
  bimClass: ElementClassName,
  recipeId: string,
  kinds = ELEMENT_BASE_KINDS,
) {
  const match = Object.entries(kinds).find(
    ([, entry]) =>
      (entry.bimClass === bimClass || entry.classVariant?.bimClass === bimClass) &&
      entry.recipes.includes(recipeId),
  )
  if (!match) throw new Error(`No native construction for ${bimClass} with recipe ${recipeId}`)
  return match[0] as ElementBaseSlug
}

// Historical repair and unversioned drafts run before a marker exists. A
// general occurrence always has containment, even when its shape is inherited.
export function nativeRecord(node: { type?: unknown }) {
  return (
    isNativeConstruction(node) ||
    (!('containedIn' in node) && !('shapeSource' in node) && !('typeId' in node))
  )
}

function nativeGuard<T extends { type: string }>(slug: T['type']) {
  return (node: { type?: unknown } | null | undefined): node is T =>
    node?.type === slug && nativeRecord(node)
}
export const isNativeChimney = nativeGuard<import('./nodes/chimney').ChimneyNode>('chimney')
export const isNativeSlab = nativeGuard<import('./nodes/slab').SlabNode>('slab')
export const isNativeColumn = nativeGuard<import('./nodes/column').ColumnNode>('column')
export const isNativeWall = nativeGuard<import('./nodes/wall').WallNode>('wall')
export const isNativeDoor = nativeGuard<import('./nodes/door').DoorNode>('door')
export const isNativeWindow = nativeGuard<import('./nodes/window').WindowNode>('window')
export const isNativeBeam = nativeGuard<import('./nodes/beam').BeamNode>('beam')
export const isNativeStair = nativeGuard<import('./nodes/stair').StairNode>('stair')
export const isNativeStairSegment =
  nativeGuard<import('./nodes/stair-segment').StairSegmentNode>('stair-segment')
export const isNativeElevator = nativeGuard<import('./nodes/elevator').ElevatorNode>('elevator')
export const isNativeRoof = nativeGuard<import('./nodes/roof').RoofNode>('roof')
export const isNativeRoofSegment =
  nativeGuard<import('./nodes/roof-segment').RoofSegmentNode>('roof-segment')
export const isNativeGutter = nativeGuard<import('./nodes/gutter').GutterNode>('gutter')

export const isNativePipeSegment =
  nativeGuard<import('./nodes/pipe-segment').PipeSegmentNode>('pipe-segment')
export const isNativeDuctSegment =
  nativeGuard<import('./nodes/duct-segment').DuctSegmentNode>('duct-segment')

type TraitNodes = {
  [T in Trait]: Extract<
    import('./types').AnyNode,
    {
      type: {
        [K in ElementBaseSlug]: T extends (typeof ELEMENT_ACTIVATIONS)[K]['traits'][number]
          ? K
          : never
      }[ElementBaseSlug]
      shapeSource: { kind: 'native' }
    }
  >
}

const traitsByKind = new Map(
  Object.entries(ELEMENT_BASE_KINDS).map(([slug, entry]) => [slug, new Set(entry.traits)]),
)
/** Capability selection works before and after the native marker is materialised. */
export function hasNativeTrait<K extends keyof TraitNodes>(
  node: { type?: unknown } | null | undefined,
  trait: K,
): node is TraitNodes[K] {
  return (
    !!node &&
    typeof node.type === 'string' &&
    traitsByKind.get(node.type)?.has(trait) === true &&
    nativeRecord(node)
  )
}

/** The layered construction describes a solid body. Open variants keep
 * their posts or framing as the source of the outside dimensions. */
export function takesLayers(node: { type?: unknown }) {
  return (
    hasNativeTrait(node, 'layered') &&
    (!isNativeWall(node) || !node.wallType || node.wallType === 'standard')
  )
}

/** Shared by headless edits and geometry. A layer stack grows inward
 * from the declared face of the extrusion. */
export const ELEMENT_RECIPES: Readonly<Record<string, { layers?: 'top' | 'front' }>> =
  Object.freeze({
    'pascal:box': {},
    'pascal:cut-stock': {},
    'pascal:equipment-rack': {},
    'pascal:cable-tray': {},
    'pascal:extruded-slab': { layers: 'top' },
    'pascal:extruded-plate': { layers: 'front' },
    'pascal:framed-opening': {},
    'pascal:extruded-profile': {},
  })
