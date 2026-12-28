import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  editRecord,
  getEffectiveCutterNode,
  isNativeSlab,
  isNativeWall,
  isRecessed,
  queryNodes,
  resolveCutterHost,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { invalidateRoomGeometry } from '../geometry/geometry-rebuild-notifications'

type Nodes = Readonly<Record<string, AnyNode>>
type Dependency = { hosts: Set<string>; inputs: Set<string>; geometry: unknown[] }

/** Maintain reverse edges even when no slab currently wins the support election. */
export function initializeObjectCutInvalidation() {
  const cutters = new Map<string, Dependency>()
  const dependents = new Map<string, Set<string>>()
  const refresh = (base: Nodes, previous: Nodes, ids: Iterable<string>) => {
    const pending = new Set<string>()
    const collect = (id: string) => {
      for (const cutter of dependents.get(id) ?? []) pending.add(cutter)
    }
    for (const id of ids) {
      collect(id)
      if (cutters.has(id) || base[id]?.type === 'item') pending.add(id)
      for (const node of [base[id], previous[id]]) {
        if ((isNativeSlab(node) || isNativeWall(node)) && node.parentId) collect(node.parentId)
      }
    }
    if (!pending.size) return
    const nodes = editRecord(base)
    for (const id of new Set([
      ...useDrawnOverrides.getState().overrides.keys(),
      ...useDrawnTransforms.getState().transforms.keys(),
    ])) {
      if (base[id]) nodes[id] = getEffectiveCutterNode(base[id]!)
    }
    const dirty = new Set<string>()
    for (const id of pending) {
      const before = cutters.get(id)
      if (before) {
        for (const input of before.inputs) {
          const members = dependents.get(input)!
          members.delete(id)
          if (!members.size) dependents.delete(input)
        }
        cutters.delete(id)
      }
      const node = nodes[id]
      const own = node?.type === 'item' ? (node.source?.manifest.cutters ?? []) : []
      if (node?.type !== 'item' || !(own.length || isRecessed(node))) {
        for (const host of before?.hosts ?? []) dirty.add(host)
        continue
      }
      const hosts = new Set<string>()
      const inputs = new Set<string>()
      if (node.parentId) inputs.add(node.parentId)
      if (node.supportSlabId) inputs.add(node.supportSlabId)
      if (!own.length && node.parentId) hosts.add(node.parentId)
      for (const cutter of own) {
        const host = resolveCutterHost(
          node,
          cutter.host === 'mounted' ? 'cutout' : `cut:${cutter.host}`,
          nodes,
        )
        if (!host) continue
        hosts.add(host.id)
        inputs.add(host.id)
      }
      const geometry = [node.source?.artifact, own, node.position, node.rotation, node.scale]
      const moved = !before || !areSemanticValuesEqual(before.geometry, geometry)
      for (const host of before?.hosts ?? []) if (moved || !hosts.has(host)) dirty.add(host)
      for (const host of hosts) if (moved || !before?.hosts.has(host)) dirty.add(host)
      cutters.set(id, { hosts, inputs, geometry })
      for (const input of inputs) {
        let members = dependents.get(input)
        if (!members) {
          members = new Set()
          dependents.set(input, members)
        }
        members.add(id)
      }
    }
    for (const host of dirty)
      if (nodes[host]) {
        invalidateRoomGeometry(host)
        useScene.getState().markDirty(host as AnyNodeId)
      }
  }
  const initial = useScene.document.retainedView().nodes
  refresh(
    initial,
    initial,
    queryNodes(initial, { type: 'item' }).map((item) => item.id),
  )
  const unsubscribeScene = useScene.subscribeChanges((state, before, ids) =>
    refresh(state.nodes, before.nodes, ids),
  )
  const preview = (next: ReadonlyMap<string, unknown>, previous: ReadonlyMap<string, unknown>) => {
    if (previous === next) return
    const nodes = liveFrameNodes()
    refresh(nodes, nodes, new Set([...previous.keys(), ...next.keys()]))
  }
  const unsubscribeLive = useDrawnOverrides.subscribe((state, before) =>
    preview(state.overrides, before.overrides),
  )
  const unsubscribeTransforms = useDrawnTransforms.subscribe((state, before) =>
    preview(state.transforms, before.transforms),
  )
  return () => {
    unsubscribeScene()
    unsubscribeLive()
    unsubscribeTransforms()
  }
}
