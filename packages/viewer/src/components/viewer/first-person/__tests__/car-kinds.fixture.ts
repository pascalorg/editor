import { type AnyNode, nodeRegistry, registerNode } from '@pascal-app/core'
import type { Garage, Vehicle, ViewerContribution } from '../../../../lib/viewer-contribution'

/** What a stand-in node carries: its kind hands it to the viewer as it is. */
type Told = Partial<Vehicle> & { waypoints?: [number, number][]; yaw?: number }
type StandIn = AnyNode & { told: Told }

/** A node of a kind that no framework file knows by name. */
export function standIn(kind: string, id: string, told: Told = {}, parentId: string | null = null) {
  return { object: 'node', id, type: kind, parentId, visible: true, told } as never as AnyNode
}

function register(kind: string, viewer: ViewerContribution, rest: object = {}) {
  registerNode({
    kind,
    schemaVersion: 1,
    category: 'furnish',
    capabilities: {},
    extensions: { 'pascal:viewer': viewer },
    ...rest,
  } as never)
}

/** A kind that can be driven, and one that a car comes from. Returns what forgets them. */
export function registerCarKinds(kart: object = {}) {
  const forget = nodeRegistry._snapshot()
  const vehicle = (node: AnyNode): Vehicle => ({
    name: 'Kart',
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    filed: false,
    ...(node as StandIn).told,
  })
  register('acme:kart', { vehicle }, kart)
  register('acme:gate', {
    carArrival: (node) => {
      const { position = [0, 0, 0], yaw: rotation = 0, waypoints = [] } = (node as StandIn).told
      return { position, rotation, waypoints }
    },
  })
  return forget
}

/** A kind whose nodes are garages: what each was asked, and how far it is open. */
export function registerGarageKind(size: Pick<Garage, 'width' | 'height'>) {
  const forget = nodeRegistry._snapshot()
  const state = { asked: 0, opened: 0, openings: [] as number[], givenBack: 0 }
  register('acme:shutter', {
    garage: (node) => {
      state.asked++
      return (node.id as string).startsWith('shut')
        ? {
            ...size,
            opened: () => state.opened,
            open: (durationMs) => {
              state.openings.push(durationMs)
              state.opened = 1
            },
            giveBack: () => {
              state.givenBack++
            },
          }
        : null
    },
  })
  return { state, forget }
}
