'use client'

import { useLiveNodeOverrides, useRegistry, useScene, type WindowNode } from '@pascal-app/core'
import { disposeObject3DResources, useNodeEvents } from '@pascal-app/viewer'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { type Mesh, MeshBasicMaterial } from 'three'
import { RoofFaceHostFrame } from '../shared/roof-face-host'
import { ScriptedOpeningModel } from '../shared/scripted-opening'

const windowHitboxMaterial = new MeshBasicMaterial({ visible: false })
windowHitboxMaterial.userData.__pascalCachedMaterial = true

export const WindowRenderer = ({ node }: { node: WindowNode }) => {
  const ref = useRef<Mesh>(null!)

  useRegistry(node.id, 'window', ref)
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
      delete mesh.userData.__windowGeometryHash
      delete mesh.userData.__windowStaticKey
      delete mesh.userData.__windowPoseKey
      delete mesh.userData.__windowOperationState
      delete mesh.userData.__windowAppearanceKey
      delete mesh.userData.__windowHitboxKey
    }
  }, [])
  const handlers = useNodeEvents(node, 'window')
  const liveOverrides = useLiveNodeOverrides((s) => s.get(node.id))
  const renderNode = liveOverrides ? ({ ...node, ...liveOverrides } as WindowNode) : node
  const isTransient = !!(node.metadata as Record<string, unknown> | null)?.isTransient

  const mesh = (
    <mesh
      material={windowHitboxMaterial}
      position={renderNode.position}
      ref={ref}
      rotation={renderNode.rotation}
      visible={renderNode.visible}
      {...(isTransient ? {} : handlers)}
    >
      <boxGeometry args={[0, 0, 0]} />
      {renderNode.source && <ScriptedOpeningModel node={renderNode} />}
    </mesh>
  )

  if (!renderNode.roofSegmentId) return mesh
  return (
    <RoofFaceHostFrame roofFace={renderNode.roofFace} roofSegmentId={renderNode.roofSegmentId}>
      {mesh}
    </RoofFaceHostFrame>
  )
}

export default WindowRenderer
