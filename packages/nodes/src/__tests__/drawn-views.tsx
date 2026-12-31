/**
 * The real floor plan and the real canvas grid with whatever tool is armed, driven by pointer,
 * click and key events in metres, so one scenario runs in both views.
 */
import {
  type AnyNode,
  applySceneSnapshot,
  createSceneApi,
  defaultI18n,
  emitter,
  type GridEvent,
  getSceneDocument,
  PascalI18nProvider,
  sceneRegistry,
  spatialGridManager,
  useScene,
} from '@pascal-app/core'
import {
  Grid,
  PlacementFamilyTool,
  RegistryToolProvider,
  sceneLayout,
  useEditor,
  useKeyboard,
  useMovingNode,
  visibleScene,
} from '@pascal-app/editor'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { _roots, createRoot, type RootState, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { Fragment, type ReactNode, StrictMode } from 'react'
import { createRoot as createDomRoot } from 'react-dom/client'
import { Group, PerspectiveCamera, Ray, Vector3, type WebGLRenderer } from 'three'
import { FloorplanPanel } from '../../../editor/src/components/editor/floorplan-panel'
import { EditorThreeContextBridge } from '../../../editor/src/components/editor/three-context-bridge'
import { watchQuestion } from '../../../editor/src/lib/edit-consent'
import { checkRelease, type InputKind } from './edit-checker'
import { building, level, seed, site } from './editor-scene'
import { paintFrame } from './harness'

type At = [number, number]
type Extra = Record<string, unknown>
export type DrawnView = Awaited<ReturnType<typeof openView>>

/** A peer sends the whole committed scene, including fresh copies of unchanged nodes. */
export async function peerEdit(edit: (scene: ReturnType<typeof getSceneDocument>) => void) {
  const scene = structuredClone(getSceneDocument())
  edit(scene)
  const saved = JSON.stringify(scene, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
  const token = useScene.editToken()
  await act(async () => {
    applySceneSnapshot(JSON.parse(saved), { origin: 'host', explicitPluginInstallState: true })
    useScene.resumeEdit(token)
    await Promise.resolve()
    paintFrame()
  })
}

const DOM = [
  'window',
  'CSS',
  'document',
  'ResizeObserver',
  'MutationObserver',
  'SVGSVGElement',
  'SVGGElement',
  'SVGElement',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'Element',
  'Node',
  'localStorage',
  'getComputedStyle',
] as const

function Keys() {
  useKeyboard()
  return null
}

/** What the canvas mounts for the armed or moving kind. */
function CanvasTools() {
  const tool = useEditor((s) => s.tool)
  const moving = useMovingNode()
  return tool || moving ? <PlacementFamilyTool /> : null
}

/** A storey at the origin with these nodes on it and nothing armed. */
export function storey(nodes: AnyNode[] = [], view: '2d' | '3d' | 'split' = '2d') {
  seed(nodes)
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  for (const node of nodes) spatialGridManager.handleNodeCreated(node, level.id)
  useEditor.setState({ mode: 'select', tool: null, toolDefaults: {}, phase: 'structure' })
  useEditor.getState().setViewLayout(sceneLayout(view))
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
}

async function openPlan(Mode: typeof StrictMode, i18n = defaultI18n) {
  const dom = new Window({ url: 'http://localhost' })
  const saved = DOM.map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  for (const name of DOM)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === 'window' ? dom : (dom as never as Record<string, unknown>)[name],
    })
  // One plan metre is a hundred pixels; happy-dom measures nothing.
  const matrix = { a: 100, b: 0, c: 0, d: 100, e: 0, f: 0, inverse: () => ({ scale: 0.01 }) }
  const point = () => ({
    x: 0,
    y: 0,
    matrixTransform({ scale }: { scale: number }) {
      return { x: this.x * scale, y: this.y * scale }
    },
  })
  Object.assign(dom.SVGGraphicsElement.prototype, { getScreenCTM: () => matrix })
  Object.assign(dom.SVGSVGElement.prototype, {
    getScreenCTM: () => matrix,
    createSVGPoint: point,
    getBoundingClientRect: () => ({
      left: -5000,
      top: -5000,
      right: 5000,
      bottom: 5000,
      width: 10000,
      height: 10000,
    }),
  })
  const root = createDomRoot(
    dom.document.body.appendChild(dom.document.createElement('div')) as never,
  )
  await act(async () =>
    root.render(
      <PascalI18nProvider i18n={i18n}>
        <Mode>
          <Keys />
          <FloorplanPanel />
        </Mode>
      </PascalI18nProvider>,
    ),
  )
  const svg = () => dom.document.querySelector('[data-pascal-floorplan-2d]')!
  return {
    dom,
    root: svg,
    async event(
      type: string,
      [x, z]: At,
      extra: Extra = {},
      target: { dispatchEvent(e: never): unknown } = svg() as never,
    ) {
      const init = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x * 100,
        clientY: z * 100,
        ...extra,
      }
      await act(async () => {
        target.dispatchEvent(
          (type.includes('pointer')
            ? new dom.PointerEvent(type, { pointerId: 1, ...init } as never)
            : new dom.MouseEvent(type, init as never)) as never,
        )
      })
    },
    press(event: Event) {
      dom.dispatchEvent(event as never)
    },
    keyEvent: (type: 'keydown' | 'keyup', key: string, extra: Extra) =>
      new dom.KeyboardEvent(type, {
        key,
        code: key === ' ' ? 'Space' : '',
        bubbles: true,
        cancelable: true,
        ...extra,
      } as never) as unknown as Event,
    async close() {
      await act(async () => root.unmount())
      for (const [name, value] of saved)
        if (value) Object.defineProperty(globalThis, name, value)
        else Reflect.deleteProperty(globalThis, name)
    },
  }
}

