'use client'

import type { GeometryContext, LawnNode } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo } from 'react'
import { Group, type Scene } from 'three'
import { buildLawnGeometry, disposeLawnGeometry } from './geometry'
import { updateLawnLOD } from './lod'

export function buildLawnReplacementGeometry(
  nodes: LawnNode[],
  resolve?: GeometryContext['resolve'],
): Group {
  const group = new Group()
  group.name = 'lawn-replacement'
  for (const node of nodes) group.add(buildLawnGeometry(node, { resolve }))
  return group
}

const staticGroups = new WeakMap<Scene, Set<Group>>()

export default function LawnStaticRenderer({
  nodes,
  resolve,
}: {
  nodes: LawnNode[]
  resolve?: GeometryContext['resolve']
}) {
  const group = useMemo(() => buildLawnReplacementGeometry(nodes, resolve), [nodes, resolve])
  const scene = useThree((state) => state.scene)
  useEffect(() => {
    const groups = staticGroups.get(scene) ?? new Set<Group>()
    groups.add(group)
    staticGroups.set(scene, groups)
    return () => {
      groups.delete(group)
    }
  }, [group, scene])
  useEffect(() => () => disposeLawnGeometry(group), [group])
  useFrame(({ scene, camera, size }) => {
    if (staticGroups.get(scene)?.values().next().value === group)
      updateLawnLOD(scene, camera, size.height)
  })
  return <primitive object={group} />
}
