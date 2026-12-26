import { readElementType } from '../registry/element-host'
import { hasNativeTrait, isNativeConstruction, takesLayers } from '../schema/element-base-kinds'
import { elementRole } from '../schema/element-classes'
import { profileSize } from '../schema/profile'
import type { AnyNode } from '../schema/types'
import { areSemanticValuesEqual } from '../utils/semantic-equal'

type Read = (id: string) => AnyNode | undefined

/** Turn edits from native inspectors and field writers into occurrence
 * choices before deriving dimensions. An explicit set/link takes precedence. */
export function nativeBuildUpEdit(
  node: AnyNode,
  data: Record<string, unknown>,
  removed: readonly string[],
  get: Read,
): Record<string, unknown> | undefined {
  if (
    !isNativeConstruction(node) ||
    !(
      'typeId' in node ||
      'layerSet' in node ||
      'profileSet' in node ||
      hasNativeTrait(node, 'roofSurface')
    )
  )
    return
  const touches = (key: string) => Object.hasOwn(data, key) || removed.includes(key)
  if (touches('typeId') || touches('layerSet') || touches('profileSet')) return
  const changes = (key: string) =>
    touches(key) && !areSemanticValuesEqual((node as Record<string, unknown>)[key], data[key])
  if (
    hasNativeTrait(node, 'roofSurface') &&
    node.parentId &&
    !node.buildUp &&
    !touches('buildUp') &&
    (changes('deckThickness') || changes('shingleThickness'))
  ) {
    const owner = get(node.parentId)
    if (
      hasNativeTrait(owner, 'canopy') &&
      owner.layerSet !== null &&
      (owner.layerSet || (owner.typeId && readElementType({ get }, owner.typeId)?.layerSet))
    )
      return { layerSet: null }
    return
  }
  const type = node.typeId ? readElementType({ get }, node.typeId) : undefined
  if (
    hasNativeTrait(node, 'layered') &&
    node.layerSet !== null &&
    (node.layerSet || type?.layerSet)
  ) {
    if (changes('assembly')) {
      const assembly = data.assembly as typeof node.assembly
      if (
        assembly &&
        touches('thickness') &&
        Math.abs(
          assembly.layers.reduce((sum, l) => sum + l.thickness, 0) - Number(data.thickness),
        ) > 1e-6
      )
        throw new Error('The assembly and body thickness must agree')
      return { layerSet: assembly ?? null }
    }
    if (changes('thickness')) return { layerSet: null, assembly: undefined }
  }
  if (
    hasNativeTrait(node, 'sectioned') &&
    node.profileSet !== null &&
    (node.profileSet || type?.profileSet)
  ) {
    if (changes('section')) {
      const section = data.section as typeof node.section
      if (section) {
        const size = profileSize(section)
        for (const axis of ['width', 'depth'] as const)
          if (touches(axis) && Math.abs(size[axis] - Number(data[axis])) > 1e-6)
            throw new Error(`The section and body ${axis} must agree`)
        if (changes('radius') || changes('crossSection'))
          throw new Error('Choose either a profile or a native cross-section')
      }
      return { profileSet: section ?? null }
    }
    if (['width', 'depth', 'radius', 'crossSection', 'size', 'plies'].some(changes)) {
      const manual = { profileSet: null, section: undefined }
      if ('crossSection' in node && !touches('crossSection')) {
        if (changes('radius')) return { ...manual, crossSection: 'round' }
        if (changes('width') || changes('depth')) return { ...manual, crossSection: 'rectangular' }
      }
      return manual
    }
  }
}

/** The native builders, plans, host charts and exporters all read the same
 * resolved dimensions. Only the sets and type link are authored. */