async function openCanvas(Mode: typeof StrictMode, also?: ReactNode, keys = true, ground = false) {
  const levelObject = new Group()
  const buildingObject = new Group()
  buildingObject.add(levelObject)
  sceneRegistry.nodes.set(level.id, levelObject)
  sceneRegistry.nodes.set(building.id, buildingObject)
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'HTMLCanvasElement')
  class Canvas extends EventTarget {
    setPointerCapture() {}
    releasePointerCapture() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1000, height: 1000 }
    }
  }
  Object.defineProperty(globalThis, 'HTMLCanvasElement', { configurable: true, value: Canvas })
  const canvas = new Canvas() as unknown as HTMLCanvasElement
  // What covers it on screen is the document's to say.
  Object.assign(canvas, {
    ownerDocument: globalThis.document,
    contains: (at: unknown) => at === canvas,
  })
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(2, 20, 2)
  camera.up.set(0, 0, -1)
  camera.lookAt(2, 0, 2)
  if (ground) {
    camera.position.set(0, 13, 10)
    camera.up.set(0, 1, 0)
    camera.lookAt(0, 0, 0)
  }
  camera.updateMatrixWorld()
  // The site renderer is absent here. Keep the real grid's projection, ray and native event.
  let mesh: ((event: Event) => void) | undefined
  const siteHit = (event: GridEvent) => {
    if (mesh) return
    if (!event.surfaceHit && event.localRay && Math.abs(event.position[1]) < 1e-8) {
      event.surfaceHit = { hostId: site.id, face: 'top' } as GridEvent['surfaceHit']
      event.surfaceNormal = [0, 1, 0]
      event.surfaceLocalPosition = event.localPosition
    }
  }
  if (ground) {
    emitter.on('grid:move', siteHit)
    emitter.on('grid:click', siteHit)
  }
  let state!: RootState
  function Capture() {
    state = useThree()
    return null
  }
  const root = createRoot(canvas)
  await root.configure({
    gl: {
      domElement: canvas,
      render() {},
      setSize() {},
      setPixelRatio() {},
      xr: { isPresenting: false },
    } as unknown as WebGLRenderer,
    camera,
    frameloop: 'never',
    dpr: 1,
    size: { width: 1000, height: 1000, left: 0, top: 0 },
  })
  await act(async () =>
    root.render(
      <RegistryToolProvider
        value={{
          sceneApi: createSceneApi(useScene),
          activeLevelId: level.id,
          isCameraDragging: () => useViewer.getState().cameraDragging,
          selectNode() {},
          unit: 'metric',
        }}
      >
        <Capture />
        {keys && <Keys />}
        <Grid />
        <EditorThreeContextBridge />
        <Mode>
          <CanvasTools />
        </Mode>
        {also}
      </RegistryToolProvider>,
    ),
  )
  const frame = () =>
    act(async () => {
      for (const subscriber of state.internal.subscribers) subscriber.ref.current(state, 0.016)
    })
  await frame()
  const screen = ([x, z]: At) => {
    const p = new Vector3(x, 0, z).project(camera)
    return { clientX: (p.x + 1) * 500, clientY: (1 - p.y) * 500 }
  }
  return {
    scene: () => state.scene,
    camera,
    /** R3F bubbles the first intersection through its parents, then reports the site behind it. */
    pointAt(node: AnyNode, point: Vector3, top = node === site): At {
      const object = new Group()
      if ('start' in node && Array.isArray(node.start))
        object.position.set(node.start[0], 0, node.start[1])
      const ray = new Ray(camera.position, point.clone().sub(camera.position).normalize())
      const floor = ray.at(-camera.position.y / ray.direction.y, new Vector3())
      const targets = node === site ? [site] : [node, level, building, site, site]
      mesh = (nativeEvent) => {
        const { clientX, clientY } = nativeEvent as PointerEvent
        const direction = new Vector3(clientX / 500 - 1, 1 - clientY / 500, 0)
          .unproject(camera)
          .sub(camera.position)
          .normalize()
        const ray = new Ray(camera.position, direction)
        const axis = top ? 'y' : 'z'
        const hit = ray.at((point[axis] - camera.position[axis]) / direction[axis], new Vector3())
        let stopped = false
        for (const target of targets) {
          const handlers = useNodeEvents(target, target.type)
          const event = {
            nativeEvent,
            point: hit,
            object,
            ray,
            button: 0,
            face: { normal: top ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1) },
            stopPropagation() {
              stopped = true
            },
          } as never
          if (nativeEvent.type === 'pointermove') handlers.onPointerMove(event)
          if (nativeEvent.type === 'pointerdown') handlers.onPointerDown(event)
          if (nativeEvent.type === 'pointerup') handlers.onPointerUp(event)
          if (stopped) break
        }
      }
      return [floor.x, floor.z]
    },
    screen,
    async event(type: string, at: At, extra: Extra = {}) {
      const init = {
        ...screen(at),
        pointerId: 1,
        button: 0,
        buttons: 0,
        detail: 1,
        ...extra,
      }
      const make = (Kind = Event) =>
        Object.assign(new Kind(type, { bubbles: true, cancelable: true }), init)
      await act(async () => {
        const native = make()
        canvas.dispatchEvent(native)
        mesh?.(native)
        // A canvas event bubbles to the window; the fake canvas has no parent to do it.
        if (type.startsWith('pointer') || type === 'lostpointercapture') {
          // Beside the plan, the window is the plan's and takes only its own events.
          const heard = make((window as unknown as { Event?: typeof Event }).Event)
          Object.defineProperty(heard, 'target', { value: canvas })
          window.dispatchEvent(heard)
        }
      })
      await frame()
    },
    press(event: Event) {
      window.dispatchEvent(event)
    },
    keyEvent: (type: 'keydown' | 'keyup', key: string, extra: Extra) =>
      Object.assign(new Event(type, { cancelable: true }), {
        key,
        code: key === ' ' ? 'Space' : '',
        ...extra,
      }),
    async close() {
      emitter.off('grid:move', siteHit)
      emitter.off('grid:click', siteHit)
      await act(async () => root.render(null))
      _roots.delete(canvas)
      if (saved) Object.defineProperty(globalThis, 'HTMLCanvasElement', saved)
      else Reflect.deleteProperty(globalThis, 'HTMLCanvasElement')
    },
  }
}

