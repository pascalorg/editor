import { expect, spyOn, test } from 'bun:test'
import { RoofSegmentNode, sceneRegistry, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import * as viewer from '@pascal-app/viewer'
import { useViewer } from '@pascal-app/viewer'
import { _roots, act, createRoot, extend } from '@react-three/fiber'
import { createElement } from 'react'
import * as THREE from 'three'
import { useHandleGroup } from '../../../store/use-handle-group'
import { RoofEditSystem } from './roof-edit-system'

extend({ Group: THREE.Group, Mesh: THREE.Mesh, LineSegments: THREE.LineSegments })

test('an open trim group shows what the trim takes off and follows its drag, at a pace, over one shell', async () => {
  const previousViewer = useViewer.getState()
  const previousScene = useScene.getState()
  const previousOverrides = useLiveNodeOverrides.getState()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const events = Object.assign(new EventTarget(), { setTimeout, clearTimeout })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: events })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { body: { style: { cursor: '' } } },
  })
  const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previousAct = actGlobal.IS_REACT_ACT_ENVIRONMENT
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true
  const canvas = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  }) as unknown as HTMLCanvasElement
  const root = createRoot(canvas)
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.set(0, 15, 10)
  camera.lookAt(0, 3, 0)
  camera.updateMatrixWorld()
  const scene = new THREE.Scene()
  const segment = RoofSegmentNode.parse({
    id: 'rseg_batch_drag',
    width: 10,
    depth: 10,
  })
  const source = new THREE.Group()
  const shells = spyOn(viewer, 'generateRoofSegmentGeometry')
  // The drag's own time: however slow the machine, only `pass` moves it on.
  let now = 10_000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const waiting = new Map<object, { at: number; run: () => void }>()
  const { setTimeout: later, clearTimeout: never } = globalThis
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms = 0,
    ...rest: []
  ) => {
    if (!(ms > 0 && ms <= viewer.LIVE_ROOF_REBUILD_MS)) return later(run, ms, ...rest)
    const timer = {}
    waiting.set(timer, { at: now + ms, run })
    return timer
  }) as never)
  const cleared = spyOn(globalThis, 'clearTimeout').mockImplementation(((timer: never) => {
    if (!waiting.delete(timer)) never(timer)
  }) as never)
  const pass = (ms: number) =>
    act(async () => {
      now += ms
      for (const [timer, { at, run }] of [...waiting]) if (at <= now && waiting.delete(timer)) run()
    })
  try {
    sceneRegistry.nodes.set(segment.id, source)
    useScene.setState({ nodes: { [segment.id]: segment }, readOnly: false })
    useViewer.setState({
      hoveredId: null,
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [segment.id] },
    })
    await root.configure({
      gl: {
        domElement: canvas,
        render() {},
        setSize() {},
        setPixelRatio() {},
      } as unknown as THREE.WebGLRenderer,
      camera,
      scene,
      frameloop: 'never',
      dpr: 1,
      size: { width: 100, height: 100, top: 0, left: 0 },
    })
    await act(async () => {
      root.render(createElement(RoofEditSystem))
    })
    const section = () => {
      let fill: THREE.Mesh | undefined
      scene.traverse((object) => {
        if (object instanceof THREE.Mesh && object.geometry.getAttribute('position')?.count)
          fill ??= object
      })
      if (!fill) return null
      const { min, max } = new THREE.Box3().setFromBufferAttribute(
        fill.geometry.getAttribute('position') as THREE.BufferAttribute,
      )
      return { min, max }
    }
    await act(async () =>
      useHandleGroup.setState({ active: { nodeId: segment.id, group: 'trim' } }),
    )
    // Nothing is trimmed yet, so nothing is cut.
    expect(section()).toBeNull()
    await act(async () =>
      useLiveNodeOverrides.getState().set(segment.id, { trim: { ...segment.trim, left: 2 } }),
    )
    // The left side stands at x -5; the section runs where the drag has brought it.
    const cut = section()!
    expect((cut.min.x + cut.max.x) / 2).toBeCloseTo(-3, 1)
    expect(cut.max.z - cut.min.z).toBeGreaterThan(9)

    // More steps than the pace allows: the roof they are cut from is built once, for all of them.
    const drag = (left: number) =>
      act(async () =>
        useLiveNodeOverrides.getState().set(segment.id, { trim: { ...segment.trim, left } }),
      )
    const middle = () => {
      const { min, max } = section()!
      return (min.x + max.x) / 2
    }
    const built = shells.mock.calls.length
    await drag(2.5)
    await drag(3)
    expect(middle()).toBeCloseTo(-3, 0)
    await pass(viewer.LIVE_ROOF_REBUILD_MS - 1)
    expect(middle()).toBeCloseTo(-3, 0)
    // Held still, the last step is shown.
    await pass(1)
    expect(middle()).toBeCloseTo(-2, 0)
    expect(shells.mock.calls.length).toBe(built)
    // Let go before the last step was shown: what was released shows at once, and stays.
    await drag(3.5)
    expect(middle()).toBeCloseTo(-2, 0)
    await act(async () => {
      useScene.setState({
        nodes: { [segment.id]: { ...segment, trim: { ...segment.trim!, left: 4 } } } as never,
      })
      useLiveNodeOverrides.getState().clear(segment.id)
    })
    expect(middle()).toBeCloseTo(-1, 0)
    await pass(viewer.LIVE_ROOF_REBUILD_MS)
    expect(middle()).toBeCloseTo(-1, 0)
    expect(shells.mock.calls.length).toBe(built)

    await act(async () => useHandleGroup.setState({ active: null }))
    expect(section()).toBeNull()
  } finally {
    shells.mockRestore()
    clock.mockRestore()
    timers.mockRestore()
    cleared.mockRestore()
    await act(async () => {
      root.render(null)
    })
    _roots.delete(canvas)
    sceneRegistry.nodes.delete(segment.id)
    useScene.setState(previousScene)
    useViewer.setState(previousViewer)
    useHandleGroup.setState({ active: null })
    useLiveNodeOverrides.setState(previousOverrides)
    actGlobal.IS_REACT_ACT_ENVIRONMENT = previousAct
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
