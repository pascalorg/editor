import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import type { MeasurementPoint } from '@pascal-app/editor'
import {
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Vector2,
  WebGPUCoordinateSystem,
} from 'three'
import { createMeasurementSurfaceQuerySession } from './surface-query'
import { resolveSurfacePoint } from './tool'

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState({ nodes: {} } as never)
})

const canvas = {
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
} as unknown as HTMLCanvasElement
const event = { clientX: 100, clientY: 100 } as PointerEvent

/** A wall face seen from ten metres, with the depth the renderer draws it with. */
function facingWall(reversed: boolean) {
  const camera = new PerspectiveCamera(50, 1, 0.1, 100)
  Object.assign(camera, { coordinateSystem: WebGPUCoordinateSystem, _reversedDepth: reversed })
  camera.position.z = 10
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld(true)
  const [scene, level] = [new Group(), new Group()]
  const face = new Mesh(new PlaneGeometry(10, 10), new MeshBasicMaterial())
  scene.add(level.add(face))
  scene.updateMatrixWorld(true)
  sceneRegistry.nodes.set('wall_face', face)
  useScene.setState({
    nodes: { wall_face: { id: 'wall_face', type: 'wall', containedIn: null } },
  } as never)
  return { camera, scene, level }
}
type View = ReturnType<typeof facingWall>

const RESOLVERS = {
  'the measuring tool': ({ camera, scene, level }: View, from: MeasurementPoint) =>
    resolveSurfacePoint(event, camera, canvas, new Raycaster(), new Vector2(), scene, level, from),
  'a surface query': ({ camera, scene, level }: View, from: MeasurementPoint) =>
    createMeasurementSurfaceQuerySession(scene).resolvePointer({
      event,
      camera,
      canvas,
      levelObject: level,
      anchorOrAnchors: from,
      applyMagneticSnap: true,
      showAlignmentGuides: true,
    }),
}

for (const [name, resolve] of Object.entries(RESOLVERS))
  for (const depth of ['reversed', 'plain'])
    test(`${name} aligns with a point behind the camera where the axis meets the wall, with ${depth} depth`, () => {
      // Two of the three axes through it stay behind the camera, and fall nearest to the pointer.
      const resolved = resolve(facingWall(depth === 'reversed'), [0.2, 0.1, 40])
      expect(resolved?.guide).toMatchObject({ axis: 'z', snapped: true })
      expect(resolved?.hit.point.map((value) => Math.round(value * 1e6) / 1e6)).toEqual([
        0.2, 0.1, 0,
      ])
    })