/** Heard by the window alone, these take a press away. */
const LOSES = ['blur', 'pointercancel', 'lostpointercapture', 'pointerup']

/**
 * Opens one view on the seeded storey; close it before the test ends. `strict` mounts every
 * component twice, as development does. `also` is mounted in the canvas with the tools. `split`
 * mounts both views at once, the pointer in the canvas. The plan speaks `i18n`.
 */
export async function openView(
  view: '2d' | '3d' | 'split',
  {
    strict = false,
    ground = false,
    also,
    i18n,
  }: { strict?: boolean; ground?: boolean; also?: ReactNode; i18n?: typeof defaultI18n } = {},
) {
  const Mode = strict ? StrictMode : Fragment
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const plan = view === '3d' ? null : await openPlan(Mode, i18n)
  // Plan-only projects keep the canvas mounted. It owns the placed families in either view.
  const host = await openCanvas(Mode, view === '2d' ? undefined : also, !plan, ground)
  const canvas = view === '2d' ? null : host
  const unwatch = watchQuestion()
  const shown = (canvas ?? plan)!
  const keyed = (plan ?? canvas)!
  // Every release a test makes saves what the last preview showed, unless the press was lost.
  const press = { id: 1, down: false, lost: false }
  let sending = false
  const lose = () => {
    if (!sending) press.lost = true
  }
  for (const type of LOSES) window.addEventListener(type, lose)
  const unsubscribe = useEditor.subscribe((now, was) => {
    if (now.mode !== was.mode || now.tool !== was.tool || visibleScene(now) !== visibleScene(was))
      lose()
  })
  const kindOf = (type: string, { pointerId = 1, buttons }: Extra & { pointerId?: number }) => {
    if (type === 'pointerdown' || (type === 'pointermove' && buttons)) {
      if (!press.down) Object.assign(press, { id: pointerId, down: true, lost: false })
      return 'press'
    }
    if (type === 'pointermove' && buttons === 0 && press.down) press.lost = true
    if (type === 'pointercancel') return 'cancel'
    if (type !== 'pointerup' && type !== 'click') return 'press'
    if (press.lost || pointerId !== press.id) return 'press'
    press.down = false
    return type === 'click' ? 'click' : 'release'
  }
  const event = async (type: string, at: At, extra: Extra = {}) => {
    const kind: InputKind = kindOf(type, extra)
    if (type === 'pointercancel') press.lost = true
    const send = async () => {
      sending = true
      try {
        await shown.event(type, at, extra)
        await act(async () => paintFrame())
      } finally {
        sending = false
      }
    }
    await (type === 'pointermove' ? send() : checkRelease(send, kind))
  }
  const move = (at: At, extra?: Extra) => event('pointermove', at, extra)
  const pressHere = async (at: At, extra: Extra = {}) => {
    await event('pointerdown', at, { buttons: 1, ...extra })
    await event('pointerup', at, extra)
    await event('click', at, { detail: 1, ...extra })
  }
  return {
    plan,
    canvas,
    /** Several inputs can arrive before the next paint. */
    input: shown.event,
    move,
    event,
    pressHere,
    async hover(at: At) {
      const pixel = canvas?.screen(at) ?? { clientX: at[0] * 100, clientY: at[1] * 100 }
      for (let i = 5; i >= 0; i--)
        await move(at, { clientX: pixel.clientX - 4 * i, clientY: pixel.clientY + 2 * i })
    },
    async click(at: At, extra: Extra = {}) {
      await move(at, extra)
      await event('pointerdown', at, extra)
      await event('pointerup', at, extra)
      await event('click', at, { detail: 1, ...extra })
    },
    async doubleClick(at: At, extra: Extra = {}) {
      for (const detail of [1, 2]) {
        await event('pointerdown', at, extra)
        await event('pointerup', at, extra)
        await event('click', at, { ...extra, detail })
      }
      await event('dblclick', at, { ...extra, detail: 2 })
    },
    async key(key: string, extra: Extra = {}) {
      await checkRelease(
        async () => {
          await act(async () => keyed.press(keyed.keyEvent('keydown', key, extra)))
          // A modifier stays down for what follows it.
          if (!['Alt', 'Shift', 'Control', 'Meta'].includes(key))
            await act(async () => keyed.press(keyed.keyEvent('keyup', key, extra)))
        },
        key.startsWith('Arrow') ? 'moves' : key === 'Escape' ? 'cancel' : 'press',
      )
    },
    async close() {
      for (const type of LOSES) window.removeEventListener(type, lose)
      unwatch()
      unsubscribe()
      await host.close()
      await plan?.close()
    },
  }
}
