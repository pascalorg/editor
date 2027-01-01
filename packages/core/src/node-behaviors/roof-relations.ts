import { roofSurfaceFeatureAt, surfaceFeatures } from '../intent/surface-charts'
import { roofCurb } from '../intent/surfaces'
import { spatialContainer } from '../registry/element-host'
import { elementBaseKind, hasNativeTrait, isNativeConstruction } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-class-names'
import { type DownspoutNode, downspoutMount, outletLink } from '../schema/nodes/downspout'
import type { GutterNode } from '../schema/nodes/gutter'
import type { RoofNode } from '../schema/nodes/roof'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import { DRAINAGE_PEERS } from '../schema/port-link'
import type { AnyNode } from '../schema/types'
import { type Accessory, accessoryBehaviors } from './roof-accessories'
import { roofSegmentLines } from './roof-segment-lines'

type Read = (id: string) => AnyNode | undefined
type Drain = GutterNode | DownspoutNode
type RoofMember = RoofNode | RoofSegmentNode | Drain | Accessory
type RoofProjection = {
  supportedBy?: { nodeId: string; offset: number; surfaceId?: string }
  hostedBy?: { hostId: string; surfaceId?: string; cutMode: string }
  partOf?: { assemblyId: string; partId: string }
  roofSegmentId?: string
}

type RoofBehavior<N> = {
  project(node: N, parent: AnyNode | undefined, get: Read): RoofProjection
  validate(node: N, get: Read): void
  collect?(node: N, old: AnyNode | undefined, get: Read, work: Set<string>): void
  remove?(node: N, get: Read, write: (id: string, patch: Record<string, unknown>) => void): void
  restorePeer?(node: N, get: Read): AnyNode | undefined
}

export function isDrain(node: AnyNode | undefined): node is Drain {
  return !!node && Object.hasOwn(DRAINAGE_PEERS, node.type)
}

export function drainageFeature(segment: RoofSegmentNode, gutter?: GutterNode) {
  if (gutter?.surfaceBinding?.feature) return gutter.surfaceBinding.feature
  const lines = roofSegmentLines(segment).filter((line) => line.feature.startsWith('eave:'))
  const [x, , z] = gutter?.position ?? [0, 0, 0]
  let feature = 'edge:perimeter'
  let best = Infinity
  for (const line of lines) {
    const distance =
      line.start[0] === line.end[0] ? Math.abs(line.start[0] - x) : Math.abs(line.start[1] - z)
    if (distance < best) {
      best = distance
      feature = line.feature
    }
  }
  return feature
}

/** A sibling gutter paired with its FULL host segment (needs the eave-Y inputs). */
export type GutterWithSegment = {
  gutter: GutterNode
  segment: RoofSegmentNode
}

type Nodes = Readonly<Record<string, AnyNode | undefined>>

function drainageSurface(node: AnyNode | undefined) {
  return hasNativeTrait(node, 'roofSurface') ? node : undefined
}

function outletRun(node: AnyNode | undefined) {
  return hasNativeTrait(node, 'outlets') ? node : undefined
}

/** Older scenes can mount the gutter with just the parent link. */
export function gutterSegment(gutter: GutterNode | undefined, nodes: Nodes) {
  const id = gutter?.roofSegmentId ?? gutter?.parentId
  return id ? drainageSurface(nodes[id]) : undefined
}

/** Only a common roof gives endpoints a common frame. Lean-to assemblies
 * prescribe their cross-roof joints using the wall transforms at assembly time.
 * Preserve object identities so live views can shallow-compare the members. */
export function gutterRunNodes(node: GutterNode, segment: RoofSegmentNode, nodes: Nodes) {
  const roof = segment.parentId ? nodes[segment.parentId] : undefined
  const members: (GutterNode | RoofSegmentNode)[] = []
  if (!hasNativeTrait(roof, 'canopy')) return members
  for (const sid of roof.children) {
    const surface = drainageSurface(nodes[sid])
    if (!surface) continue
    members.push(surface)
    for (const id of surface.children) {
      const run = outletRun(nodes[id])
      if (run && run.id !== node.id) members.push(run)
    }
  }
  return members
}