export function projectBuildUp(
  node: AnyNode,
  get: Read,
  write: (id: string, fields: Record<string, unknown>) => void,
  before?: Read,
) {
  if (
    !isNativeConstruction(node) ||
    !('typeId' in node || 'layerSet' in node || 'profileSet' in node)
  )
    return
  if (elementRole(node) !== 'occurrence') return
  const type = 'typeId' in node && node.typeId ? readElementType({ get }, node.typeId) : undefined
  const set = node.layerSet === undefined ? type?.layerSet : node.layerSet
  const section = node.profileSet === undefined ? type?.profileSet : node.profileSet
  const old = before?.(node.id)
  const sameLink = old && isNativeConstruction(old) && 'typeId' in old && old.typeId === node.typeId
  const prior =
    sameLink && before && old.typeId ? readElementType({ get: before }, old.typeId) : undefined
  const first =
    prior &&
    ((type?.layerSet && !prior.layerSet && node.layerSet === undefined) ||
      (type?.profileSet && !prior.profileSet && node.profileSet === undefined))
  const patch = (target: AnyNode, fields: Record<string, unknown>) => {
    if (first) {
      const previous = before?.(target.id) as Record<string, unknown> | undefined
      if (previous)
        fields.untypedBody = Object.fromEntries(
          Object.keys(fields)
            .filter((key) => previous[key] !== undefined)
            .map((key) => [key, previous[key]]),
        )
    }
    if (
      Object.entries(fields).some(
        ([key, value]) => !areSemanticValuesEqual((target as Record<string, unknown>)[key], value),
      )
    )
      write(target.id, fields)
  }
  if (set && !takesLayers(node)) {
    if (!before) return
    throw new Error('This construction cannot take layers without a solid body')
  }
  if (set && hasNativeTrait(node, 'layered')) {
    const thickness = set.layers.reduce((sum, layer) => sum + layer.thickness, 0)
    if (hasNativeTrait(node, 'canopy')) {
      patch(node, { assembly: set })
      const covering = set.layers.reduce(
        (sum, l) => sum + (['covering', 'underlay', 'membrane'].includes(l.role) ? l.thickness : 0),
        0,
      )
      for (const id of node.children) {
        const plane = get(id)
        if (hasNativeTrait(plane, 'roofSurface') && !plane.buildUp && plane.layerSet !== null)
          patch(plane, { deckThickness: thickness - covering, shingleThickness: covering })
      }
    } else {
      // The occurrence owns the walking surface. Thickness grows down from
      // the previous top unless the author also placed the surface elsewhere.
      patch(node, { assembly: set, thickness })
    }
  }
  if (section && hasNativeTrait(node, 'sectioned')) {
    if ('source' in node && node.source) return
    patch(node, { section, ...profileSize(section) })
  }
  if (!sameLink || set || section) return
  // History can already have restored the occurrence together with its
  // definition. The authority replay only has the changed definition.
  if (old.untypedBody && !node.untypedBody) return
  if (set !== null && (old.layerSet || prior?.layerSet) && hasNativeTrait(node, 'layered')) {
    const body = node.untypedBody
    patch(node, {
      assembly: body?.assembly,
      ...(body?.thickness === undefined ? {} : { thickness: body.thickness }),
      untypedBody: undefined,
    })
    if (hasNativeTrait(node, 'canopy')) {
      for (const id of node.children) {
        const plane = get(id)
        if (hasNativeTrait(plane, 'roofSurface') && plane.untypedBody)
          patch(plane, {
            ...(!plane.buildUp && plane.layerSet !== null
              ? {
                  deckThickness: plane.untypedBody.deckThickness ?? plane.deckThickness,
                  shingleThickness: plane.untypedBody.shingleThickness ?? plane.shingleThickness,
                }
              : {}),
            untypedBody: undefined,
          })
      }
    }
  }
  if (
    section !== null &&
    (old.profileSet || prior?.profileSet) &&
    hasNativeTrait(node, 'sectioned')
  )
    patch(node, {
      section: node.untypedBody?.section,
      width: node.untypedBody?.width ?? node.width,
      depth: node.untypedBody?.depth ?? node.depth,
      untypedBody: undefined,
    })
}

export function settleBuildUps(
  before: Read,
  get: Read,
  changed: Set<string>,
  byType: (id: string) => Iterable<string>,
  write: (id: string, fields: Record<string, unknown>) => void,
) {
  const users = new Set<string>()
  for (const id of changed) {
    const node = get(id)
    if (!node || !isNativeConstruction(node)) continue
    if (elementRole(node) === 'definition') {
      for (const user of byType(id)) users.add(user)
    } else if (hasNativeTrait(node, 'roofSurface') && node.parentId) users.add(node.parentId)
    else if (hasNativeTrait(node, 'layered') || hasNativeTrait(node, 'sectioned')) users.add(id)
  }
  for (const id of users) {
    const node = get(id)
    if (node) projectBuildUp(node, get, write, before)
  }
}

/** Fields reproduced by replaying only the changed definitions. A link,
 * override, placement or other simultaneous edit must still travel. */
export function typeBuildUpEffects(
  previous: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  ids: readonly string[],
) {
  const effects = new Map<string, Set<string>>()
  const before = (id: string) => previous[id] as AnyNode | undefined
  const after = (id: string) => current[id] as AnyNode | undefined
  const definitions = new Set<string>()
  for (const id of ids) {
    const next = after(id)
    if (next === previous[id] || !isNativeConstruction(next) || elementRole(next) !== 'definition')
      continue
    const old = readElementType({ get: before }, id)
    if (
      old &&
      (!areSemanticValuesEqual(old.layerSet, next.layerSet) ||
        !areSemanticValuesEqual(old.profileSet, next.profileSet))
    )
      definitions.add(id)
  }
  if (!definitions.size) return effects
  const get = (id: string) => (definitions.has(id) ? after(id) : before(id))
  for (const id of ids) {
    const node = before(id)
    if (
      node === current[id] ||
      !node ||
      !('typeId' in node) ||
      !node.typeId ||
      !definitions.has(node.typeId)
    )
      continue
    projectBuildUp(
      node,
      get,
      (target, fields) => {
        const next = current[target] as Record<string, unknown> | undefined
        if (!next) return
        const keys = new Set(
          Object.keys(fields).filter((key) => areSemanticValuesEqual(next[key], fields[key])),
        )
        if (keys.size) effects.set(target, keys)
      },
      before,
    )
  }
  return effects
}
