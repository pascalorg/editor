import { z } from 'zod'
import { roofSurfaceFeatureAt } from '../intent/surface-charts'
import { spatialContainer } from '../registry/element-host'
import { surfaceHostOf } from '../registry/surface-host'
import { isConstructionPipe, type NodeSchema } from '../schema/construction'
import {
  ELEMENT_ACTIVATIONS,
  ELEMENT_BASE_KINDS,
  type ElementBaseKinds,
  elementBaseKind,
  isNativeConstruction,
} from '../schema/element-base-kinds'
import { FREE_ELEMENT_CLASS_SET, HELD_ELEMENT_CLASSES } from '../schema/element-class-names'
import { CommonProperties, constructionSchema } from '../schema/element-construction'
import { LegacyBeamNode } from '../schema/nodes/beam'
import { LegacyBoxVentNode } from '../schema/nodes/box-vent'
import { LegacyChimneyNode } from '../schema/nodes/chimney'
import { LegacyColumnNode } from '../schema/nodes/column'
import { LegacyCupolaNode } from '../schema/nodes/cupola'
import { LegacyDoorNode } from '../schema/nodes/door'
import { downspoutLink, LegacyDownspoutNode } from '../schema/nodes/downspout'
import { constructionTypeSchema } from '../schema/nodes/element'
import { LegacyElevatorNode } from '../schema/nodes/elevator'
import { LegacyEyebrowVentNode } from '../schema/nodes/eyebrow-vent'
import { LegacyGutterNode } from '../schema/nodes/gutter'
import { LegacyRidgeVentNode } from '../schema/nodes/ridge-vent'
import { LegacyRoofNode } from '../schema/nodes/roof'
import { LegacyRoofSegmentNode } from '../schema/nodes/roof-segment'
import { LegacySkylightNode } from '../schema/nodes/skylight'
import { LegacySlabNode } from '../schema/nodes/slab'
import { LegacySolarPanelNode } from '../schema/nodes/solar-panel'
import { LegacyStairNode } from '../schema/nodes/stair'
import { LegacyStairSegmentNode } from '../schema/nodes/stair-segment'
import { LegacyTurbineVentNode } from '../schema/nodes/turbine-vent'
import { LegacyWallNode } from '../schema/nodes/wall'
import { LegacyWindowNode } from '../schema/nodes/window'
import { AnyNode, nodeKindsOf } from '../schema/types'
import { roofFamily, roofRelations } from '../systems/roof/relationships'
import { structuralKinds, structuralRelations } from '../systems/structural-relations'
import { activationVersions, familyBaseline, retiredVent } from './family-versions'
import { parseStoredNode } from './stored-node'

type Raw = Record<string, unknown>
const originalSchemas: ReadonlyMap<string, NodeSchema> = new Map(
  AnyNode.options.flatMap((schema) => nodeKindsOf(schema).map((kind) => [kind, schema] as const)),
)
export const historicalDefaults = new Map<string, NodeSchema>([
  ['roof', LegacyRoofNode],
  ['roof-segment', LegacyRoofSegmentNode],
  ['gutter', LegacyGutterNode],
  ['downspout', LegacyDownspoutNode],
  ['stair', LegacyStairNode],
  ['stair-segment', LegacyStairSegmentNode],
  ['elevator', LegacyElevatorNode],
  ['slab', LegacySlabNode],
  ['column', LegacyColumnNode],
  ['wall', LegacyWallNode],
  ['door', LegacyDoorNode],
  ['window', LegacyWindowNode],
  ['beam', LegacyBeamNode],
  ['skylight', LegacySkylightNode],
  ['solar-panel', LegacySolarPanelNode],
  ['chimney', LegacyChimneyNode],
  ['cupola', LegacyCupolaNode],
  ['turbine-vent', LegacyTurbineVentNode],
  ['ridge-vent', LegacyRidgeVentNode],
  ['eyebrow-vent', LegacyEyebrowVentNode],
  ['box-vent', LegacyBoxVentNode],
])
export type ConstructionProfile = {
  kinds: ElementBaseKinds
  versions: Readonly<Record<string, number>>
  schemas: ReadonlyMap<string, NodeSchema>
  active: boolean
}
const profiles = new WeakMap<ElementBaseKinds, ConstructionProfile>()
export function constructionProfile(kinds = ELEMENT_BASE_KINDS): ConstructionProfile {
  const cached = profiles.get(kinds)
  if (cached) return cached
  const schemas = new Map(originalSchemas)
  for (const [slug, schema] of historicalDefaults)
    if (!elementBaseKind(slug, kinds) && !kinds['roof-vent']?.recipes.includes(slug))
      schemas.set(slug, schema)
  if (!kinds['roof-vent']) schemas.delete('roof-vent')
  const active = Object.keys(kinds).length > 0
  if (active) schemas.set('element-type', constructionTypeSchema(kinds))
  for (const [slug, entry] of Object.entries(kinds)) {
    const source = originalSchemas.get(slug)
    if (source && isConstructionPipe(source)) continue
    if (source instanceof z.ZodObject) schemas.set(slug, constructionSchema(slug, source, entry))
    else throw new Error(`No schema for ${slug}`)
  }
  const profile = { kinds, schemas, active, versions: activationVersions(kinds) }
  profiles.set(kinds, profile)
  return profile
}