export function gutterSiblings(members: readonly (GutterNode | RoofSegmentNode)[]) {
  const segments = new Map<string, RoofSegmentNode>()
  const runs: GutterNode[] = []
  for (const member of members) {
    if (hasNativeTrait(member, 'outlets')) runs.push(member)
    else segments.set(member.id, member)
  }
  const siblings: GutterWithSegment[] = []
  for (const gutter of runs) {
    const id = gutter.roofSegmentId ?? gutter.parentId
    const segment = id ? segments.get(id) : undefined
    if (segment) siblings.push({ gutter, segment })
  }
  return siblings
}

function drainageHost(host: AnyNode | undefined, run?: GutterNode) {
  const parent = drainageSurface(host)
  if (!parent) return undefined
  return { hostId: parent.id, surfaceId: drainageFeature(parent, run), cutMode: 'none' }
}

function mountedGutter(drop: DownspoutNode, get: Read) {
  const { gutterId, outletId } = downspoutMount(drop)
  const run = gutterId ? get(gutterId) : undefined
  return { run: outletRun(run), outletId }
}

export function validateDrainage(node: Drain, get: Read) {
  const host = node.parentId ? drainageSurface(get(node.parentId)) : undefined
  const onRun = hasNativeTrait(node, 'outlets')
  if (host) {
    const run = onRun ? node : mountedGutter(node, get).run
    if (
      node.hostedBy?.hostId !== host.id ||
      node.hostedBy.cutMode !== 'none' ||
      node.hostedBy.surfaceId !== drainageFeature(host, run)
    )
      throw Error('Contradictory drainage host')
  } else if (node.hostedBy) throw Error('Invalid drainage host')
  if ('gutterId' in node || 'outletId' in node) throw Error('Obsolete drainage reference')
  if (onRun && new Set(node.outlets.map((o) => o.id)).size !== node.outlets.length)
    throw Error('Duplicate gutter outlet')
  const occupied = new Set<string>()
  for (const link of node.links ?? []) {
    const peer = get(link.target)
    if (
      !isDrain(peer) ||
      peer.type !== DRAINAGE_PEERS[node.type] ||
      link.mode !== 'linked' ||
      occupied.has(link.port) ||
      !host ||
      node.parentId !== peer.parentId ||
      !peer.links.some(
        (l) =>
          l.target === node.id &&
          l.port === link.targetPort &&
          l.targetPort === link.port &&
          l.mode === 'linked',
      )
    )
      throw Error('Invalid or occupied drainage connection')
    occupied.add(link.port)
    const run = onRun ? node : peer
    const outlet = onRun ? link.port : link.targetPort
    const top = onRun ? link.targetPort : link.port
    if (
      !hasNativeTrait(run, 'outlets') ||
      top !== 'top' ||
      !run.outlets.some((o) => o.id && outlet === `outlet:${o.id}`)
    )
      throw Error('Invalid gutter or outlet reference')
  }
}

function isRoofAssembly(node: AnyNode) {
  return roofFamily.has(node.type) && elementBaseKind(node.type)?.traits.includes('assembly')
}

