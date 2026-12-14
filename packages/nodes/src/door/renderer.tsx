'use client'

import { type DoorNode, useLiveNodeOverrides, useRegistry, useScene } from '@pascal-app/core'
import { disposeObject3DResources, useNodeEvents } from '@pascal-app/viewer'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { type Mesh, MeshBasicMaterial } from 'three'
import { RoofFaceHostFrame } from '../shared/roof-face-host'
import { ScriptedOpeningModel } from '../shared/scripted-opening'

const doorHitboxMaterial = new MeshBasicMaterial({ visible: false })
doorHitboxMaterial.userData.__pascalCachedMaterial = true

export const DoorRenderer = ({ node }: { node: DoorNode }) => {
  const ref = useRef<Mesh>(null!)

  useRegistry(node.id, 'door', ref)
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])
  useEffect(() => {
    const mesh = ref.current
    return () => {
      if (!mesh) return
      for (const child of [...mesh.children]) {
        disposeObject3DResources(child)
        mesh.remove(child)
      }
      delete mesh.userData.__doorGeometryHash
      delete mesh.userData.__doorStaticKey
      delete mesh.userData.__doorPoseKey
      delete mesh.userData.__doorAppearanceKey
      delete mesh.userData.__doorHitboxKey
    }
  }, [])
  const handlers = useNodeEvents(node, 'door')
  const liveVisible = useLiveNodeOverrides((s) => {
    const visible = s.get(node.id)?.visible
    return typeof visible === 'boolean' ? visible : undefined
  })
  const isTransient = !!(node.metadata as Record<string, unknown> | null)?.isTransient

  const mesh = (
    <mesh
      castShadow
      material={doorHitboxMaterial}
      position={node.position}
      receiveShadow
      ref={ref}
      rotation={node.rotation}
      visible={liveVisible ?? node.visible}
      {...(isTransient ? {} : handlers)}
    >
      <boxGeometry args={[0, 0, 0]} />
      {node.source && <ScriptedOpeningModel node={node} />}
    </mesh>
  )

  if (!node.roofSegmentId) return mesh
  return (
    <RoofFaceHostFrame roofFace={node.roofFace} roofSegmentId={node.roofSegmentId}>
      {mesh}
    </RoofFaceHostFrame>
  )
}

export default DoorRenderer
