import {
  type AnyNode,
  type DoorNode,
  isNodeKindEnabled,
  LevelNode,
  nodeRegistry,
  SlabNode,
  type WallNode,
  type WindowNode,
  type ZoneNode,
} from '@pascal-app/core'
import { getFloorplanNodeExtension } from '../floorplan/floorplan-extension'

// A host can use the editor with a minimal or older node plugin.
export function offersOpeningData(installedPlugins: readonly string[]) {
  for (const [kind, definition] of nodeRegistry.entries()) {
    if (
      getFloorplanNodeExtension(definition)?.data?.role === 'opening' &&
      isNodeKindEnabled(kind, installedPlugins)
    )
      return true
  }
  return false
}

export function dataRole(node: AnyNode | null | undefined) {
  return node ? getFloorplanNodeExtension(nodeRegistry.get(node.type))?.data : undefined
}

export function isHost(node: AnyNode | undefined): node is WallNode {
  return dataRole(node)?.role === 'host'
}

export function isSpace(node: AnyNode | undefined): node is ZoneNode {
  return dataRole(node)?.role === 'space'
}

export function isOpening(node: AnyNode | null | undefined): node is WindowNode | DoorNode {
  return dataRole(node)?.role === 'opening'
}

export function hasSill(node: AnyNode | null | undefined): node is WindowNode {
  const data = dataRole(node)
  return data?.role === 'opening' && data.sill
}

export function hasHandle(node: AnyNode | null | undefined): node is DoorNode {
  const data = dataRole(node)
  return data?.role === 'opening' && !data.sill
}

// The level and optional elected support are structural references, not schedule rows.
export function isLevel(node: AnyNode | null | undefined): node is LevelNode {
  return node?.type === LevelNode.shape.type.unwrap().value
}

export function isSlab(node: AnyNode | undefined): node is SlabNode {
  return node?.type === SlabNode.shape.type.unwrap().value
}
