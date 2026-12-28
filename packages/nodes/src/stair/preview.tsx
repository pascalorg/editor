import { type AnyNode, type StairNode, useScene } from '@pascal-app/core'
import { EDITOR_LAYER, usePlacementPreview } from '@pascal-app/editor'
import { usePreviewObject3D } from '@pascal-app/viewer'
import { plainPartToOwnedGeometry } from '@pascal-app/viewer/geometry'
import { Group, Matrix4, Mesh, MeshBasicMaterial } from 'three'
import { buildPlainStairGeometry } from './plain-geometry'

/** The stair as it will be built, with the flight its plan gives it. */
export default function StairPreview({ node, invalid }: { node: StairNode; invalid?: boolean }) {
  const parts = usePlacementPreview((state) => state.contextNodes)
  const object = usePreviewObject3D(() => {
    const nodes: Record<string, AnyNode> = { [node.id]: node }
    for (const id of node.children) {
      const part = parts.find((candidate) => candidate.id === id) ?? useScene.getState().nodes[id]
      if (part) nodes[id] = part
    }
    const { parts: meshes } = buildPlainStairGeometry({
      node,
      // i18n-ignore: geometry detail level, not display copy
      detail: 'high',
      deps: { nodes: nodes as never },
      depsVersion: 'preview',
    })
    const group = new Group()
    const material = new MeshBasicMaterial({
      color: invalid ? '#ef4444' : '#818cf8',
      depthWrite: false,
      opacity: 0.35,
      transparent: true,
    })
    for (const part of meshes) {
      const mesh = new Mesh(plainPartToOwnedGeometry(part), material)
      mesh.name = part.name ?? part.partId
      if (part.localMatrix) mesh.applyMatrix4(new Matrix4().fromArray([...part.localMatrix]))
      mesh.layers.set(EDITOR_LAYER)
      group.add(mesh)
    }
    return group
  }, [node, invalid, parts])
  return object ? <primitive object={object} /> : null
}