/** Pure declarations are available to importers and headless edits before plugin registration. */
const declarations = {
  ...accessoryBehaviors,
  roof: {
    project(node, parent, get) {
      const curb = roofCurb(node)
      let supportedBy
      if (curb) {
        const host = get(curb.roofSegmentId)
        const [x, z] = curb.localPosition
        const surfaceId = hasNativeTrait(host, 'roofSurface')
          ? roofSurfaceFeatureAt(host, [x, 0, z])
          : undefined
        supportedBy = {
          nodeId: curb.roofSegmentId,
          offset: curb.curbHeight,
          ...(surfaceId ? { surfaceId } : {}),
        }
      }
      return {
        supportedBy,
        hostedBy:
          parent && surfaceFeatures(parent, get).includes('canopy')
            ? { hostId: parent.id, surfaceId: 'canopy', cutMode: 'none' }
            : undefined,
      }
    },
    collect(node, _old, get, work) {
      for (const child of node.children ?? []) {
        const part = get(child)
        if (
          hasNativeTrait(part, 'roofSurface') &&
          (!part.containedIn || part.containedIn !== node.containedIn || !part.partOf)
        )
          work.add(child)
      }
    },
    validate(node, get) {
      if (!roofCurb(node) && node.supportedBy) throw Error('Contradictory roof support')
      const seen = new Set<string>()
      let current: AnyNode | undefined = node
      while (hasNativeTrait(current, 'canopy')) {
        const curb = roofCurb(current)
        if (!curb) break
        if (seen.has(current.id)) throw Error('Roof support cycle')
        seen.add(current.id)
        const part: AnyNode | undefined = get(curb.roofSegmentId)
        if (
          !hasNativeTrait(part, 'roofSurface') ||
          current.supportedBy?.nodeId !== part.id ||
          current.supportedBy.offset !== curb.curbHeight
        )
          throw Error('Contradictory roof support')
        current = part.parentId ? get(part.parentId) : undefined
      }
    },
  },
  'roof-segment': {
    project(node, parent) {
      if (parent && isRoofAssembly(parent) && !hasNativeTrait(parent, 'canopy'))
        throw Error('Roof parts require a native assembly')
      return {
        partOf: hasNativeTrait(parent, 'canopy')
          ? { assemblyId: parent.id, partId: node.id }
          : undefined,
      }
    },
    collect(node, old, get, work) {
      // An edited part can be the first projection of a managed canopy.
      const owner = node.parentId ? get(node.parentId) : undefined
      if (hasNativeTrait(owner, 'canopy') && !owner.containedIn) work.add(owner.id)
      if (
        hasNativeTrait(old, 'roofSurface') &&
        (node.roofType !== old.roofType || node.roofSystem !== old.roofSystem)
      )
        for (const child of node.children ?? [])
          if (roofFamily.has(get(child)?.type ?? '')) work.add(child)
      // Resized, another of its eaves can be the one nearest a gutter.
      for (const child of node.children ?? []) {
        const drain = get(child)
        if (!isDrain(drain)) continue
        const run = hasNativeTrait(drain, 'outlets') ? drain : mountedGutter(drain, get).run
        if (drain.hostedBy && drain.hostedBy.surfaceId !== drainageFeature(node, run))
          work.add(child)
      }
    },
    validate(node, get) {
      const owner = node.parentId ? get(node.parentId) : undefined
      if (!owner || !isRoofAssembly(owner)) return
      if (
        !hasNativeTrait(owner, 'canopy') ||
        !isNativeConstruction(owner) ||
        node.partOf?.assemblyId !== owner.id ||
        node.partOf.partId !== node.id
      )
        throw Error('Contradictory roof assembly')
    },
  },
  gutter: {
    project(node, parent) {
      const hostedBy = drainageHost(parent, node)
      return { hostedBy, ...(hostedBy ? { roofSegmentId: hostedBy.hostId } : {}) }
    },
    collect(node, _old, _get, work) {
      for (const link of node.links ?? []) work.add(link.target)
    },
    remove(node, get, write) {
      for (const link of node.links ?? []) {
        const peer = get(link.target)
        if (isDrain(peer) && peer.links.some((l) => l.target === node.id))
          write(peer.id, { links: peer.links.filter((l) => l.target !== node.id) })
      }
    },
    validate: validateDrainage,
  },
  downspout: {
    project(node, parent, get) {
      return { hostedBy: drainageHost(parent, mountedGutter(node, get).run) }
    },
    validate: validateDrainage,
    remove(node, get, write) {
      const { run, outletId } = mountedGutter(node, get)
      if (!run || !outletId || !run.links.some((link) => link.target === node.id)) return
      write(run.id, {
        links: run.links.filter((link) => link.target !== node.id),
        outlets: run.outlets.filter((outlet) => outlet.id !== outletId),
      })
    },
    restorePeer(node, get) {
      const { run, outletId } = mountedGutter(node, get)
      if (!run || !outletId || run.links?.some((link) => link.target === node.id)) return
      return { ...run, links: [...(run.links ?? []), outletLink(node.id, outletId)] }
    },
  },
} satisfies { [N in RoofMember as N['type']]: RoofBehavior<N> }

export const roofFamily: ReadonlySet<string> = new Set(Object.keys(declarations))

export function roofBehavior(node: AnyNode): RoofBehavior<AnyNode> | undefined {
  if (!roofFamily.has(node.type) || isGeneralElement(node)) return undefined
  return declarations[node.type as keyof typeof declarations] as RoofBehavior<AnyNode>
}

export function roofRelations(node: AnyNode, get: Read) {
  const parent = node.parentId ? get(node.parentId) : undefined
  return {
    containedIn: spatialContainer(node, get),
    ...roofBehavior(node)?.project(node, parent, get),
  }
}