/** The source family never changes while traversing its history, even after a retag. */
export function sourceFamily(node: Raw): string {
  return typeof node.type !== 'string'
    ? 'unknown'
    : FREE_ELEMENT_CLASS_SET.has(node.type)
      ? 'element'
      : node.type
}
export function isHistoricalNative(
  node: Raw,
  version: number | undefined,
  kinds: ElementBaseKinds,
) {
  const entry = elementBaseKind(node.type, kinds)
  // A detached current occurrence carries the shared construction envelope.
  // An explicit source version always wins, including on a quarantine retry.
  if (
    version === undefined &&
    entry &&
    (isNativeConstruction(node)
      ? (entry.traits.includes('profile') && entry.traits.includes('ports')) ||
        (entry.traits.includes('joins') && Array.isArray((node as Raw).links))
      : 'containedIn' in node)
  )
    return false
  return !!entry && (version ?? familyBaseline(String(node.type)) ?? 0) < entry.version
}
// Only the historical envelope carries bimClass. Free class records already have their own slug.
function isLegacyElementRecord({ type: envelope }: Raw) {
  return envelope === 'element'
}
export function absorbHeldClass(node: Raw, kinds: ElementBaseKinds) {
  if (
    !isLegacyElementRecord(node) ||
    !HELD_ELEMENT_CLASSES.some((name) => name === node.bimClass) ||
    !elementBaseKind(node.bimClass, kinds)
  )
    return node
  if (isNativeConstruction(node)) throw new Error('Generic element cannot carry a native recipe')
  const { bimClass, ...fields } = node
  return { ...fields, type: bimClass }
}
export function promoteCommonProperties(node: Raw): CommonProperties {
  const props: Raw = {}
  const sets = (
    node.metadata as { ifcPsets?: Record<string, Record<string, { value: unknown }>> } | undefined
  )?.ifcPsets
  for (const [key, schema] of Object.entries(CommonProperties.shape)) {
    if (node[key] !== undefined) continue
    const name = key.charAt(0).toUpperCase() + key.slice(1)
    const values = new Set(
      Object.entries(sets ?? {})
        .filter(([set]) => /^Pset_.+Common$/.test(set))
        .map(([, set]) => set?.[name]?.value)
        .filter((value) => value !== undefined),
    )
    const [value] = values
    if (values.size === 1 && schema.safeParse(value).success) props[key] = value
  }
  if (elementBaseKind(node.type, ELEMENT_ACTIVATIONS)?.traits.includes('joins')) {
    if (node.frontSide === 'exterior' || node.backSide === 'exterior') props.isExternal = true
    else if (node.frontSide === 'interior' && node.backSide === 'interior') props.isExternal = false
  }
  return props
}

