'use client'

import {
  type BeamNode,
  beamTopElevation,
  useDrawnOverrides,
  useDrawnTransforms,
  useRegistry,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type { Group, Material } from 'three'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { beamBox } from './geometry'
import { beamMaterialSlots, buildPlainBeamGeometry } from './plain-geometry'

/**
 * How a beam looks: the finish painted on its body, else its material's library look; the plain
 * surface colour when textures are off.
 */
export function useBeamMaterial(material: BeamNode['material'], bodyRef?: string): Material {
  const materials = useScene((state) => state.materials)
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const slots = useMemo(() => beamMaterialSlots(material, bodyRef), [material, bodyRef])
  return usePlainSlotMaterials(slots, {
    materials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })[0]!
}

const BODY_SLOT = { slotId: 'body' }

/**
 * A beam: its solid laid along the centreline in its level, the top where the beam's top resolves
 * (`beamTopElevation`: its own, else the ceiling plane over it). Renders through the plain-buffer
 * adapter so identical beams share GPU buffers and join the node batch.
 */
export default function BeamRenderer({ node: stored }: { node: BeamNode }) {
  const ref = useRef<Group>(null!)
  useRegistry(stored.id, 'beam', ref)
  const transform = useDrawnTransforms((s) => s.get(stored.id))
  const live = useDrawnOverrides((state) => state.overrides.get(stored.id))
  const node = useMemo(() => (live ? ({ ...stored, ...live } as BeamNode) : stored), [stored, live])
  const handlers = useNodeEvents(node, 'beam')
  const top = useSceneNodeSelector((nodes) => beamTopElevation(nodes, node))
  const material = useBeamMaterial(node.material, node.slots?.body)
  const placed = beamBox(node, top)
  const length = placed?.size[0] ?? 0
  const profile = node.material === 'steel' ? 'steel' : 'timber'

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps list shape inputs only so position/rotation/timber appearance changes reuse the leased GPU buffer.
  const plainResult = useMemo(
    () =>
      length > 0
        ? buildPlainBeamGeometry({
            node,
            // i18n-ignore: geometry detail level, not display copy
            detail: 'high',
            deps: { top },
            depsVersion: 'live',
          })
        : null,
    [length, node.width, node.depth, node.plies, profile],
  )
  const geometry = usePlainPartBuffer(plainResult?.parts[0])

  const placedKey = placed
    ? `${placed.position.join(',')}|${placed.rotationY}|${node.visible !== false}`
    : 'none'
  useNotifyBatchOnChange(stored.id, Boolean(placed && geometry), [geometry, material, placedKey])

  return (
    <group ref={ref} visible={node.visible} position={transform?.position ?? [0, 0, 0]}>
      {placed && geometry && (
        <mesh
          castShadow
          geometry={geometry}
          material={material}
          position={placed.position}
          receiveShadow
          rotation-y={placed.rotationY}
          userData={BODY_SLOT}
          {...handlers}
        />
      )}
    </group>
  )
}
