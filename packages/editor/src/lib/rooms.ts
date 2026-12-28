import { type AnyNode, nodeAt, nodesOfKind, type ZoneNode } from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode | undefined>>

/** The space with this id when it is a room; undefined for a plain zone and for anything else. */
export function roomAt(nodes: Nodes, id: string | null | undefined): ZoneNode | undefined {
  const space = nodeAt(nodes, id, 'zone')
  return space?.spaceRole === 'room' ? space : undefined
}

/** The rooms of a storey. */
export function roomsOn(nodes: Nodes, levelId: string | null): ZoneNode[] {
  return nodesOfKind(nodes, 'zone', levelId).filter((space) => space.spaceRole === 'room')
}
