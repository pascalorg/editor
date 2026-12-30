import { expect, test } from 'bun:test'
import { LevelNode, nodeRegistry, registerNode, sceneRegistry } from '@pascal-app/core'
import { Group, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Vector3 } from 'three'
import {
  createCanvasPicker,
  createMeasurementSurfaceQuerySession,
  isMeasurementOverlay,
} from './surface-pick'

test('a tracing aid that cannot be selected is measured over, an annotation is not', () => {
  const restore = nodeRegistry._snapshot()
  try {
    for (const [kind, selectable] of [
      ['test:underlay', false],
      ['test:annotation', { hitVolume: 'bbox' }],
    ] as const)
      registerNode({
        kind,
        schemaVersion: 1,
        schema: { safeParse: (data: unknown) => ({ success: true, data }) },
        category: 'analysis',
        capabilities: { selectable },
        renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
        defaults: () => ({}),
      } as never)
    expect(isMeasurementOverlay({ type: 'test:underlay' } as never)).toBe(false)
    expect(isMeasurementOverlay({ type: 'test:annotation' } as never)).toBe(true)
  } finally {
    restore()
  }
})

test('disposing a canvas picker releases the inspection surfaces it cached', () => {
  const level = LevelNode.parse({})
  const scene = new Group()
  const surface = new Mesh(new PlaneGeometry(), new MeshBasicMaterial())
  surface.userData.measurementSurface = true
  scene.add(surface)
  sceneRegistry.nodes.set(level.id, new Group())
  const camera = new PerspectiveCamera()
  camera.position.z = 2
  camera.updateMatrixWorld()
  const canvas = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 2, height: 2 }),
  } as HTMLCanvasElement
  const event = { clientX: 1, clientY: 1 } as MouseEvent
  const query = createMeasurementSurfaceQuerySession(scene)
  const picker = createCanvasPicker(camera, canvas, level.id, query, scene)
  try {
    expect(picker.inspect(event, false)).toBeTruthy()
    scene.remove(surface)
    picker.dispose()
    expect(picker.inspect(event, false)).toBeUndefined()
  } finally {
    picker.dispose()
    query.dispose()
    sceneRegistry.nodes.delete(level.id)
    surface.geometry.dispose()
    surface.material.dispose()
  }
})

function pull(origin: [number, number, number], direction: [number, number, number], x = 0) {
  const level = LevelNode.parse({})
  const scene = new Group()
  sceneRegistry.nodes.set(level.id, scene)
  const camera = new PerspectiveCamera()
  camera.position.set(...origin)
  camera.up.set(0, 0, 1)
  camera.lookAt(camera.position.clone().add(new Vector3(...direction)))
  camera.updateMatrixWorld()
  const canvas = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 2, height: 2 }),
  } as HTMLCanvasElement
  const query = createMeasurementSurfaceQuerySession(scene)
  try {
    const picker = createCanvasPicker(camera, canvas, level.id, query, scene)
    return picker.pull({ clientX: 1, clientY: 1 } as MouseEvent, {
      point: [x, 0, 0],
      normal: [0, 1, 0],
    })
  } finally {
    query.dispose()
    sceneRegistry.nodes.delete(level.id)
  }
}

test('returns the signed point on the extrusion axis nearest the pointer ray', () => {
  expect(pull([5, 3, 0], [-1, 0, 0])).toBeCloseTo(3)
  expect(pull([5, -2, 0], [-1, 0, 0])).toBeCloseTo(-2)
})

test('returns null when the pointer ray is parallel to the extrusion axis', () => {
  expect(pull([0, 0, 0], [0, 1, 0], 1)).toBeNull()
})