export function upgradeNative(
  node: Raw,
  profile: ConstructionProfile,
  get: (id: string) => Raw | undefined,
): Raw {
  const retired = retiredVent(String(node.type), profile.versions)
  const slug = retired ? 'roof-vent' : String(node.type)
  const entry = elementBaseKind(slug, profile.kinds)!
  if (retired) {
    const legacy = historicalDefaults.get(String(node.type))!
    const schemas = new Map([[String(node.type), legacy]])
    node = { ...node, ...parseStoredNode(node, get, { profile: { ...profile, schemas } }) }
  } else if (entry.recipes.length > 1 && !isNativeConstruction(node))
    throw new Error('No historical roof-vent variant')
  const roofMember = roofFamily.has(slug)
  const constructedMember =
    isNativeConstruction(node) &&
    entry.recipes.includes(node.shapeSource.recipeId) &&
    (historicalDefaults.has(slug) || entry.recipes.length > 1)
  if (!constructedMember && node.shapeSource !== undefined)
    throw new Error('Unexpected construction in historical native record')
  const parent = typeof node.parentId === 'string' ? get(node.parentId) : undefined
  const next: Raw = {
    ...node,
    ...promoteCommonProperties(node),
    type: slug,
    shapeSource: {
      kind: 'native',
      recipeId: retired
        ? node.type
        : isNativeConstruction(node)
          ? node.shapeSource.recipeId
          : entry.recipes[0],
    },
    containedIn: spatialContainer(node, get),
  }
  if (
    node.containedIn !== undefined &&
    !(constructedMember && (node as Raw).containedIn === null) &&
    node.containedIn !== next.containedIn
  )
    throw new Error('Contradictory containment: spatial container disagrees with parent')
  if (roofMember) {
    if (slug === 'downspout' || slug === 'gutter') next.links ??= []
    if (slug === 'gutter') next.outlets ??= []
    if (slug === 'downspout') {
      const { gutterId, outletId } = node
      if (typeof gutterId === 'string' && typeof outletId === 'string')
        next.links = [downspoutLink(gutterId, outletId)]
      else if (gutterId != null || outletId != null) {
        // Historical hidden canopy drops could name the run before it had a bore.
        next.metadata = { ...(node.metadata as object), legacyDrainage: { gutterId, outletId } }
      }
      delete next.gutterId
      delete next.outletId
    }
    Object.assign(
      next,
      roofRelations(next as AnyNode, (id) => get(id) as AnyNode | undefined),
    )
  } else if (structuralKinds.has(slug)) {
    const { partOf } = structuralRelations(next as AnyNode, (id) => get(id) as AnyNode | undefined)
    if (partOf) next.partOf = partOf
  } else if (entry.frame === 'part' && parent)
    next.partOf = { assemblyId: node.parentId, partId: node.id }
  if (!roofMember && entry.frame === 'feature' && parent && parent.id !== next.containedIn) {
    const host = parent as AnyNode
    const declaration = surfaceHostOf(host)
    const opening = declaration?.opening
    const side = node.side === 'back' ? 1 : 0
    const surfaceId =
      node.dormerFace ??
      node.roofFace ??
      (node.surfaceBinding as { feature?: string })?.feature ??
      (declaration?.featureAt && Array.isArray(node.position)
        ? roofSurfaceFeatureAt(host, node.position as [number, number, number])
        : (opening?.features(host)[side] ??
          declaration?.features?.(host, (id) => get(id) as AnyNode | undefined)[side]))
    next.hostedBy = {
      hostId: node.parentId,
      surfaceId,
      cutMode: entry.traits.includes('aperture') ? 'through' : 'none',
    }
    if (opening && entry.traits.includes('aperture'))
      Object.assign(next, opening.fields?.(parent as AnyNode, String(surfaceId)))
  }
  if (node.supportSlabId) next.supportedBy = { nodeId: node.supportSlabId }
  for (const key of ['hostedBy', 'partOf', 'supportedBy']) {
    if (node[key] === undefined) continue
    const projected = next[key] as Raw
    if (
      !projected ||
      Object.entries(projected).some(([field, value]) => (node[key] as Raw)?.[field] !== value)
    )
      throw new Error(`Contradictory ${key}`)
    next[key] = node[key]
  }
  for (const field of ['wallId', 'dormerId', 'roofSegmentId', 'dormerFace', 'roofFace'])
    if (
      node[field] != null &&
      (next[field] !== node[field] || (field.endsWith('Id') && node[field] !== node.parentId))
    )
      throw new Error(`Contradictory host projection: ${field}`)
  return next
}
