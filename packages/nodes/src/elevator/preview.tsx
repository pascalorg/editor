import { type ElevatorNode, useScene } from '@pascal-app/core'
import { usePreviewObject3D } from '@pascal-app/viewer'
import { plainPartToOwnedGeometry } from '@pascal-app/viewer/geometry'
import { Group, Mesh, MeshBasicMaterial } from 'three'
import {
  buildPlainElevatorGeometry,
  resolveElevatorGeometryDependenciesForNodes,
} from './plain-geometry'

/** The same shaft, cab and doors as the committed geometry, at the proposed service range. */
export default function ElevatorPreview({
  node,
  invalid,
}: {
  node: ElevatorNode
  invalid?: boolean
}) {
  const object = usePreviewObject3D(() => {
    const result = buildPlainElevatorGeometry({
      node,
      // i18n-ignore: geometry detail level, not display copy
      detail: 'high',
      deps: resolveElevatorGeometryDependenciesForNodes(node, useScene.getState().nodes),
      depsVersion: 'preview',
    })
    const group = new Group()
    const material = new MeshBasicMaterial({
      color: invalid ? '#ef4444' : '#94a3b8',
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    })
    for (const part of result.parts) group.add(new Mesh(plainPartToOwnedGeometry(part), material))
    return group
  }, [node, invalid])
  return object ? <primitive object={object} /> : null
}
