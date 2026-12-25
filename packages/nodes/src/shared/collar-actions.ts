import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  formatFixed,
  formatNumber,
  defaultI18n as i18n,
  linkedPortLinks,
  linkPorts,
  type ParamAction,
  type ParametricTargetContext,
  validateDwv,
} from '@pascal-app/core'
import { activateDuctCollarContinuation } from '../duct-segment/continuation'
import { activatePipeCollarContinuation } from '../pipe-segment/continuation'

export function collarActions<N extends AnyNode>(
  node: N,
  { sceneApi }: ParametricTargetContext,
): ParamAction<N>[] {
  const locale = i18n.getLocale()
  const inches = (size: number) => formatNumber(size / 0.0254, { locale })
  const occupied = (owner: AnyNode, port: string) =>
    linkedPortLinks(owner, (id) => sceneApi.get(id as AnyNodeId)).some((link) => link.port === port)
  const actions: ParamAction<N>[] = []
  for (const [index, port] of (linkPorts(node) ?? []).entries()) {
    const air = port.system === 'supply' || port.system === 'return'
    if (!air && port.system !== 'waste' && port.system !== 'vent') continue
    const state = occupied(node, port.id) ? 'connected' : 'open'
    const size =
      port.shape && port.shape !== 'round' && port.width && port.height
        ? `${inches(port.width)} × ${inches(port.height)}`
        : inches(port.diameter)
    const label = air
      ? i18n._({
          id: 'node.shared.ductCollarInspector.collarButton',
          message:
            '{system, select, return {Return} other {Supply}} · {size} in · {state, select, connected {Connected} other {Draw from collar}}',
          values: { system: port.system, size, state },
        })
      : i18n._({
          id: 'node.shared.pipeCollarInspector.collarButton',
          message:
            '{port, select, inlet {Inlet} outlet {Outlet} branch {Branch} branch2 {Second branch} other {Collar {number}}} · {diameter} in · {elevation} m · {state, select, connected {Connected} other {Draw from collar}}',
          values: {
            port: port.id,
            number: String(index + 1),
            diameter: size,
            elevation: formatFixed(port.position[1], 3, locale),
            state,
          },
        })
    actions.push({
      label,
      enabledIf: (live) => !occupied(live, port.id),
      onClick: (live) => {
        const current = linkPorts(live)?.find((candidate) => candidate.id === port.id)
        if (!current || occupied(live, current.id)) return
        if (air) activateDuctCollarContinuation(live, current)
        else activatePipeCollarContinuation(live, current)
      },
    })
  }
  // The arm limit is intrinsic to the trap. Do not scan every system on each inspector update.
  if ('armLengthM' in node) {
    for (const finding of validateDwv({ [node.id]: node })) {
      if (finding.code !== 'trap-arm-too-long') continue
      actions.push({
        label: finding.message,
        onClick: (live) => emitter.emit('camera-controls:focus', { nodeId: live.id }),
      })
    }
  }
  return actions
}
