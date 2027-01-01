'use client'

import {
  type AnyNode,
  type AnyNodeId,
  sceneRegistry,
  useInspectedField,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { OVERLAY_LAYER, useViewer, useViewerEngine } from '@pascal-app/viewer'
import type { CompilerStandIn } from '@pascal-app/viewer/engine'
import { useFrame } from '@react-three/fiber'
import { type RefObject, useEffect, useRef } from 'react'
import { Box3, BufferGeometry, type Group, LineSegments, Matrix4, Mesh, Vector3 } from 'three'
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from 'three/webgpu'
import { create } from 'zustand'

type Target = { part: string; axis?: 'x' | 'y' | 'z' }
type Highlight = Target & { owner: symbol; nodeId: AnyNodeId }
export const usePartHighlight = create<{ active: Highlight | null }>(() => ({
  active: null,
}))

export function clearPartHighlight(owner: symbol) {
  const active = usePartHighlight.getState().active
  if (active?.owner !== owner) return
  usePartHighlight.setState({ active: null })
  if (useViewer.getState().hoveredId === active.nodeId) useViewer.getState().setHoveredId(null)
}

export function setPartHighlight(owner: symbol, nodeId: AnyNodeId, target: Target) {
  const previous = usePartHighlight.getState().active
  if (
    previous?.owner === owner &&
    previous.nodeId === nodeId &&
    previous.part === target.part &&
    previous.axis === target.axis
  )
    return
  usePartHighlight.setState({ active: { owner, nodeId, ...target } })
  useViewer.getState().setHoveredId(nodeId)
}

export type InspectionFields = Readonly<Record<string, Target>>

/** One selected source, in either the ordinary renderer or the compiled scene: the part whose
 * value is being dragged, else the one whose inspector row is pointed at or focused.
 * Both are transient. Clearing them, switching selection and unmount all release
 * the same owner, without a panel listener or a scene mutation. */
export function inspectionSystem(kind: string, fields: InspectionFields) {
  return function PartInspection() {
    const selected = useViewer((state) => state.selection.selectedIds[0])
    const node = useScene((state) => (selected ? state.nodes[selected] : undefined))
    const preview = useLiveNodeOverrides((state) =>
      selected ? state.overrides.get(selected) : undefined,
    )
    const inspected = useInspectedField(({ field }) =>
      field && field.nodeId === selected ? field.key : undefined,
    )
    const active = usePartHighlight((state) => state.active?.nodeId)
    const target =
      node?.type === kind
        ? (Object.keys(preview ?? {})
            .map((key) => fields[key])
            .find(Boolean) ?? (inspected ? fields[inspected] : undefined))
        : undefined
    useEffect(() => {
      if (!target || !selected) return
      const owner = Symbol()
      setPartHighlight(owner, selected, target)
      return () => clearPartHighlight(owner)
    }, [selected, target])
    return active ? <CompiledHighlight id={active} /> : null
  }
}

function CompiledHighlight({ id }: { id: AnyNodeId }) {
  const engine = useViewerEngine()
  const node = useScene((state) => state.nodes[id])
  useViewer((state) => state.geometryRevision)
  const frame = engine ? engine.compiler.standIns.get(id) : sceneRegistry.nodes.get(id)
  const body = frame?.userData.compilerStandIn ? { current: frame as CompilerStandIn } : null
  if (!body || !node) return null
  return <PartOverlay body={body} nodeId={id} node={node} position={[0, 0, 0]} rotation={0} />
}

export function PartOverlay({
  nodeId,
  body,
  node,
  position,
  rotation,
}: {
  nodeId: AnyNodeId
  body: RefObject<Group | null>
  node: AnyNode
  position: [number, number, number]
  rotation: number
}) {
  const overlay = useRef<Group>(null)
  // A part that moves by itself (a lift's cab) keeps its light on.
  const moving = useRef<{ source: Mesh; copy: Mesh }[]>([])
  const active = usePartHighlight((state) =>
    state.active?.nodeId === nodeId ? state.active : null,
  )
  useEffect(() => {
    const source = body.current,
      target = overlay.current
    if (!active || !source || !target || node.id !== active.nodeId) return
    const fill = new MeshBasicNodeMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.28,
      depthTest: false,
      depthWrite: false,
    })
    const lineMaterial = new LineBasicNodeMaterial({
      color: '#0284c7',
      depthTest: false,
      depthWrite: false,
    })
    source.updateWorldMatrix(true, true)
    const inverse = new Matrix4().copy(source.matrixWorld).invert()
    const bounds = new Box3()
    const visit = (object: import('three').Object3D) => {
      if (!(object instanceof Mesh) || !object.visible) return
      if (active.part !== 'all' && object.userData.slotId !== active.part) return
      const matrix = new Matrix4().multiplyMatrices(inverse, object.matrixWorld)
      const mesh = new Mesh(object.geometry, fill)
      mesh.matrixAutoUpdate = false
      mesh.matrix.copy(matrix)
      mesh.layers.set(OVERLAY_LAYER)
      mesh.raycast = () => {}
      mesh.userData.pascalExport = 'strip'
      target.add(mesh)
      if (!source.userData.compilerStandIn) moving.current.push({ source: object, copy: mesh })
      object.geometry.computeBoundingBox()
      if (object.geometry.boundingBox)
        bounds.union(object.geometry.boundingBox.clone().applyMatrix4(matrix))
    }
    let stop: (() => void) | undefined
    if (source.userData.compilerStandIn) {
      const frame = source as CompilerStandIn
      const sync = () => {
        frame.updateWorldMatrix(true, false)
        target.parent?.updateWorldMatrix(true, false)
        target.matrixAutoUpdate = false
        target.matrix.copy(frame.matrixWorld)
        if (target.parent)
          target.matrix.premultiply(new Matrix4().copy(target.parent.matrixWorld).invert())
        target.matrixWorldNeedsUpdate = true
        target.visible = frame.visible
      }
      sync()
      stop = frame.compiler.onFrameChange(frame.nodeId, sync)
      for (const part of frame.compiler.outline(frame.nodeId)) visit(part)
    } else source.traverse(visit)
    let dimension: BufferGeometry | undefined
    if (active.axis && !bounds.isEmpty()) {
      const axis = active.axis,
        a = bounds.min.clone(),
        b = bounds.min.clone()
      b[axis] = bounds.max[axis]
      const offset = Math.max(0.06, bounds.getSize(new Vector3()).length() * 0.04)
      const side = axis === 'x' ? 'z' : 'x'
      a[side] -= offset
      b[side] -= offset
      const tick = new Vector3()
      tick[side] = offset * 0.3
      dimension = new BufferGeometry().setFromPoints([
        a,
        b,
        a.clone().sub(tick),
        a.clone().add(tick),
        b.clone().sub(tick),
        b.clone().add(tick),
      ])
      const line = new LineSegments(dimension, lineMaterial)
      line.layers.set(OVERLAY_LAYER)
      line.raycast = () => {}
      line.userData.pascalExport = 'strip'
      target.add(line)
    }
    return () => {
      stop?.()
      moving.current = []
      target.clear()
      dimension?.dispose()
      fill.dispose()
      lineMaterial.dispose()
    }
  }, [active, body, node])
  useFrame(() => {
    if (!moving.current.length || !body.current) return
    body.current.updateWorldMatrix(true, false)
    const inverse = new Matrix4().copy(body.current.matrixWorld).invert()
    for (const { source, copy } of moving.current) {
      // A lift that stops at another landing swaps the closed doors' geometry on the same mesh.
      copy.geometry = source.geometry
      copy.visible = source.visible
      source.updateWorldMatrix(true, false)
      copy.matrix.multiplyMatrices(inverse, source.matrixWorld)
      copy.matrixWorldNeedsUpdate = true
    }
    // After the lift has placed its cab (2.6).
  }, 2.7)
  return (
    <group
      name="part-inspection"
      position={position}
      rotation={[0, rotation, 0]}
      visible={node.visible}
      ref={overlay}
      dispose={null}
      userData={{ pascalExport: 'strip' }}
    />
  )
}
