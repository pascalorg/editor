'use client'

import {
  resolveStairHandrailPaths,
  resolveStairRailPaths,
  resolveStairWalkInside,
  type StairNode,
  useScene,
} from '@pascal-app/core'
import { getStairRailingMaterial, useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import type * as THREE from 'three'
import { resolveStairSlotMaterial } from './materials'
import { buildRails } from './railing-recipe'
import type { StairRenderData } from './use-stair-render-data'

export function ContinuousStairRailings({
  stair,
  material,
  guard = true,
  renderData,
}: {
  stair: StairNode
  material: THREE.Material
  guard?: boolean
  renderData: StairRenderData
}) {
  const { stair: resolvedStair, nodes: effective } = renderData
  const sceneMaterials = useScene((state) => state.materials)
  const shading = useViewer((state) => state.shading),
    textures = useViewer((state) => state.textures),
    colorPreset = useViewer((state) => state.colorPreset)
  const paths = useMemo(
    () => (guard ? resolveStairRailPaths(resolvedStair, effective) : []),
    [resolvedStair, effective, guard],
  )
  const handrails = useMemo(
    () => (resolvedStair.handrail ? resolveStairHandrailPaths(resolvedStair, effective) : []),
    [resolvedStair, effective],
  )
  const insideWalk = useMemo(
    () =>
      guard && resolvedStair.railingStyle === 'glass'
        ? resolveStairWalkInside(resolvedStair, effective)
        : undefined,
    [resolvedStair, effective, guard],
  )
  const geometry = useMemo(
    () => buildRails(stair, paths, handrails, guard, insideWalk),
    [stair, paths, handrails, guard, insideWalk],
  )
  useEffect(
    () => () => {
      for (const part of geometry) part?.dispose()
    },
    [geometry],
  )
  const glass = useMemo(
    () =>
      resolveStairSlotMaterial(
        stair,
        'infill',
        'library:preset-glass',
        getStairRailingMaterial(stair, shading, textures, colorPreset),
        sceneMaterials,
        shading,
        textures,
      ),
    [stair, shading, textures, colorPreset, sceneMaterials],
  )
  return (
    <group name="stair-continuous-railing" userData={{ ifcRole: 'railing' }}>
      {geometry[0] ? (
        <mesh
          dispose={null}
          name="stair-railing"
          geometry={geometry[0]}
          material={material}
          castShadow
          receiveShadow
          userData={{
            slotId: 'railing',
            ifcRole: 'railing',
          }}
        />
      ) : null}
      {geometry[2] ? (
        <mesh
          dispose={null}
          name="stair-handrail"
          geometry={geometry[2]}
          material={material}
          castShadow
          receiveShadow
          userData={{ slotId: 'railing', ifcRole: 'handrail' }}
        />
      ) : null}
      {geometry[1] ? (
        <mesh
          dispose={null}
          name="stair-railing-infill"
          geometry={geometry[1]}
          material={glass}
          castShadow
          receiveShadow
          userData={{ slotId: 'infill', ifcRole: 'railing' }}
        />
      ) : null}
    </group>
  )
}
