'use client'

import {
  type AnyNode,
  type AnyNodeId,
  linkPorts,
  nodeRegistry,
  matchingPortLinks,
  linksOf,
  portDistributionRole,
  setPortLink,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { nodeWith } from '../../../lib/node-with'
import { useHandleReadout } from '../../../store/use-handle-readout'

/**
 * The ends of a run that show whether they are joined. None while one of its handles is dragged:
 * the drag says there what it does to the joint.
 */
export function usePortChips(node: AnyNode | undefined | null) {
  const dragged = useHandleReadout((state) => !!node && state.nodeId === node.id)
  if (!node || dragged || !isRun(node)) return []
  return linkPorts(node) ?? []
}

const isRun = (node: AnyNode) =>
  (portDistributionRole(node) ?? nodeRegistry.forNode(node)?.distributionRole) === 'run'

export function PortEndChip({ node, port }: { node: AnyNode; port: string }) {
  const i18n = usePascalI18n()
  const nodes = useScene((state) => state.nodes)
  const links = linksOf(node).filter((link) => {
    const target = nodes[link.target as AnyNodeId]
    return link.port === port && target && linkPorts(target)?.some((p) => p.id === link.targetPort)
  })
  const linked = matchingPortLinks(node, (id) => nodes[id as AnyNodeId]).some(
    (link) => link.port === port && link.mode === 'linked',
  )
  const toggle = () => {
    const scene = useScene.getState()
    const nodes = { ...scene.nodes }
    const updates = new Map<AnyNodeId, { id: AnyNodeId; data: Partial<AnyNode> }>()
    for (const link of links) {
      for (const update of setPortLink(
        (id) => nodes[id as AnyNodeId],
        node.id,
        port,
        link.target,
        link.targetPort,
        linked ? 'free' : 'linked',
      )) {
        nodes[update.id] = nodeWith(nodes[update.id], update.data)
        updates.set(update.id, update)
      }
    }
    scene.updateNodes([...updates.values()])
  }
  return (
    <button
      type="button"
      className="rounded-full border border-white/20 bg-neutral-900 px-2 py-0.5 text-xs text-white disabled:opacity-50"
      disabled={!links.length}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        toggle()
      }}
    >
      {linked
        ? i18n._({ id: 'editor.portLink.linked', message: 'Linked' })
        : i18n._({ id: 'editor.portLink.free', message: 'Free' })}
    </button>
  )
}

/** Shared inspector rows also serve kinds that still have a custom property panel. */
export function PortLinkRows({ nodeId }: { nodeId: AnyNodeId | null }) {
  const i18n = usePascalI18n()
  const node = useScene((state) => (nodeId ? state.nodes[nodeId] : undefined))
  if (!node || !isRun(node)) return null
  return (
    <div className="space-y-2 border-t border-white/10 px-3 py-2">
      {(linkPorts(node) ?? []).map((port) => (
        <div key={port.id} className="flex items-center justify-between text-xs">
          <span>
            {port.id === 'start'
              ? i18n._({ id: 'editor.portLink.startEnd', message: 'Start end' })
              : i18n._({ id: 'editor.portLink.finishEnd', message: 'Finish end' })}
          </span>
          <PortEndChip node={node} port={port.id} />
        </div>
      ))}
    </div>
  )
}
