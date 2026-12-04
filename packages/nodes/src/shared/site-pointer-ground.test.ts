import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  resolveSiteGround,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { clearGroundGridCursor, getGroundGridCursor } from '@pascal-app/editor'
import { PerspectiveCamera } from 'three'
import {
  installSiteGroundInput,
  publishSiteGroundGrid,
  type SiteGroundCanvas,
  type SiteGroundPointerEvent,
} from './site-pointer-ground'

type Listener = (event: SiteGroundPointerEvent) => void
type Point = [number, number]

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
  const dispatch = (type: string, event: Omit<SiteGroundPointerEvent, 'target'>) => {
    for (const listener of listeners.get(type) ?? []) listener({ target: null, ...event })
  }
  return { canvas, dispatch }
}

/** A flat Site, and a camera 3 m up looking along +X: the lower half of the view is ground, the top is sky. */
function flatSiteInput(handlers: {
  onClick?: (point: Point) => void
  onDoubleClick?: () => void
  onLeave?: () => void
}) {
  const site = SiteNode.parse({ id: 'site_flat' })
  useScene.setState({
    nodes: { [site.id]: site } as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [site.id as AnyNodeId],
  })
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(0, 3, 0)
  camera.lookAt(10, 2, 0)
  camera.updateMatrixWorld()
  const frame = () => ({ site, ground: resolveSiteGround(site.id, useScene.getState().nodes) })
  const { canvas, dispatch } = fakeCanvas(1000)
  const uninstall = installSiteGroundInput({
    canvas,
    camera,
    frame,
    owns: () => true,
    onMove: (point) => publishSiteGroundGrid(point, frame().ground),
    onClick: (point) => handlers.onClick?.(point),
    onDoubleClick: handlers.onDoubleClick,
    onLeave: handlers.onLeave,
  })
  return { dispatch, uninstall }
}

afterEach(() => {
  clearGroundGridCursor()
  useScene.setState({ nodes: {}, rootNodeIds: [] })
})

describe('site ground input', () => {
  test("a double-click's second click adds no point, even a few pixels from the first", () => {
    const clicks: Point[] = []
    let doubleClicks = 0
    const { dispatch, uninstall } = flatSiteInput({
      onClick: (point) => clicks.push(point),
      onDoubleClick: () => doubleClicks++,
    })
    // The hand drifts 3 px between the two clicks of the double-click.
    dispatch('pointerdown', { button: 0, detail: 1, clientX: 500, clientY: 700 })
    dispatch('click', { button: 0, detail: 1, clientX: 500, clientY: 700 })
    dispatch('pointerdown', { button: 0, detail: 2, clientX: 503, clientY: 700 })
    dispatch('click', { button: 0, detail: 2, clientX: 503, clientY: 700 })
    dispatch('dblclick', { button: 0, detail: 2, clientX: 503, clientY: 700 })
    uninstall()
    expect(clicks).toHaveLength(1)
    expect(doubleClicks).toBe(1)
  })

  test('the ground grid clears and the tool hears of it when the pointer leaves the ground', () => {
    let left = 0
    const { dispatch, uninstall } = flatSiteInput({ onLeave: () => left++ })
    dispatch('pointermove', { clientX: 500, clientY: 700 })
    expect(getGroundGridCursor()).not.toBeNull()
    // Above the horizon: the ray meets no ground.
    dispatch('pointermove', { clientX: 500, clientY: 100 })
    uninstall()
    expect(getGroundGridCursor()).toBeNull()
    expect(left).toBe(1)
  })
})
