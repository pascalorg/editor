import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  resolveSiteGround,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { PerspectiveCamera } from 'three'
import { clearGroundGridCursor, getGroundGridCursor } from './site-ground-grid'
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
  owns?: () => boolean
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
    owns: () => handlers.owns?.() ?? true,
    onMove: (point, _event, ground) => publishSiteGroundGrid(point, ground),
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

  test('the ground grid clears and the tool hears of it when the pointer leaves the canvas', () => {
    let left = 0
    const { dispatch, uninstall } = flatSiteInput({ onLeave: () => left++ })
    dispatch('pointermove', { clientX: 500, clientY: 700 })
    expect(getGroundGridCursor()).not.toBeNull()
    // Into the Build panel: the last event the canvas sees is its pointerleave.
    dispatch('pointerleave', { clientX: 1000, clientY: 700 })
    uninstall()
    expect(getGroundGridCursor()).toBeNull()
    expect(left).toBe(1)
  })

  test('the ground grid clears when the pointer stops being the tool’s (a camera drag)', () => {
    let left = 0
    let cameraDragging = false
    const { dispatch, uninstall } = flatSiteInput({
      onLeave: () => left++,
      owns: () => !cameraDragging,
    })
    dispatch('pointermove', { clientX: 500, clientY: 700 })
    expect(getGroundGridCursor()).not.toBeNull()
    cameraDragging = true
    dispatch('pointermove', { clientX: 560, clientY: 690 })
    uninstall()
    expect(getGroundGridCursor()).toBeNull()
    expect(left).toBe(1)
  })

  test('a click from a press the tool took never reaches node selection, even when it places nothing', () => {
    const clicks: Point[] = []
    let cameraDragging = false
    const { dispatch, uninstall } = flatSiteInput({
      onClick: (point) => clicks.push(point),
      owns: () => !cameraDragging,
    })
    const releaseConsumed = (event: Omit<SiteGroundPointerEvent, 'target'>) => {
      let consumed = false
      dispatch('click', { ...event, stopImmediatePropagation: () => (consumed = true) })
      return consumed
    }
    // An orbit: pressed on the ground, released 80 px away over the model.
    dispatch('pointerdown', { button: 0, clientX: 400, clientY: 700 })
    expect(releaseConsumed({ button: 0, clientX: 480, clientY: 640 })).toBe(true)
    // The camera is still dragging when the click arrives.
    dispatch('pointerdown', { button: 0, clientX: 500, clientY: 700 })
    cameraDragging = true
    expect(releaseConsumed({ button: 0, clientX: 500, clientY: 700 })).toBe(true)
    cameraDragging = false
    // Pressed and released on the sky: the ray meets no ground.
    dispatch('pointerdown', { button: 0, clientX: 500, clientY: 100 })
    expect(releaseConsumed({ button: 0, clientX: 500, clientY: 100 })).toBe(true)
    uninstall()
    expect(clicks).toHaveLength(0)
  })

  test('a click whose press the tool did not take passes on', () => {
    const { dispatch, uninstall } = flatSiteInput({ owns: () => false })
    let consumed = false
    dispatch('pointerdown', { button: 0, clientX: 500, clientY: 700 })
    dispatch('click', {
      button: 0,
      clientX: 500,
      clientY: 700,
      stopImmediatePropagation: () => (consumed = true),
    })
    uninstall()
    expect(consumed).toBe(false)
  })
})
