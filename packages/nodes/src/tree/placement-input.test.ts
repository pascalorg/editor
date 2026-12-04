import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  clearSceneHistory,
  createSceneApi,
  createTerrainField,
  encodeTerrainField,
  quantize,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { clearGroundGridCursor, getGroundGridCursor } from '@pascal-app/editor'
import { PerspectiveCamera, Vector3 } from 'three'
import type { SiteGroundCanvas, SiteGroundPointerEvent } from '../shared/site-pointer-ground'
import { installTreePlacementInput } from './placement-input'

type Listener = (event: SiteGroundPointerEvent) => void

/** A canvas that only records listeners: the test dispatches the pointer events itself. */
function fakeCanvas(size: number) {
  const listeners = new Map<string, Listener[]>()
  const canvas: SiteGroundCanvas = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: size, height: size }),
    addEventListener: (type, listener) =>
      listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    removeEventListener: (type, listener) =>
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener),
      ),
  }
  const dispatch = (type: string, event: SiteGroundPointerEvent) => {
    for (const listener of listeners.get(type) ?? []) listener(event)
  }
  return { canvas, dispatch }
}

// Flat garden for x < 10, then a hillside rising 0.8 m per metre to 8 m at x = 20.
function hillsideSite() {
  const field = createTerrainField({ origin: [0, -10], spacing: 1, cols: 31, rows: 21 })
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = quantize(
        field,
        Math.min(8, Math.max(0, (col - 10) * 0.8)),
      )
  return SiteNode.parse({ id: 'site_hillside', terrain: encodeTerrainField(field) })
}

afterEach(() => {
  clearGroundGridCursor()
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  clearSceneHistory()
})

describe('tree placement input', () => {
  test('plants on the hillside the pointer moved to, not at the low point it hovered first', () => {
    const site = hillsideSite()
    useScene.setState({
      nodes: { [site.id]: site } as Record<AnyNodeId, AnyNode>,
      rootNodeIds: [site.id as AnyNodeId],
    })
    clearSceneHistory()

    // The camera stands 3 m up in the flat garden. The hillside point (4.8 m high) is above
    // it, so a ray aimed there never crosses any horizontal plane below the camera, such as one
    // left at the hovered garden's height.
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
    camera.position.set(0, 3, 0)
    camera.lookAt(10, 2, 0)
    camera.updateMatrixWorld()
    const size = 1000
    const toClient = (world: Vector3) => {
      const ndc = world.clone().project(camera)
      return { clientX: ((ndc.x + 1) / 2) * size, clientY: ((1 - ndc.y) / 2) * size }
    }
    const lowPoint = new Vector3(5, 0, 1)
    const hillPoint = new Vector3(16, 4.8, -1)

    const { canvas, dispatch } = fakeCanvas(size)
    const targets: ([number, number] | null)[] = []
    const selected: AnyNodeId[] = []
    let planted = 0
    const uninstall = installTreePlacementInput({
      canvas,
      camera,
      sceneApi: createSceneApi(useScene),
      activeLevelId: null,
      selectNode: (id) => selected.push(id),
      owns: () => true,
      seed: 37,
      onTarget: (point) => targets.push(point),
      onRefusal: () => {
        throw new Error('The hillside must accept a tree')
      },
      onPlanted: () => planted++,
    })
    // Alt places off the snap grid, so the landing point is the pointer's own.
    const at = (world: Vector3) => ({ target: null, button: 0, altKey: true, ...toClient(world) })
    try {
      dispatch('pointermove', at(lowPoint))
      expect(targets.at(-1)?.[0]).toBeCloseTo(lowPoint.x, 3)
      expect(getGroundGridCursor()?.y).toBeCloseTo(0, 3)

      dispatch('pointermove', at(hillPoint))
      expect(targets.at(-1)?.[0]).toBeCloseTo(hillPoint.x, 3)
      expect(targets.at(-1)?.[1]).toBeCloseTo(hillPoint.z, 3)
      // The ground grid follows the landing point up the hill.
      expect(getGroundGridCursor()?.y).toBeCloseTo(hillPoint.y, 3)

      dispatch('pointerdown', at(hillPoint))
      dispatch('click', at(hillPoint))
    } finally {
      uninstall()
    }

    expect(planted).toBe(1)
    expect(selected).toHaveLength(1)
    const tree = useScene.getState().nodes[selected[0] as AnyNodeId]
    expect(tree?.type).toBe('tree')
    const position = (tree as { position: [number, number, number] }).position
    expect(position[0]).toBeCloseTo(hillPoint.x, 3)
    expect(position[2]).toBeCloseTo(hillPoint.z, 3)
  })

  test('a press dragged across the canvas (an orbit) plants nothing', () => {
    const site = hillsideSite()
    useScene.setState({
      nodes: { [site.id]: site } as Record<AnyNodeId, AnyNode>,
      rootNodeIds: [site.id as AnyNodeId],
    })
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
    camera.position.set(0, 3, 0)
    camera.lookAt(10, 2, 0)
    camera.updateMatrixWorld()
    const { canvas, dispatch } = fakeCanvas(1000)
    let planted = 0
    const uninstall = installTreePlacementInput({
      canvas,
      camera,
      sceneApi: createSceneApi(useScene),
      activeLevelId: null,
      selectNode: () => {},
      owns: () => true,
      seed: 37,
      onTarget: () => {},
      onRefusal: () => {},
      onPlanted: () => planted++,
    })
    dispatch('pointerdown', { target: null, button: 0, clientX: 400, clientY: 700 })
    dispatch('click', { target: null, button: 0, clientX: 480, clientY: 700 })
    uninstall()
    expect(planted).toBe(0)
  })
})
