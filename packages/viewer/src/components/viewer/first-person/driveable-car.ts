import { type AnyNode, useRegistryVersion, useScene } from '@pascal-app/core'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  type CarArrival,
  installedContribution,
  type Vehicle,
} from '../../../lib/viewer-contribution'
import { contributingKinds, contributingNodes } from './contributing-nodes'

type Nodes = Readonly<Record<string, AnyNode>>

/** The car that a node is, as its kind tells it. */
export const vehicleOf = (node: AnyNode | undefined): Vehicle | null =>
  (node && node.visible !== false && installedContribution(node)?.vehicle?.(node)) || null

export const isDriveable = (node: AnyNode | undefined) => vehicleOf(node) !== null

export function* driveableCars(nodes: Nodes): Generator<[AnyNode, Vehicle]> {
  for (const [node] of contributingNodes(nodes, 'vehicle')) {
    const vehicle = vehicleOf(node)
    if (vehicle) yield [node, vehicle]
  }
}

/**
 * The start of a car rather than of the visitor on foot: the arrival begins there, heading its way,
 * and its waypoints draw the path from it to the parked car.
 */
export const arrivalOf = (node: AnyNode): CarArrival | null =>
  (node.visible !== false && installedContribution(node)?.carArrival?.(node)) || null

export const hasDriveableCar = (nodes: Nodes) => !driveableCars(nodes).next().done

/** Whether the scene has a car, for the controls that offer to drive it. */
export function useHasDriveableCar(): boolean {
  const registry = useRegistryVersion()
  const installed = useScene((state) => state.installedPlugins)
  // biome-ignore lint/correctness/useExhaustiveDependencies: what the kinds tell follows both
  const kinds = useMemo(() => contributingKinds('vehicle'), [registry, installed])
  const subscribe = useCallback(
    (notify: () => void) => {
      const stops = kinds.map((kind) => useScene.document.subscribeKind(kind, notify))
      return () => {
        for (const stop of stops) stop()
      }
    },
    [kinds],
  )
  const read = useCallback(
    () => kinds.some((kind) => useScene.document.byKind(kind).some(isDriveable)),
    [kinds],
  )
  return useSyncExternalStore(subscribe, read, read)
}
