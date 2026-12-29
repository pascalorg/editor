'use client'

import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  type RoofCovering,
  type RoofNode,
  type RoofSegmentNode,
  useLiveNode,
  useNodesOfKind,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useLayoutEffect, useMemo, useRef } from 'react'
import type { Material, Mesh, Object3D } from 'three'
import { getRoofCoveringCapSegment } from './covering-caps'
import { RoofCoveringDetail } from './covering-detail'
import type { ConeAxis } from './covering-surface'

const NO_CONES: readonly ConeAxis[] = []

/** A cone's own axis and reach, from its build-up out to the eave. */
function coneAxis(segment: RoofSegmentNode, roofSpace: boolean): ConeAxis {
  const [x, , z] = roofSpace ? segment.position : [0, 0, 0]
  const radius =
    segment.width / 2 +
    segment.wallThickness +
    segment.overhang +
    segment.deckThickness +
    segment.shingleThickness
  return { x, z, radius }
}

/** The roof's one segment and what decides whether its ridges and hips get caps, as drawn now. */
function useCapContext(stored: RoofNode | undefined, roofSpace: boolean) {
  const roofs = useNodesOfKind('roof')
  const roof = useLiveNode(stored)
  const id = roof?.children.length === 1 ? (roof.children[0] as AnyNodeId) : null
  const drawn = useLiveNode(useSceneNodeSelector((nodes) => (id ? nodes[id] : undefined)))
  const children = drawn?.type === 'roof-segment' ? drawn.children : []
  const kinds = useSceneNodeSelector((nodes) =>
    children.map((childId) => nodes[childId]?.type ?? '').join(' '),
  )
  return useMemo(() => {
    if (!roof || drawn?.type !== 'roof-segment') return undefined
    const on = kinds.split(' ')
    const nodes: Record<string, AnyNode> = { [drawn.id]: drawn }
    for (const other of roofs) nodes[other.id] = other
    for (const [i, childId] of drawn.children.entries())
      if (on[i]) nodes[childId] = { id: childId, type: on[i] } as AnyNode
    const segment = getRoofCoveringCapSegment(roof, nodes)
    return segment ? { segment, nodes, roofSpace } : undefined
  }, [roof, roofs, drawn, kinds, roofSpace])
}

export function useRoofCoveringDetail(
  ref: RefObject<Object3D | null>,
  materials: Material[],
  covering: RoofCovering | undefined,
  enabled: boolean,
  childName?: string,
  capRoof?: RoofNode,
  /** The conical segments this mesh is built from. */
  conical?: readonly RoofSegmentNode[],
) {
  const getThree = useThree((state) => state.get)
  const roofSpace = childName === 'merged-roof'
  const seamed = enabled && covering?.profile === 'standing-seam'
  const cones = useMemo(
    () => (seamed && conical?.length ? conical.map((s) => coneAxis(s, roofSpace)) : NO_CONES),
    [seamed, conical, roofSpace],
  )
  // Seams and rolls read the finished shell itself; only cap courses look for the simple case.
  const capsEnabled = Boolean(enabled && covering?.caps && !seamed)
  const capContext = useCapContext(capsEnabled ? capRoof : undefined, roofSpace)
  const context = useMemo(() => (cones.length ? { cones } : capContext), [cones, capContext])
  const detail = useRef<RoofCoveringDetail | null>(null)
  const restoreCapture = useRef<(() => void) | null>(null)
  useLayoutEffect(
    () => () => {
      restoreCapture.current?.()
      restoreCapture.current = null
      detail.current?.dispose()
      detail.current = null
    },
    [materials, covering, enabled, childName, context],
  )
  useLayoutEffect(() => {
    if (!covering || !enabled) return
    const mesh = (childName ? ref.current?.getObjectByName(childName) : ref.current) as
      | Mesh
      | undefined
    if (!mesh?.isMesh) return
    const finish = () => {
      restoreCapture.current?.()
      restoreCapture.current = null
    }
    const begin = () => {
      if (!restoreCapture.current) {
        detail.current ??= new RoofCoveringDetail(mesh, materials, covering, context)
        restoreCapture.current = detail.current.beginCapture(getThree().camera)
      }
    }
    // An export is static: its finish holds the near detail whatever the live camera distance.
    // Ordinary thumbnails keep the viewport's own level of detail.
    const before = () => {
      if (useViewer.getState().isExporting) begin()
    }
    emitter.on('thumbnail:before-capture', before)
    emitter.on('thumbnail:after-capture', finish)
    return () => {
      finish()
      emitter.off('thumbnail:before-capture', before)
      emitter.off('thumbnail:after-capture', finish)
    }
  }, [ref, materials, covering, enabled, childName, context, getThree])
  useFrame(() => {
    if (!restoreCapture.current) detail.current?.suspend()
  }, -0.5)
  // After the roof veil and after RoofSystem's rebuild (5), so a new shell is never drawn, or kept by
  // the static bake, with the relief of the one it replaced. Before linked storeys (5.5) and lights
  // (6) read the shell. In export mode the real near variant is retained at any distance.
  useFrame(({ camera }) => {
    if (!covering || !enabled || restoreCapture.current) return
    const mesh = (childName ? ref.current?.getObjectByName(childName) : ref.current) as
      | Mesh
      | undefined
    if (!mesh?.isMesh) return
    detail.current ??= new RoofCoveringDetail(mesh, materials, covering, context)
    const viewer = useViewer.getState()
    detail.current.update(
      camera,
      viewer.isExporting || viewer.wallMode === 'up',
      viewer.isExporting,
    )
  }, 5.25)
}
