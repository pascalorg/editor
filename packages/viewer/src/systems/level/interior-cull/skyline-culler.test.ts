import { expect, test } from 'bun:test'
import * as THREE from 'three'
import useViewer from '../../../store/use-viewer'
import { isolateCullTests } from './__tests__/cull-scene.fixture'
import { createSkylineCuller } from './skyline-culler'
import { withDistanceCullSuspended } from './suspension'

isolateCullTests()

test('properly wound skyline walls hide a far draw, and never leak a hold through an edit or a section', () => {
  const scene = new THREE.Scene()
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [10, 0, -20, 10, 12, -20, -10, 12, -20, 10, 0, -20, -10, 12, -20, -10, 0, -20],
      3,
    ),
  )
  geometry.setIndex([0, 1, 2, 3, 4, 5])
  const wall = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial())
  wall.name = 'surrounding-massing-walls'
  const prop = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial())
  prop.position.set(0, 3, -80)
  scene.add(wall, prop)
  const camera = new THREE.PerspectiveCamera()
  camera.position.y = 3
  camera.updateMatrixWorld()
  scene.updateMatrixWorld()
  const culler = createSkylineCuller(scene)
  const hidden = () => culler.cull(camera).has(prop)
  expect(hidden()).toBe(true)
  prop.material.depthTest = false
  expect(hidden()).toBe(false)
  prop.material.depthTest = true
  wall.material.transparent = true
  expect(hidden()).toBe(false)
  wall.material.transparent = false
  geometry.setDrawRange(0, 3)
  expect(hidden()).toBe(false)
  geometry.setDrawRange(0, 6)
  expect(hidden()).toBe(true)
  const original = geometry.attributes.position!
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(18), 3))
  expect(hidden()).toBe(false)
  geometry.setAttribute('position', original)
  expect(hidden()).toBe(true)
  useViewer.setState({ sectionEnabled: true })
  expect(hidden()).toBe(false)
  useViewer.setState({ sectionEnabled: false, xrayFamily: 'wall' as never })
  expect(hidden()).toBe(false)
  useViewer.setState({ xrayFamily: null })
  expect(culler.cull(new THREE.OrthographicCamera()).size).toBe(0)
  withDistanceCullSuspended(() => expect(hidden()).toBe(false))
  prop.position.x = 60
  prop.updateMatrixWorld()
  expect(hidden()).toBe(false)
  culler.dispose()
})
