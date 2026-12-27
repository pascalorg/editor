'use client'

import '../../../three-types'
import { sceneRegistry } from '@pascal-app/core'
import { useViewerEngine } from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useRef } from 'react'
import { type Group, type Material, Matrix4, Mesh, type Object3D } from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../../lib/constants'

const red = new MeshBasicNodeMaterial({ color: '#ef4444', transparent: true, opacity: 0.4 })
const here = new Matrix4()

const isDrawn = (at: Object3D): at is Mesh =>
  (at as Mesh).isMesh &&
  at.name !== 'collision-mesh' &&
  ((at as Mesh).material as Material).visible !== false

/** What cannot be put down where it is held, in red over whatever covers it. */
export function RefusedOverlay({ id }: { id: string }) {
  const compiler = useViewerEngine()?.compiler
  const over = useRef<Group>(null)
  // Every frame, once it is posed: on another host its drawing is another one.
  useFrame(() => {
    const group = over.current
    if (!group?.parent) return
    const drawn: Object3D[] = compiler?.outline(id) ?? []
    if (!drawn.length) sceneRegistry.nodes.get(id)?.traverseVisible((at) => void drawn.push(at))
    const meshes = drawn.filter(isDrawn)
    group.parent.updateWorldMatrix(true, false)
    here.copy(group.parent.matrixWorld).invert()
    while (group.children.length < meshes.length) {
      const mesh = new Mesh(undefined, red)
      mesh.layers.set(EDITOR_LAYER)
      mesh.raycast = () => {}
      mesh.matrixAutoUpdate = false
      group.add(mesh)
    }
    group.children.forEach((mesh, i) => {
      const source = meshes[i]
      mesh.visible = !!source
      if (!source) return
      source.updateWorldMatrix(true, false)
      ;(mesh as Mesh).geometry = source.geometry
      mesh.matrix.multiplyMatrices(here, source.matrixWorld)
    })
  }, 2)
  return <group name="refused-overlay" ref={over} />
}
