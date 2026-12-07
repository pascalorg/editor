import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  clearSceneHistory,
  emitter,
  endScenePreview,
  isScenePreviewing,
  LevelNode,
  type PointAskSubmit,
  type PointContext,
  registerPointAskHandler,
  registerPointAskSaveHandler,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { cameraPoseStore } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { PerspectiveCamera, Raycaster, WebGPUCoordinateSystem } from 'three'
import {
  getEditorFloorplanContext,
  setEditorFloorplanContext,
} from '../../components/editor/floorplan-context-bridge'
import {
  getEditorThreeContext,
  setEditorThreeContext,
} from '../../components/editor/three-context-bridge'
import { PointAskBubble } from '../../components/point-ask/bubble'
import { PointAskPins } from '../../components/point-ask/pins'
import useEditor from '../../store/use-editor'
import { asksWait, type BubbleTarget, usePointAsk } from '../../store/use-point-ask'
import { sceneLayout } from '../../store/view-layout'
import { renderCurrentMarkup } from '../../test-utils/render-current-markup'
import * as enrichedCapture from '../enriched-capture/enrich'
import * as enrichedRequests from '../enriched-capture/requests'
import * as captureCrop from './capture-crop'
import { setPointAskBehindQueue, setPointAskBusy } from './host-api'
import {
  captureCommentTarget,
  closeBubble,
  endCompare,
  sendBubble,
  startCompare,
  startPointAskSession,
} from './session'

// The whole ask path with the real stores (hold to see before; an ask while Pascal is working): the session listening to the chat's
// statuses, a turn writing the scene through the store's own actions (each a history step), the pin
// reaching "done", and the hold. Only the chat's words (statuses) and the DOM are stood in for.

const building = BuildingNode.parse({ id: 'building_flow' })
const level = LevelNode.parse({ id: 'level_flow', parentId: building.id })
const wall = WallNode.parse({
  id: 'wall_flow',
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
  height: 2.6,
})
building.children = [level.id]
level.children = [wall.id]

const STOCK_HEIGHT = 2.6
const original = useScene.getState()
const originalWindow = globalThis.window
const originalDocument = globalThis.document
const originalRaf = globalThis.requestAnimationFrame
const originalCancelRaf = globalThis.cancelAnimationFrame
let stopSession = () => {}
let unregisterHandler = () => {}

const target = {
  id: wall.id,
  type: 'wall',
  name: 'Wall',
  levelId: level.id,
  size: { length: 4, height: STOCK_HEIGHT, thickness: 0.2 },
  box: { min: [0, 0, -0.1], max: [4, STOCK_HEIGHT, 0.1] },
} as unknown as BubbleTarget

function resetScene() {
  useScene.setState({
    nodes: { [building.id]: building, [level.id]: level, [wall.id]: wall },
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    readOnly: false,
  } as never)
  clearSceneHistory()
}

beforeEach(() => {
  const stub = { addEventListener() {}, removeEventListener() {} }
  globalThis.window = { ...stub, innerWidth: 1280, innerHeight: 800 } as never
  globalThis.document = { ...stub, hidden: false } as never
  globalThis.requestAnimationFrame = (callback) => {
    callback(0)
    return 0
  }
  globalThis.cancelAnimationFrame = () => {}
  resetScene()
  usePointAsk.setState({ pins: {}, pinOrder: [], bubble: null, comparing: null, busy: false })
  unregisterHandler = registerPointAskHandler(async () => ({ ok: true }))
  stopSession = startPointAskSession()
})

afterEach(() => {
  endCompare()
  endScenePreview()
  stopSession()
  unregisterHandler()
  useScene.setState(original, true)
  clearSceneHistory()
  globalThis.window = originalWindow
  globalThis.document = originalDocument
  if (originalRaf) globalThis.requestAnimationFrame = originalRaf
  else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  if (originalCancelRaf) globalThis.cancelAnimationFrame = originalCancelRaf
  else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
})

/** The person points at the wall and sends; returns the ask's id. */
async function sendAsk() {
  usePointAsk.getState().openBubble({
    targets: [target],
    anchor: [2, 1, 0],
    hit: { point: [2, 1, 0], normal: [0, 0, 1] },
    gesture: 'click',
    capturedAt: new Date().toISOString(),
    camera: null,
    crop: { state: 'failed' },
    draft: '',
    error: null,
  })
  await sendBubble('make this wall taller', { x: 0, y: 0, width: 10, height: 10 })
  const askId = usePointAsk.getState().pinOrder.at(-1)
  if (!askId) throw new Error('the ask did not plant a pin')
  return askId
}

const status = (askId: string, rest: Record<string, unknown>) =>
  emitter.emit('point-ask:status', { askId, ...rest } as never)

/** A scene action of the agent: history tracks it, and is left as it was found (the hosted executor's contract). */
function agentWrite(write: () => void) {
  const wasTracking = useScene.temporal.getState().isTracking
  useScene.temporal.getState().resume()
  try {
    write()
  } finally {
    if (!wasTracking) useScene.temporal.getState().pause()
  }
}

/** What the hosted executor did before it was fixed: always paused after, whatever it found. */
function leftoverPause(write: () => void) {
  useScene.temporal.getState().resume()
  try {
    write()
  } finally {
    useScene.temporal.getState().pause()
  }
}

const wallHeight = () => (useScene.getState().nodes[wall.id] as { height: number }).height

describe('ordinary submissions without enriched capture', () => {
  test('a region reaches the host with only the original ranking and crop keys', async () => {
    const received: PointAskSubmit[] = []
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async (submit) => {
      received.push(submit)
      return { ok: true }
    })
    usePointAsk.getState().openBubble({
      targets: [],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'region',
      capturedAt: '2026-11-01T12:00:00.000Z',
      camera: null,
      region: [0.2, 0.2, 0.6, 0.6],
      area: {
        rect: { x0: 20, y0: 20, x1: 60, y1: 60 },
        click: { x: 40, y: 40 },
        ids: [wall.id],
        more: 0,
      },
      crop: {
        state: 'ready',
        dataUrl: 'data:image/png;base64,AAAA',
        width: 512,
        height: 512,
        marked: false,
      },
      draft: '',
      error: null,
    })
    await sendBubble('what is here?', { x: 0, y: 0, width: 10, height: 10 })

    expect(received).toHaveLength(1)
    const context = received[0]!.context
    expect(context.targets).toEqual([])
    expect(context.inRegion).toEqual({ ids: [wall.id], more: 0 })
    expect(Object.keys(context.inRegion!).sort()).toEqual(['ids', 'more'])
    expect(context.image).toEqual({
      dataUrl: 'data:image/png;base64,AAAA',
      width: 512,
      height: 512,
      marked: false,
    })
    expect(Object.keys(context.image!).sort()).toEqual(['dataUrl', 'height', 'marked', 'width'])
  })
})

test('sending during a cold enriched capture waits beyond the ordinary crop budget', async () => {
  // Only the async renderer boundary and clock are controlled. Pointer handling, pending-crop
  // retention, bubble closure, context construction and the host submission are real.
  const received: PointAskSubmit[] = []
  const previousThree = getEditorThreeContext()
  const previousViewer = useViewer.getState()
  const previousPoint = usePointAsk.getState()
  const previousTimeout = globalThis.setTimeout
  const previousClearTimeout = globalThis.clearTimeout
  const listeners = new Map<string, Set<EventListener>>()
  const timers = new Map<number, { at: number; run: () => void }>()
  let now = 0
  let timerId = 0
  const advanceTo = (time: number) => {
    now = time
    for (const [id, timer] of [...timers]) {
      if (timer.at > now) continue
      timers.delete(id)
      timer.run()
    }
  }
  let fulfill!: (capture: enrichedCapture.EnrichedCapture) => void
  const deferred = new Promise<enrichedCapture.EnrichedCapture>((resolve) => {
    fulfill = resolve
  })
  const capture = spyOn(enrichedCapture, 'captureEnrichedRegion').mockReturnValue(deferred)
  stopSession()
  unregisterHandler()
  unregisterHandler = registerPointAskHandler(async (submit) => {
    received.push(submit)
    return { ok: true }
  })
  try {
    globalThis.setTimeout = ((callback: () => void, delay = 0) => {
      const id = ++timerId
      timers.set(id, { at: now + delay, run: callback })
      return id
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((id: number) => timers.delete(id)) as unknown as typeof clearTimeout
    globalThis.window = {
      innerWidth: 100,
      innerHeight: 100,
      addEventListener(type: string, listener: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(listener)
      },
      removeEventListener(type: string, listener: EventListener) {
        listeners.get(type)?.delete(listener)
      },
    } as never
    const canvas = {
      style: {},
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    } as unknown as HTMLCanvasElement
    const camera = new PerspectiveCamera(60, 1, 0.1, 100)
    camera.position.set(2, 3, 7)
    camera.lookAt(2, 1, 0)
    camera.updateMatrixWorld(true)
    setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
    const hidden = WallNode.parse({
      id: 'wall_hidden',
      parentId: level.id,
      start: [0, -1],
      end: [4, -1],
      height: 2.6,
    })
    useScene.setState({ nodes: { ...useScene.getState().nodes, [hidden.id]: hidden } })
    useViewer.setState({ selection: { ...previousViewer.selection, levelId: level.id } })
    stopSession = startPointAskSession({ enrichedRegions: true })
    usePointAsk.setState({ active: true, playful: false, hover: null })
    const pointer = (type: string, x: number, y: number) => {
      const event = {
        target: canvas,
        button: 0,
        pointerType: 'mouse',
        clientX: x,
        clientY: y,
        shiftKey: false,
        timeStamp: now,
        preventDefault() {},
        stopImmediatePropagation() {},
      } as unknown as Event
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    pointer('pointerdown', 10, 10)
    pointer('pointermove', 90, 90)
    pointer('pointerup', 90, 90)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(usePointAsk.getState().bubble?.area?.ids).toContain(hidden.id)
    expect(usePointAsk.getState().bubble?.crop.state).toBe('pending')

    const sending = sendBubble('what is visible?', { x: 0, y: 0, width: 10, height: 10 })
    expect(usePointAsk.getState().bubble).toBeNull()
    advanceTo(2_000)
    await Promise.resolve()
    await Promise.resolve()
    expect(received).toHaveLength(0)

    const result: enrichedCapture.EnrichedCapture = {
      crop: { dataUrl: 'data:image/jpeg;base64,CROP', width: 512, height: 512 },
      camera: {
        position: [2, 3, 7],
        target: [2, 1, 0],
        fov: 60,
        aspect: 1,
        projection: 'perspective',
      },
      region: {
        canvasRect: { x0: 10, y0: 10, x1: 90, y1: 90 },
        cropRect: { x0: 0, y0: 0, x1: 512, y1: 512 },
      },
      world: {
        center: [2, 1, 0],
        topLeft: null,
        topRight: null,
        bottomLeft: null,
        bottomRight: null,
      },
      visible: [
        { id: wall.id, share: 0.75 },
        { class: 'background', share: 0.25 },
      ],
      rooms: [],
      legend: [],
      legendText: 'Visible wall and sky',
      segmented: { dataUrl: 'data:image/png;base64,MAP', width: 512, height: 512 },
    }
    advanceTo(4_200)
    fulfill(result)
    await sending

    expect(received).toHaveLength(1)
    expect(received[0]!.context.inRegion).toEqual({
      ids: [wall.id],
      more: 0,
      visible: result.visible,
      world: result.world,
      rooms: [],
    })
    expect(received[0]!.context.image).toEqual({
      ...result.crop,
      marked: false,
      segmented: result.segmented,
      legend: [],
      legendText: result.legendText,
    })
    const pin = usePointAsk.getState().pins[received[0]!.askId]!
    expect(pin.model.targetIds).toEqual([wall.id])
    expect(pin.anchor).toEqual([2, 1, 0])
    expect(pin.before?.dataUrl).toBe(result.crop.dataUrl)
  } finally {
    capture.mockRestore()
    stopSession()
    globalThis.setTimeout = previousTimeout
    globalThis.clearTimeout = previousClearTimeout
    setEditorThreeContext(previousThree)
    useViewer.setState(previousViewer, true)
    usePointAsk.setState(previousPoint, true)
  }
})

describe('a history left untracked after the turn', () => {
  test('refuses the hold, and the card is told why (it was silent: the owner, 12 October)', async () => {
    const askId = await sendAsk()
    status(askId, { status: 'working', sentence: 'Raising the wall' })
    leftoverPause(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(askId, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    expect(startCompare(askId)).toBe(false)
    expect(isScenePreviewing()).toBe(false)
    expect(usePointAsk.getState().compareRefusal).toEqual({ askId, reason: 'history-held' })
  })
})

describe('hold to see before, end to end', () => {
  test('a turn that wrote the scene can be held to show the scene as it was', async () => {
    const askId = await sendAsk()
    status(askId, { status: 'working', sentence: 'Raising the wall' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(askId, {
      status: 'ended',
      outcome: 'completed',
      asked: false,
      wroteScene: true,
    })
    expect(usePointAsk.getState().pins[askId]?.model.state).toBe('done')
    expect(wallHeight()).toBe(3.4)

    expect(startCompare(askId)).toBe(true)
    expect(isScenePreviewing()).toBe(true)
    expect(wallHeight()).toBe(STOCK_HEIGHT)
    expect(usePointAsk.getState().comparing).toBe(askId)

    endCompare()
    expect(isScenePreviewing()).toBe(false)
    expect(wallHeight()).toBe(3.4)
    expect(usePointAsk.getState().comparing).toBeNull()
  })

  test('a turn of several writes shows the state from before the first of them', async () => {
    const askId = await sendAsk()
    status(askId, { status: 'working', sentence: 'Building' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3 }))
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.2 }))
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(askId, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    expect(startCompare(askId)).toBe(true)
    expect(wallHeight()).toBe(STOCK_HEIGHT)
  })

  test('a write that lands before the chat reports "working" is not part of the before', async () => {
    const askId = await sendAsk()
    // The chat accepted the ask; its first write comes before its first status.
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(askId, { status: 'working', sentence: 'Reading your request' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.8 }))
    status(askId, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    expect(startCompare(askId)).toBe(true)
    expect(wallHeight()).toBe(STOCK_HEIGHT)
  })

  test('a turn that is not writing does not stop the hold, even when a pin never heard its end', async () => {
    const first = await sendAsk()
    status(first, { status: 'working', sentence: 'Raising the wall' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(first, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    // Another ask whose end the pin never heard: it says "working", but the chat is idle.
    const stuck = usePointAsk.getState().pins[first]
    if (!stuck) throw new Error('the ask has no pin')
    usePointAsk.getState().addPin({
      ...stuck,
      model: { ...stuck.model, askId: 'ask_stuck', state: 'working' },
    })
    usePointAsk.setState({ busy: false })
    expect(startCompare(first)).toBe(true)
    endCompare()
    usePointAsk.setState({ busy: true })
    expect(startCompare(first)).toBe(false)
    expect(usePointAsk.getState().compareRefusal).toEqual({
      askId: first,
      reason: 'turn-working',
    })
  })
})

function openBubbleOnWall(draft = '') {
  usePointAsk.getState().openBubble({
    targets: [target],
    anchor: [2, 1, 0],
    hit: { point: [2, 1, 0], normal: [0, 0, 1] },
    gesture: 'click',
    capturedAt: new Date().toISOString(),
    camera: null,
    crop: { state: 'failed' },
    draft,
    error: null,
  })
}

describe('an ask while Pascal is working', () => {
  test('is handed to the chat, which queues it as its own turn: the pin says queued', async () => {
    const handed: string[] = []
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async (submit) => {
      handed.push(submit.askId)
      emitter.emit('point-ask:status', { askId: submit.askId, status: 'queued' } as never)
      return { ok: true }
    })
    usePointAsk.setState({ busy: true })
    openBubbleOnWall()
    await sendBubble('make this wall taller', { x: 0, y: 0, width: 10, height: 10 })
    const state = usePointAsk.getState()
    expect(handed).toHaveLength(1)
    expect(state.bubble).toBeNull()
    expect(state.pinOrder).toHaveLength(1)
    expect(state.pins[handed[0]!]?.model.state).toBe('queued')
  })

  test("takes none of the running turn's changes, and its before is the scene when its own turn starts", async () => {
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async (submit) => {
      emitter.emit('point-ask:status', { askId: submit.askId, status: 'queued' } as never)
      return { ok: true }
    })
    // An earlier ask is running and writes.
    const running = await sendAsk()
    status(running, { status: 'working', sentence: 'Raising the wall' })
    usePointAsk.setState({ busy: true })
    openBubbleOnWall()
    await sendBubble('paint it', { x: 0, y: 0, width: 10, height: 10 })
    const queued = usePointAsk.getState().pinOrder.at(-1)!
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3 }))
    status(running, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    expect(usePointAsk.getState().pins[queued]?.model.committed).toBe(false)
    // Its own turn starts and writes.
    status(queued, { status: 'working', sentence: 'Painting' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(queued, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    const pin = usePointAsk.getState().pins[queued]?.model
    expect(pin?.state).toBe('done')
    expect(pin?.changedTargetIds).toEqual([wall.id])
    expect(startCompare(queued)).toBe(true)
    // The state it started from: the running turn's change is in it.
    expect(wallHeight()).toBe(3)
  })

  test('a host that does not queue answers busy, and the bubble comes back with its reason', async () => {
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async () => ({
      ok: false,
      code: 'busy',
      message: 'Pascal is working. Ask again when it is done.',
    }))
    openBubbleOnWall()
    await sendBubble('make this wall taller', { x: 0, y: 0, width: 10, height: 10 })
    const state = usePointAsk.getState()
    expect(state.pinOrder).toHaveLength(0)
    expect(state.bubble?.error).toBe('Pascal is working. Ask again when it is done.')
  })
})

describe("which pin takes the scene's changes", () => {
  test("a stale pin never absorbs the running ask's changes: they go to its pin alone", async () => {
    // Two earlier asks said "working" and the pin never heard their end (a dropped turn, a reload of
    // the chat), and they point at the same wall.
    const staleWorking = await sendAsk()
    status(staleWorking, { status: 'working', sentence: 'Raising the wall' })
    const staleAsking = await sendAsk()
    status(staleAsking, { status: 'working', sentence: 'Painting' })
    status(staleAsking, { status: 'asking', question: 'Which colour?' })
    // The ask that runs now.
    const running = await sendAsk()
    status(running, { status: 'working', sentence: 'Reading your request' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(running, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })

    const { pins } = usePointAsk.getState()
    expect(pins[running]?.model.state).toBe('done')
    expect(pins[running]?.model.changedTargetIds).toEqual([wall.id])
    for (const stale of [staleWorking, staleAsking]) {
      expect(pins[stale]?.model.committed).toBe(false)
      expect(pins[stale]?.model.changedTargetIds).toEqual([])
      expect(pins[stale]?.model.alsoChangedIds).toEqual([])
      expect(pins[stale]?.model.state).not.toBe('done')
    }
  })

  test('changes made before any ask is working go to no pin', async () => {
    const waiting = await sendAsk()
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(waiting, { status: 'ended', outcome: 'completed', asked: false, wroteScene: false })
    expect(usePointAsk.getState().pins[waiting]?.model.committed).toBe(false)
  })

  test("a stale pin is settled when another ask starts working: it is not left 'working'", async () => {
    const stale = await sendAsk()
    status(stale, { status: 'working', sentence: 'Raising the wall' })
    const running = await sendAsk()
    status(running, { status: 'working', sentence: 'Reading your request' })
    expect(usePointAsk.getState().pins[stale]?.model.state).not.toBe('working')
    expect(usePointAsk.getState().pins[running]?.model.state).toBe('working')
  })

  test("a plain message's changes after an ask whose end was never heard are no ask's", async () => {
    const stale = await sendAsk()
    setPointAskBusy(true)
    status(stale, { status: 'working', sentence: 'Raising the wall' })
    // The chat goes idle without the pin having heard the end, then a plain message runs.
    setPointAskBusy(false)
    setPointAskBusy(true)
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    setPointAskBusy(false)
    const pin = usePointAsk.getState().pins[stale]?.model
    expect(pin?.committed).toBe(false)
    expect(pin?.state).not.toBe('working')
  })
})

describe('messages already queued or held', () => {
  // The chat queues an ask behind messages that wait (a queue held after an error needs Resume),
  // with no turn running: the bubble must say Queue, but nothing is working.
  test('a new ask waits behind them: the bubble says Queue, and no turn is said to run', () => {
    expect(asksWait(usePointAsk.getState())).toBe(false)
    setPointAskBehindQueue(true)
    const state = usePointAsk.getState()
    expect(asksWait(state)).toBe(true)
    expect(state.busy).toBe(false)
    setPointAskBehindQueue(false)
    expect(asksWait(usePointAsk.getState())).toBe(false)
  })

  test('a running turn makes asks wait too, whether or not anything is queued', () => {
    setPointAskBusy(true)
    expect(asksWait(usePointAsk.getState())).toBe(true)
    setPointAskBusy(false)
    expect(asksWait(usePointAsk.getState())).toBe(false)
  })

  test('they do not refuse a hold, nor settle a pin the way an idle chat does', async () => {
    const askId = await sendAsk()
    status(askId, { status: 'working', sentence: 'Raising the wall' })
    agentWrite(() => useScene.getState().updateNode(wall.id, { height: 3.4 }))
    status(askId, { status: 'ended', outcome: 'completed', asked: false, wroteScene: true })
    setPointAskBehindQueue(true)
    expect(startCompare(askId)).toBe(true)
  })
})

describe('pending ordinary crops and session option updates', () => {
  test('sending an ordinary click while its crop is still pending retains the picture', async () => {
    const received: PointAskSubmit[] = []
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const listeners = new Map<string, Set<EventListener>>()
    let fulfill!: (crop: captureCrop.CapturedCrop) => void
    const deferred = new Promise<captureCrop.CapturedCrop>((resolve) => {
      fulfill = resolve
    })
    const cropSpy = spyOn(captureCrop, 'captureViewCrop').mockReturnValue(deferred)
    stopSession()
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async (submit) => {
      received.push(submit)
      return { ok: true }
    })
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 3, 7)
      camera.lookAt(2, 1, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      stopSession = startPointAskSession({ enrichedRegions: false, freeClick: false })
      usePointAsk.setState({
        active: true,
        playful: false,
        hover: {
          kind: 'wall',
          target,
          hit: { point: [2, 1, 0], normal: [0, 0, 1] },
          label: 'Wall',
          size: '4 m',
          position: 'on Level',
        } as never,
      })
      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: 0,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }
      pointer('pointerdown', 50, 50)
      pointer('pointerup', 50, 50)
      expect(cropSpy).toHaveBeenCalledTimes(1)
      expect(usePointAsk.getState().bubble?.crop.state).toBe('pending')

      const sending = sendBubble('what is this?', { x: 0, y: 0, width: 10, height: 10 })
      expect(usePointAsk.getState().bubble).toBeNull()
      fulfill({ dataUrl: 'data:image/jpeg;base64,ORDINARY', width: 512, height: 512 })
      await sending

      expect(received).toHaveLength(1)
      expect(received[0]!.context.image).toEqual({
        dataUrl: 'data:image/jpeg;base64,ORDINARY',
        width: 512,
        height: 512,
        marked: false,
      })
    } finally {
      cropSpy.mockRestore()
      stopSession()
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })

  test('calling startPointAskSession while already active updates enrichedRegions and freeClick', () => {
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const listeners = new Map<string, Set<EventListener>>()
    const enrichedSpy = spyOn(enrichedCapture, 'captureEnrichedRegion').mockReturnValue(
      new Promise(() => {}),
    )
    stopSession()
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 3, 7)
      camera.lookAt(2, 1, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      const firstStop = startPointAskSession({ enrichedRegions: false, freeClick: false })
      const secondStop = startPointAskSession({ enrichedRegions: true, freeClick: true })
      expect(secondStop).toBe(firstStop)
      stopSession = secondStop

      usePointAsk.setState({ active: true, playful: false, hover: null })
      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: 0,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }
      pointer('pointerdown', 50, 50)
      pointer('pointerup', 50, 50)
      expect(usePointAsk.getState().bubble?.targets).toEqual([])
      expect(enrichedSpy).toHaveBeenCalledTimes(1)
    } finally {
      enrichedSpy.mockRestore()
      stopSession()
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })

  test('enriched region keeps the ordinary photo when ID-pass enrichment fails', async () => {
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const listeners = new Map<string, Set<EventListener>>()
    const enrichedSpy = spyOn(enrichedCapture, 'captureEnrichedRegion').mockRejectedValue(
      new enrichedCapture.EnrichmentFallbackError('id pass timed out', {
        dataUrl: 'data:image/jpeg;base64,FALLBACK',
        width: 512,
        height: 384,
      }),
    )
    stopSession()
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 3, 7)
      camera.lookAt(2, 1, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      stopSession = startPointAskSession({ enrichedRegions: true, freeClick: true })

      usePointAsk.setState({ active: true, playful: false, hover: null })
      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: type === 'pointerdown' ? 0 : 100,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }
      pointer('pointerdown', 10, 10)
      pointer('pointermove', 60, 60)
      pointer('pointerup', 60, 60)
      await new Promise((resolve) => setTimeout(resolve, 10))
      const crop = usePointAsk.getState().bubble?.crop
      expect(crop?.state).toBe('ready')
      expect(crop?.dataUrl).toBe('data:image/jpeg;base64,FALLBACK')
      expect(crop?.enriched).toBeUndefined()
    } finally {
      enrichedSpy.mockRestore()
      stopSession()
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })

  test('enriched region center shifts both bubble and pin footprints onto the new center plane', async () => {
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const listeners = new Map<string, Set<EventListener>>()
    let resolveEnriched: ((value: enrichedCapture.EnrichedCapture) => void) | undefined
    const makeEnriched = (center: [number, number, number]): enrichedCapture.EnrichedCapture => ({
      crop: { dataUrl: 'data:image/jpeg;base64,ENRICHED', width: 200, height: 200 },
      camera: {
        position: [2, 3, 7],
        target: [2, 1, 0],
        fov: 60,
        aspect: 1,
        projection: 'perspective',
      },
      region: {
        canvasRect: { x0: 10, y0: 10, x1: 60, y1: 60 },
        cropRect: { x0: 0, y0: 0, x1: 200, y1: 200 },
      },
      world: {
        center,
        topLeft: null,
        topRight: null,
        bottomLeft: null,
        bottomRight: null,
      },
      visible: [{ id: wall.id, share: 0.45 }],
      legend: [],
      legendText: '',
      rooms: [],
      segmented: { dataUrl: 'data:image/png;base64,MAP', width: 200, height: 200 },
    })
    const enrichedSpy = spyOn(enrichedCapture, 'captureEnrichedRegion').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEnriched = resolve
        }),
    )
    const received: PointAskSubmit[] = []
    unregisterHandler()
    unregisterHandler = registerPointAskHandler(async (submit) => {
      received.push(submit)
      return { ok: true }
    })
    stopSession()
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 8, 6)
      camera.lookAt(2, 0, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      stopSession = startPointAskSession({ enrichedRegions: true, freeClick: true })

      usePointAsk.setState({ active: true, playful: false, hover: null })
      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: type === 'pointerdown' ? 0 : 100,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }

      // Case 1: enriched capture resolves while bubble is open.
      pointer('pointerdown', 25, 25)
      pointer('pointermove', 75, 75)
      pointer('pointerup', 75, 75)
      const shiftedBubbleCenter: [number, number, number] = [2, 1.5, -1]
      resolveEnriched?.(makeEnriched(shiftedBubbleCenter))
      await new Promise((resolve) => setTimeout(resolve, 10))
      const bubble = usePointAsk.getState().bubble
      expect(bubble?.anchor).toEqual(shiftedBubbleCenter)
      expect(bubble?.footprint?.center).toEqual(shiftedBubbleCenter)
      expect(bubble?.footprint?.corners).toHaveLength(4)
      for (const corner of bubble?.footprint?.corners ?? []) {
        expect(corner[1]).toBeCloseTo(shiftedBubbleCenter[1], 5)
      }

      // Case 2: sendBubble awaits pending enrichment and updates planted pin footprint together with anchor.
      usePointAsk.getState().closeBubble('dismiss')
      pointer('pointerdown', 25, 25)
      pointer('pointermove', 75, 75)
      pointer('pointerup', 75, 75)
      const sending = sendBubble('Inspect shifted region', { x: 0, y: 0, width: 10, height: 10 })
      const shiftedPinCenter: [number, number, number] = [1, 2.25, -0.5]
      resolveEnriched?.(makeEnriched(shiftedPinCenter))
      await sending
      expect(received).toHaveLength(1)
      const askId = usePointAsk.getState().pinOrder.at(-1)!
      const pin = usePointAsk.getState().pins[askId]
      expect(pin?.anchor).toEqual(shiftedPinCenter)
      expect(pin?.footprint?.center).toEqual(shiftedPinCenter)
      expect(pin?.footprint?.corners).toHaveLength(4)
      for (const corner of pin?.footprint?.corners ?? []) {
        expect(corner[1]).toBeCloseTo(shiftedPinCenter[1], 5)
      }
    } finally {
      enrichedSpy.mockRestore()
      stopSession()
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })

  test('dismissing an open persistent comment card by clicking the canvas does not plant a new bubble', () => {
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const listeners = new Map<string, Set<EventListener>>()
    stopSession()
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      globalThis.document = {
        ...globalThis.document,
        querySelector: () => null,
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 3, 7)
      camera.lookAt(2, 1, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      stopSession = startPointAskSession({ freeClick: true })

      usePointAsk.getState().addPin({
        model: {
          askId: 'pin_persistent',
          state: 'queued',
          targetIds: [wall.id],
          changedTargetIds: [],
          alsoChangedIds: [],
          landed: 0,
          committed: false,
          ended: false,
          undone: false,
          kept: false,
          text: 'Check this wall',
          sentence: '',
        },
        behavior: 'persistent',
        anchor: [2, 1, 0],
        local: null,
        label: 'Wall',
        levelId: level.id,
        retireAt: null,
        createdAt: 0,
      })
      usePointAsk.setState({
        active: true,
        playful: false,
        hover: null,
        bubble: null,
        cardFor: 'pin_persistent',
      })

      let prevented = false
      let stopped = false
      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: 0,
          preventDefault() {
            prevented = true
          },
          stopImmediatePropagation() {
            stopped = true
          },
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }

      pointer('pointerdown', 50, 50)
      pointer('pointerup', 50, 50)
      expect(prevented).toBe(true)
      expect(stopped).toBe(true)
      expect(usePointAsk.getState().cardFor).toBeNull()
      expect(usePointAsk.getState().bubble).toBeNull()

      pointer('pointerdown', 50, 50)
      pointer('pointerup', 50, 50)
      expect(usePointAsk.getState().bubble).not.toBeNull()
    } finally {
      stopSession()
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })

  test('dismissing an enriched region aborts capture and cancels its id pass immediately', async () => {
    const previousThree = getEditorThreeContext()
    const previousPoint = usePointAsk.getState()
    const previousProjectId = useViewer.getState().projectId
    const listeners = new Map<string, Set<EventListener>>()
    let capturedSignal: AbortSignal | undefined
    const enrichedSpy = spyOn(enrichedCapture, 'captureEnrichedRegion').mockImplementation(
      (_rect, options) => {
        capturedSignal = options?.signal
        return new Promise(() => {})
      },
    )
    stopSession()
    try {
      globalThis.window = {
        innerWidth: 100,
        innerHeight: 100,
        addEventListener(type: string, listener: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(listener)
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener)
        },
      } as never
      const canvas = {
        style: {},
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          width: 100,
          height: 100,
        }),
      } as unknown as HTMLCanvasElement
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(2, 3, 7)
      camera.lookAt(2, 1, 0)
      camera.updateMatrixWorld(true)
      setEditorThreeContext({ camera, raycaster: new Raycaster(), domElement: canvas })
      useViewer.setState({ projectId: 'proj_dismiss_cancel' })
      stopSession = startPointAskSession({ enrichedRegions: true, freeClick: false })
      usePointAsk.setState({ active: true, playful: false, hover: null })

      const pointer = (type: string, x: number, y: number) => {
        const event = {
          target: canvas,
          button: 0,
          pointerType: 'mouse',
          clientX: x,
          clientY: y,
          shiftKey: false,
          timeStamp: 0,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as Event
        for (const listener of listeners.get(type) ?? []) listener(event)
      }

      pointer('pointerdown', 20, 20)
      pointer('pointermove', 80, 80)
      pointer('pointerup', 80, 80)
      expect(usePointAsk.getState().bubble?.crop.state).toBe('pending')
      expect(capturedSignal?.aborted).toBe(false)

      closeBubble('dismiss')
      expect(capturedSignal?.aborted).toBe(true)
      expect(usePointAsk.getState().bubble).toBeNull()

      // Directly exercise captureViewCrop + expectIdPass cancellation: aborting clears pending idPass
      // without issuing a delayed busy retry.
      const emittedIds: string[] = []
      const onGenerate = (event: { requestId?: string }) => {
        if (event.requestId) emittedIds.push(event.requestId)
      }
      emitter.on('camera-controls:generate-thumbnail', onGenerate as never)
      const controller = new AbortController()
      try {
        const pending = captureCrop.captureViewCrop(
          { x0: 10, y0: 10, x1: 60, y1: 60 },
          { pad: 0, idPass: true, signal: controller.signal },
        )
        expect(emittedIds).toHaveLength(1)
        const requestId = emittedIds[0]!
        controller.abort()
        await expect(pending).rejects.toThrow('Capture cancelled')
        expect(enrichedRequests.isIdPassCancelled(requestId)).toBe(true)
        expect(enrichedRequests.takeIdPass(requestId)).toBeNull()
        expect(emittedIds).toHaveLength(1)
      } finally {
        emitter.off('camera-controls:generate-thumbnail', onGenerate as never)
      }
    } finally {
      enrichedSpy.mockRestore()
      stopSession()
      useViewer.setState({ projectId: previousProjectId })
      setEditorThreeContext(previousThree)
      usePointAsk.setState(previousPoint, true)
    }
  })
})

test('a hidden tab declines a crop without asking the renderer for a frame', async () => {
  const previousHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  const requests: string[] = []
  const onRequest = () => {
    requests.push('capture')
  }
  emitter.on('camera-controls:generate-thumbnail', onRequest)
  try {
    await expect(captureCrop.captureViewCrop({ x0: 0, y0: 0, x1: 100, y1: 100 })).rejects.toThrow(
      'background tab',
    )
    expect(requests).toEqual([])
  } finally {
    emitter.off('camera-controls:generate-thumbnail', onRequest)
    if (previousHidden) {
      Object.defineProperty(document, 'hidden', previousHidden)
    } else {
      Reflect.deleteProperty(document, 'hidden')
    }
  }
})

test('captureCommentTarget captures visible footprint corners even when the anchor projects offscreen, and rejects when both are unavailable', async () => {
  const previousFloorplan = getEditorFloorplanContext()
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const camera = {
    projection: 'orthographic' as const,
    position: [0, 10, 0] as [number, number, number],
    target: [0, 0, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
    viewWidth: 10,
  }
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  try {
    useEditor.setState({
      viewLayouts: { ...previousLayouts, edit: sceneLayout('2d') },
    })
    useViewer.setState({
      selection: { ...previousSelection, levelId: level.id },
    })
    setEditorFloorplanContext({
      svgElement: {} as SVGSVGElement,
      sceneElement: null,
      getRect: () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      projectWorld: (point) =>
        point[0] === 0 && point[2] === 0
          ? { x: -40, y: 120, ok: false }
          : { x: 200 + point[0] * 50, y: 200 + point[2] * 50, ok: true },
      getCamera: () => camera,
      screenToWorld: () => null,
      cameraRay: () => null,
      pickAtScreenPoint: () => null,
      getLevelY: () => 0,
      isSpacePanPressed: () => false,
      applyPose: () => {},
      captureCrop: async (rect) => {
        capturedRects.push(rect)
        return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
      },
    })
    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_offscreen_anchor',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '2d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera,
      region: [0.25, 0.25, 0.5, 0.5],
    }

    const refreshed = await captureCommentTarget(
      baseContext,
      [0, 0, 0],
      {
        center: [2, 0, 1.5],
        normal: [0, 1, 0],
        corners: [
          [1, 0, 1],
          [3, 0, 2],
        ],
      },
      new AbortController().signal,
    )
    expect(refreshed.image?.dataUrl).toBe('data:image/jpeg;base64,AQID')
    expect(capturedRects).toHaveLength(1)
    expect(capturedRects[0]).toEqual({ x0: 250, y0: 250, x1: 350, y1: 300 })

    await expect(
      captureCommentTarget(baseContext, [0, 0, 0], undefined, new AbortController().signal),
    ).rejects.toThrow('outside the visible pane')
  } finally {
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorFloorplanContext(previousFloorplan)
  }
})

test('captureCommentTarget uses visible footprint corners when another corner is offscreen, and rejects when viewer is on another level', async () => {
  const previousFloorplan = getEditorFloorplanContext()
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const camera = {
    projection: 'orthographic' as const,
    position: [0, 10, 0] as [number, number, number],
    target: [0, 0, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
    viewWidth: 10,
  }
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  try {
    useEditor.setState({
      viewLayouts: { ...previousLayouts, edit: sceneLayout('2d') },
    })
    useViewer.setState({
      selection: { ...previousSelection, levelId: level.id },
    })
    setEditorFloorplanContext({
      svgElement: {} as SVGSVGElement,
      sceneElement: null,
      getRect: () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      projectWorld: (point) =>
        (point[0] === 0 && point[2] === 0) || (point[0] === -2 && point[2] === -2)
          ? { x: -40, y: 120, ok: false }
          : { x: 200 + point[0] * 50, y: 200 + point[2] * 50, ok: true },
      getCamera: () => camera,
      screenToWorld: () => null,
      cameraRay: () => null,
      pickAtScreenPoint: () => null,
      getLevelY: () => 0,
      isSpacePanPressed: () => false,
      applyPose: () => {},
      captureCrop: async (rect) => {
        capturedRects.push(rect)
        return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
      },
    })
    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_partial_footprint',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '2d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera,
      region: [0.25, 0.25, 0.5, 0.5],
    }

    const refreshed = await captureCommentTarget(
      baseContext,
      [0, 0, 0],
      {
        center: [2, 0, 1.5],
        normal: [0, 1, 0],
        corners: [
          [-2, 0, -2],
          [1, 0, 1],
          [3, 0, 2],
        ],
      },
      new AbortController().signal,
    )
    expect(refreshed.image?.dataUrl).toBe('data:image/jpeg;base64,AQID')
    expect(capturedRects).toHaveLength(1)
    expect(capturedRects[0]).toEqual({ x0: 250, y0: 250, x1: 350, y1: 300 })

    useViewer.setState({
      selection: { ...previousSelection, levelId: 'level_other' },
    })
    await expect(
      captureCommentTarget(
        baseContext,
        [2, 0, 1.5],
        {
          center: [2, 0, 1.5],
          normal: [0, 1, 0],
          corners: [
            [1, 0, 1],
            [3, 0, 2],
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('another level')
    expect(capturedRects).toHaveLength(1)
  } finally {
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorFloorplanContext(previousFloorplan)
  }
})

test('PointAskPins hover popover populates summary from distinct pin.label while leaving equal-label summary empty for host overrides', () => {
  const previousPoint = usePointAsk.getState()
  try {
    usePointAsk.setState({
      pins: {
        ask_standalone: {
          behavior: 'persistent',
          anchor: [1, 1, 0],
          local: null,
          label: 'Kitchen · north wall',
          levelId: level.id,
          retireAt: null,
          createdAt: 1,
          model: {
            askId: 'ask_standalone',
            text: 'Move this wall 20cm',
            targetIds: [],
            state: 'queued',
            ended: false,
            kept: false,
            undone: false,
            landed: 0,
            committed: false,
            changedTargetIds: [],
            alsoChangedIds: [],
          },
        },
        ask_hosted: {
          behavior: 'persistent',
          anchor: [2, 1, 0],
          local: null,
          label: 'Check the window sill',
          levelId: level.id,
          retireAt: null,
          createdAt: 2,
          model: {
            askId: 'ask_hosted',
            text: 'Check the window sill',
            targetIds: [],
            state: 'queued',
            ended: false,
            kept: false,
            undone: false,
            landed: 0,
            committed: false,
            changedTargetIds: [],
            alsoChangedIds: [],
          },
        },
      },
      pinOrder: ['ask_standalone', 'ask_hosted'],
      cardFor: null,
    })

    const html = renderCurrentMarkup(createElement(PointAskPins))
    expect(html).toContain(
      '<span class="pa-pin-summary">Kitchen · north wall</span>Move this wall 20cm',
    )
    expect(html).toContain('<span class="pa-pin-summary"></span>Check the window sill')
  } finally {
    usePointAsk.setState(previousPoint, true)
  }
})

test('captureCommentTarget falls back to anchor box in 3D when all corners satisfy depth ok but project offscreen while anchor is in-pane', async () => {
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const previousThree = getEditorThreeContext()
  const previousPose = cameraPoseStore.getState().pose
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  const cropSpy = spyOn(captureCrop, 'captureViewCrop').mockImplementation(async (rect) => {
    capturedRects.push(rect)
    return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
  })
  try {
    useEditor.setState({ viewLayouts: { ...previousLayouts, edit: sceneLayout('3d') } })
    useViewer.setState({ selection: { ...previousSelection, levelId: level.id } })
    cameraPoseStore.setState({
      pose: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
      },
    })
    const camera = new PerspectiveCamera(50, 800 / 600, 0.1, 100)
    camera.position.set(0, 2, 10)
    camera.lookAt(0, 2, 0)
    camera.updateMatrixWorld(true)
    const domElement = {
      getBoundingClientRect: () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
    } as HTMLCanvasElement
    setEditorThreeContext({
      camera,
      raycaster: new Raycaster(),
      domElement,
    })

    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_offscreen_corners_3d',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '3d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
        aspect: 800 / 600,
      },
      region: [0.4, 0.4, 0.6, 0.6],
    }

    // All corners lie between near and far planes (`ok === true`) cleanly to the right of the viewport,
    // while the anchor `(0, 2, 0)` is dead-center inside the pane.
    const refreshed = await captureCommentTarget(
      baseContext,
      [0, 2, 0],
      {
        center: [0, 2, 0],
        normal: [0, 0, 1],
        corners: [
          [20, 1, 0],
          [25, 3, 0],
        ],
      },
      new AbortController().signal,
    )
    expect(refreshed.image?.dataUrl).toBe('data:image/jpeg;base64,AQID')
    expect(capturedRects).toHaveLength(1)
    expect(capturedRects[0]).toEqual({ x0: 320, y0: 240, x1: 480, y1: 360 })

    // When the anchor is ALSO off-screen along with the corners, reject instead of falling back.
    await expect(
      captureCommentTarget(
        baseContext,
        [22, 2, 0],
        {
          center: [22, 2, 0],
          normal: [0, 0, 1],
          corners: [
            [20, 1, 0],
            [25, 3, 0],
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('outside the visible pane')
    expect(capturedRects).toHaveLength(1)

    // When some corners are behind the camera (`ok === false`), others are off-screen to the right
    // (`x > frame.right`), and the anchor projects in front of the near plane (`ok === true`) yet
    // outside the pane (`x ≈ 850 > 800`), reject instead of cropping the anchor edge.
    await expect(
      captureCommentTarget(
        baseContext,
        [7, 2, 0],
        {
          center: [7, 2, 0],
          normal: [0, 0, 1],
          corners: [
            [0, 1, 15],
            [0, 3, 15],
            [20, 1, 0],
            [25, 3, 0],
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('outside the visible pane')
    expect(capturedRects).toHaveLength(1)
  } finally {
    cropSpy.mockRestore()
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorThreeContext(previousThree)
    cameraPoseStore.setState({ pose: previousPose })
  }
})

test('captureCommentTarget does not union visible anchor into partial footprint corners and falls back on single visible corner', async () => {
  const previousFloorplan = getEditorFloorplanContext()
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const camera = {
    projection: 'orthographic' as const,
    position: [0, 10, 0] as [number, number, number],
    target: [0, 0, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
    viewWidth: 10,
  }
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  try {
    useEditor.setState({
      viewLayouts: { ...previousLayouts, edit: sceneLayout('2d') },
    })
    useViewer.setState({
      selection: { ...previousSelection, levelId: level.id },
    })
    setEditorFloorplanContext({
      svgElement: {} as SVGSVGElement,
      sceneElement: null,
      getRect: () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      projectWorld: (point) =>
        point[0] === -2 && point[2] === -2
          ? { x: -40, y: 120, ok: false }
          : { x: 200 + point[0] * 50, y: 200 + point[2] * 50, ok: true },
      getCamera: () => camera,
      screenToWorld: () => null,
      cameraRay: () => null,
      pickAtScreenPoint: () => null,
      getLevelY: () => 0,
      isSpacePanPressed: () => false,
      applyPose: () => {},
      captureCrop: async (rect) => {
        capturedRects.push(rect)
        return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
      },
    })
    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_partial_no_anchor_union',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '2d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera,
      region: [0.25, 0.25, 0.5, 0.5],
    }

    // Anchor `[0, 0, 0]` projects to `(200, 200)` (`ok: true`), outside the visible corners `(250, 250)..(350, 300)`.
    // The partial crop must use ONLY the visible corners without unioning the anchor.
    await captureCommentTarget(
      baseContext,
      [0, 0, 0],
      {
        center: [2, 0, 1.5],
        normal: [0, 1, 0],
        corners: [
          [-2, 0, -2],
          [1, 0, 1],
          [3, 0, 2],
        ],
      },
      new AbortController().signal,
    )
    expect(capturedRects[0]).toEqual({ x0: 250, y0: 250, x1: 350, y1: 300 })

    // Only one visible corner (`(250, 250)`) gives zero corner area; fall back to the anchor-centered stored region.
    await captureCommentTarget(
      baseContext,
      [0, 0, 0],
      {
        center: [0, 0, 0],
        normal: [0, 1, 0],
        corners: [
          [-2, 0, -2],
          [1, 0, 1],
        ],
      },
      new AbortController().signal,
    )
    expect(capturedRects[1]).toEqual({ x0: 100, y0: 125, x1: 300, y1: 275 })
  } finally {
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorFloorplanContext(previousFloorplan)
  }
})

test('PointAskBubble routes Cmd/Ctrl+Enter to save handler without invoking ask handler, and Enter to ask handler', async () => {
  const dom = new Window({ url: 'http://localhost/' })
  const globalsToRestore = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const prevDescriptors = new Map(
    globalsToRestore.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  const prevGetAnimations = dom.HTMLElement.prototype.getAnimations
  const prevAnimate = dom.HTMLElement.prototype.animate
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  dom.HTMLElement.prototype.getAnimations = () => []
  dom.HTMLElement.prototype.animate = (() => ({
    cancel() {},
    finish() {},
  })) as never

  const askCalls: PointAskSubmit[] = []
  const saveCalls: PointAskSubmit[] = []
  const offAsk = registerPointAskHandler(async (submit) => {
    askCalls.push(submit)
    return { ok: true }
  })
  const offSave = registerPointAskSaveHandler(async (submit) => {
    saveCalls.push(submit)
    return { ok: true }
  })
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)
  const previousPoint = usePointAsk.getState()
  const baseCamera = {
    projection: 'perspective' as const,
    position: [0, 2, 10] as [number, number, number],
    target: [0, 2, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
  }
  const bubbleTarget = { ...target, kind: 'wall' } as unknown as BubbleTarget
  try {
    await act(async () => {
      root.render(createElement(PointAskBubble))
    })

    await act(async () => {
      usePointAsk.setState({
        active: true,
        latched: true,
        bubble: {
          targets: [bubbleTarget],
          anchor: [2, 1, 0],
          hit: { point: [2, 1, 0], normal: [0, 0, 1] },
          gesture: 'click',
          capturedAt: '2026-12-07T12:00:00.000Z',
          camera: baseCamera,
          crop: { state: 'none' },
          draft: 'Save this note only',
          error: null,
        },
      })
    })

    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('PointAskBubble textarea did not mount')
    await act(async () => {
      textarea.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }) as never,
      )
      await Promise.resolve()
    })

    expect(saveCalls.map((call) => call.text)).toEqual(['Save this note only'])
    expect(askCalls).toHaveLength(0)

    await act(async () => {
      usePointAsk.setState({
        active: true,
        latched: true,
        bubble: {
          targets: [bubbleTarget],
          anchor: [2, 1, 0],
          hit: { point: [2, 1, 0], normal: [0, 0, 1] },
          gesture: 'click',
          capturedAt: '2026-12-07T12:01:00.000Z',
          camera: baseCamera,
          crop: { state: 'none' },
          draft: 'Ask Architect now',
          error: null,
        },
      })
    })
    const textarea2 = container.querySelector('textarea')
    if (!textarea2) throw new Error('PointAskBubble textarea missing on second bubble')
    await act(async () => {
      textarea2.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never,
      )
      await Promise.resolve()
    })

    expect(askCalls.map((call) => call.text)).toEqual(['Ask Architect now'])
    expect(saveCalls).toHaveLength(1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    offSave()
    offAsk()
    dom.HTMLElement.prototype.getAnimations = prevGetAnimations
    dom.HTMLElement.prototype.animate = prevAnimate
    usePointAsk.setState(previousPoint, true)
    for (const [key, desc] of prevDescriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('late refusal saves draft without reopening Comment mode or clobbering another active tool or open bubble', async () => {
  const previousEditor = useEditor.getState()
  const baseCamera = {
    projection: 'perspective' as const,
    position: [0, 2, 10] as [number, number, number],
    target: [0, 2, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
  }
  let rejectAsk!: (result: { ok: false; code: 'error'; message: string }) => void
  const offHandler = registerPointAskHandler(
    () =>
      new Promise((resolve) => {
        rejectAsk = resolve
      }),
  )
  try {
    usePointAsk.setState({ active: true, latched: true })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:00:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Refused while switching',
      error: null,
    })

    const pending = sendBubble('Refused while switching', { x: 0, y: 0, width: 100, height: 40 })
    // User leaves Comment mode for Measurement before handler refuses.
    usePointAsk.getState().setActive(false)
    useEditor.getState().armToolMode({ mode: 'build', tool: 'measurement' })

    rejectAsk({ ok: false, code: 'error', message: 'Offline' })
    await pending

    expect(usePointAsk.getState().active).toBe(false)
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(useEditor.getState().mode).toBe('build')
    expect(useEditor.getState().tool).toBe('measurement')
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Refused while switching')

    // Part B: User stays in Comment mode and opens another bubble while ask is still failing.
    usePointAsk.setState({ active: true, latched: true, drafts: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:01:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'First refused text',
      error: null,
    })
    const pendingSecond = sendBubble('First refused text', { x: 0, y: 0, width: 100, height: 40 })
    const secondTarget = { ...target, id: 'other_wall_id', name: 'Other Wall' }
    usePointAsk.getState().openBubble({
      targets: [secondTarget],
      anchor: [1, 1, 0],
      hit: { point: [1, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:02:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Composing second',
      error: null,
    })

    rejectAsk({ ok: false, code: 'error', message: 'Server error' })
    await pendingSecond

    expect(usePointAsk.getState().bubble?.targets[0]?.id).toBe('other_wall_id')
    expect(usePointAsk.getState().bubble?.draft).toBe('Composing second')
    expect(usePointAsk.getState().drafts[wall.id]).toBe('First refused text')

    // Part C: Leaving active Comment mode via Select (V) while latched also blocks late reopen.
    useEditor.getState().armToolMode({ mode: 'select' })
    usePointAsk.setState({ active: true, latched: true, drafts: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:03:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Left to Select mid-flight',
      error: null,
    })
    const pendingThird = sendBubble('Left to Select mid-flight', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    usePointAsk.getState().setActive(false)
    rejectAsk({ ok: false, code: 'error', message: 'Timeout' })
    await pendingThird

    expect(usePointAsk.getState().active).toBe(false)
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Left to Select mid-flight')

    // Part D: Exiting and re-entering Comment mode before refusal does not reopen obsolete bubble in new session.
    usePointAsk.setState({ active: true, latched: true, drafts: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:04:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Exited and re-entered',
      error: null,
    })
    const pendingFourth = sendBubble('Exited and re-entered', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    usePointAsk.getState().setActive(false)
    usePointAsk.getState().setActive(true, true)
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingFourth

    expect(usePointAsk.getState().active).toBe(true)
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Exited and re-entered')

    // Part E: Opening and dismissing another bubble before refusal does not reopen obsolete bubble.
    usePointAsk.setState({ active: true, latched: true, drafts: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:05:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Opened and dismissed another',
      error: null,
    })
    const pendingFifth = sendBubble('Opened and dismissed another', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    usePointAsk.getState().openBubble({
      targets: [secondTarget],
      anchor: [1, 1, 0],
      hit: { point: [1, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:06:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    closeBubble('dismiss')
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingFifth

    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Opened and dismissed another')

    // Part F: Same-target newer draft dismissed before refusal preserves the newer draft B.
    usePointAsk.setState({ active: true, latched: true, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:07:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Original ask A',
      error: null,
    })
    const pendingSixth = sendBubble('Original ask A', { x: 0, y: 0, width: 100, height: 40 })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:08:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    usePointAsk.getState().patchBubble({ draft: 'Newer draft B' })
    closeBubble('dismiss')
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingSixth
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Newer draft B')

    // Part G: Same-target draft typed, cleared to empty, and dismissed is not overwritten by A.
    usePointAsk.setState({ active: true, latched: true, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:09:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Ask A before clear',
      error: null,
    })
    const pendingSeventh = sendBubble('Ask A before clear', { x: 0, y: 0, width: 100, height: 40 })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:10:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    usePointAsk.getState().patchBubble({ draft: 'Temporary B' })
    usePointAsk.getState().patchBubble({ draft: '' })
    closeBubble('dismiss')
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingSeventh
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBeUndefined()

    // Part H: Open bubble on same target with live typed text keeps live text and is not clobbered.
    usePointAsk.setState({ active: true, latched: true, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:11:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Ask A while B open',
      error: null,
    })
    const pendingEighth = sendBubble('Ask A while B open', { x: 0, y: 0, width: 100, height: 40 })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:12:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    usePointAsk.getState().patchBubble({ draft: 'Live text B' })
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingEighth
    expect(usePointAsk.getState().bubble?.draft).toBe('Live text B')
    expect(usePointAsk.getState().drafts[wall.id]).toBeUndefined()

    // Part I: Hold-C send that already deactivated Comment mode does not reopen or resurrect a draft after session teardown & restart.
    usePointAsk.setState({ active: false, latched: false, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:13:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Pending across restart',
      error: null,
    })
    const pendingNinth = sendBubble('Pending across restart', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    stopSession?.()
    stopSession = startPointAskSession()
    rejectAsk({ ok: false, code: 'error', message: 'Stale' })
    await pendingNinth
    expect(usePointAsk.getState().bubble).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBeUndefined()

    // Part J: Reopening an empty composer on the same target restores refused text and error into that open composer instead of dropping it behind drafts.
    usePointAsk.setState({ active: true, latched: true, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:14:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Refused into empty same-target composer',
      error: null,
    })
    const pendingTenth = sendBubble('Refused into empty same-target composer', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:15:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    rejectAsk({ ok: false, code: 'error', message: 'Offline' })
    await pendingTenth
    expect(usePointAsk.getState().bubble?.draft).toBe('Refused into empty same-target composer')
    expect(usePointAsk.getState().bubble?.error).toBe('Offline')
    closeBubble('dismiss')
    expect(usePointAsk.getState().drafts[wall.id]).toBe('Refused into empty same-target composer')

    // Part K: Reopening on the same target, typing then manually clearing back to '' while open keeps the bubble cleared on late refusal.
    usePointAsk.setState({ active: true, latched: true, drafts: {}, draftVersions: {} })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:16:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: 'Ask A after manual clear',
      error: null,
    })
    const pendingEleventh = sendBubble('Ask A after manual clear', {
      x: 0,
      y: 0,
      width: 100,
      height: 40,
    })
    usePointAsk.getState().openBubble({
      targets: [target],
      anchor: [2, 1, 0],
      hit: { point: [2, 1, 0], normal: [0, 0, 1] },
      gesture: 'click',
      capturedAt: '2026-12-07T12:17:00.000Z',
      camera: baseCamera,
      crop: { state: 'none' },
      draft: '',
      error: null,
    })
    usePointAsk.getState().patchBubble({ draft: 'Temp' })
    usePointAsk.getState().patchBubble({ draft: '' })
    rejectAsk({ ok: false, code: 'error', message: 'Offline' })
    await pendingEleventh
    expect(usePointAsk.getState().bubble?.draft).toBe('')
    expect(usePointAsk.getState().bubble?.error).toBeNull()
    expect(usePointAsk.getState().drafts[wall.id]).toBeUndefined()
  } finally {
    offHandler()
    useEditor.setState(previousEditor, true)
  }
})

test('PointAskPins exposes distinct aria-describedby descriptions for persistent pins sharing a label', () => {
  const previousPoint = usePointAsk.getState()
  try {
    usePointAsk.setState({
      pins: {
        ask_dup_1: {
          behavior: 'persistent',
          anchor: [1, 1, 0],
          local: null,
          label: 'North wall',
          levelId: level.id,
          retireAt: null,
          createdAt: 1,
          model: {
            askId: 'ask_dup_1',
            text: 'Move 20cm east',
            targetIds: [],
            state: 'queued',
            ended: false,
            kept: false,
            undone: false,
            landed: 0,
            committed: false,
            changedTargetIds: [],
            alsoChangedIds: [],
          },
        },
        ask_dup_2: {
          behavior: 'persistent',
          anchor: [2, 1, 0],
          local: null,
          label: 'North wall',
          levelId: level.id,
          retireAt: null,
          createdAt: 2,
          model: {
            askId: 'ask_dup_2',
            text: 'Widen window opening',
            targetIds: [],
            state: 'queued',
            ended: false,
            kept: false,
            undone: false,
            landed: 0,
            committed: false,
            changedTargetIds: [],
            alsoChangedIds: [],
          },
        },
      },
      pinOrder: ['ask_dup_1', 'ask_dup_2'],
      cardFor: null,
    })

    const html = renderCurrentMarkup(createElement(PointAskPins))
    const ids = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((match) => match[1])
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(html).toContain(`<span class="pa-sr" id="${ids[0]}">Move 20cm east</span>`)
    expect(html).toContain(`<span class="pa-sr" id="${ids[1]}">Widen window opening</span>`)
  } finally {
    usePointAsk.setState(previousPoint, true)
  }
})

test('captureCommentTarget clips 2D diagonal polygons accurately and clips 3D frustum-straddling polygons', async () => {
  const previousFloorplan = getEditorFloorplanContext()
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const previousThree = getEditorThreeContext()
  const previousPose = cameraPoseStore.getState().pose
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  const orthoCam = {
    projection: 'orthographic' as const,
    position: [0, 10, 0] as [number, number, number],
    target: [0, 0, 0] as [number, number, number],
    fov: 50,
    aspect: 800 / 600,
    viewWidth: 10,
  }
  try {
    // 2D direct pixel mapping (`point[0] -> x, point[2] -> y`)
    useEditor.setState({ viewLayouts: { ...previousLayouts, edit: sceneLayout('2d') } })
    useViewer.setState({ selection: { ...previousSelection, levelId: level.id } })
    setEditorFloorplanContext({
      svgElement: {} as SVGSVGElement,
      sceneElement: null,
      getRect: () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      projectWorld: (point) => ({ x: point[0], y: point[2], ok: true }),
      getCamera: () => orthoCam,
      screenToWorld: () => null,
      cameraRay: () => null,
      pickAtScreenPoint: () => null,
      getLevelY: () => 0,
      isSpacePanPressed: () => false,
      applyPose: () => {},
      captureCrop: async (rect) => {
        capturedRects.push(rect)
        return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
      },
    })
    const context2D: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_2d_diamond',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '2d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera: orthoCam,
      region: [0.25, 0.25, 0.5, 0.5],
    }

    // Diagonal-miss diamond centered at (-10, -10) radius 15: vertices lie outside pane, bbox would intersect [0..800, 0..600], polygon misses!
    await expect(
      captureCommentTarget(
        context2D,
        [-10, 0, -10],
        {
          center: [-10, 0, -10],
          normal: [0, 1, 0],
          corners: [
            [5, 0, -10],
            [-10, 0, 5],
            [-25, 0, -10],
            [-10, 0, -25],
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('outside the visible pane')
    expect(capturedRects).toHaveLength(0)

    // Overlapping diamond centered at (-5, -5) radius 15 clips cleanly to { x0: 0, y0: 0, x1: 5, y1: 5 }.
    await captureCommentTarget(
      context2D,
      [-5, 0, -5],
      {
        center: [-5, 0, -5],
        normal: [0, 1, 0],
        corners: [
          [10, 0, -5],
          [-5, 0, 10],
          [-20, 0, -5],
          [-5, 0, -20],
        ],
      },
      new AbortController().signal,
    )
    expect(capturedRects[0]).toEqual({ x0: 0, y0: 0, x1: 5, y1: 5 })

    // 3D quad straddling the frustum where all 4 corners lie offscreen / behind near plane.
    useEditor.setState({ viewLayouts: { ...previousLayouts, edit: sceneLayout('3d') } })
    cameraPoseStore.setState({
      pose: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
      },
    })
    const cam3d = new PerspectiveCamera(50, 800 / 600, 0.1, 100)
    cam3d.position.set(0, 2, 10)
    cam3d.lookAt(0, 2, 0)
    cam3d.updateMatrixWorld(true)
    setEditorThreeContext({
      camera: cam3d,
      raycaster: new Raycaster(),
      domElement: {
        getBoundingClientRect: () =>
          ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      } as HTMLCanvasElement,
    })
    const cropSpy = spyOn(captureCrop, 'captureViewCrop').mockImplementation(async (rect) => {
      capturedRects.push(rect)
      return { dataUrl: 'data:image/jpeg;base64,AQID', width: 200, height: 150 }
    })
    try {
      await captureCommentTarget(
        { ...context2D, viewport: '3d', askId: 'ask_3d_straddle' },
        [20, 2, 0],
        {
          center: [0, 2, 5],
          normal: [0, 1, 0],
          corners: [
            [-15, 1, -2],
            [15, 1, -2],
            [15, 1, 12],
            [-15, 1, 12],
          ],
        },
        new AbortController().signal,
      )
      expect(capturedRects).toHaveLength(2)
      const straddleRect = capturedRects[1]!
      expect(straddleRect.x1).toBeGreaterThan(straddleRect.x0)
      expect(straddleRect.y1).toBeGreaterThan(straddleRect.y0)
      expect(straddleRect.x0).toBeCloseTo(0, 4)
      expect(straddleRect.x1).toBeCloseTo(800, 4)
    } finally {
      cropSpy.mockRestore()
    }
  } finally {
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorFloorplanContext(previousFloorplan)
    setEditorThreeContext(previousThree)
    cameraPoseStore.setState({ pose: previousPose })
  }
})

test('captureCommentTarget refreshes rect and camera when a busy retry follows a same-level pan, and rejects if panned offscreen', async () => {
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const previousThree = getEditorThreeContext()
  const previousPose = cameraPoseStore.getState().pose
  const previousProjectId = useViewer.getState().projectId
  const prevCreateBitmap = globalThis.createImageBitmap
  const doc = globalThis.document as unknown as Record<string, unknown>
  const prevCreateElement = doc.createElement

  const cam3d = new PerspectiveCamera(50, 800 / 600, 0.1, 100)
  cam3d.position.set(0, 2, 10)
  cam3d.lookAt(0, 2, 0)
  cam3d.updateMatrixWorld(true)

  const panCameraToX = (x: number) => {
    cam3d.position.set(x, 2, 10)
    cam3d.lookAt(x, 2, 0)
    cam3d.updateMatrixWorld(true)
    cameraPoseStore.setState({
      pose: {
        projection: 'perspective',
        position: [x, 2, 10],
        target: [x, 2, 0],
        fov: 50,
      },
    })
  }

  const attempts: Array<{ x0: number }> = []
  let failFirst = true
  let panOffscreen = false
  const onGenerate = (event: {
    requestId?: string
    cropRegion?: { x: number; y: number; width: number; height: number }
  }) => {
    if (!event.requestId) return
    const requestId = event.requestId
    if (event.cropRegion) attempts.push({ x0: Math.round(event.cropRegion.x * 800) })
    if (failFirst) {
      failFirst = false
      panCameraToX(panOffscreen ? 30 : 2)
      emitter.emit('snapshot:capture-failed', {
        requestId,
        error: 'Another snapshot is being captured',
      } as never)
      return
    }
    emitter.emit('snapshot:captured', {
      requestId,
      blob: new Blob(['fake'], { type: 'image/png' }),
    } as never)
  }

  globalThis.createImageBitmap = (async () => ({
    width: 200,
    height: 150,
    close() {},
  })) as never
  doc.createElement = ((tag: string) => {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => 'data:image/jpeg;base64,RETRY',
      }
    }
    return {}
  }) as never

  emitter.on('camera-controls:generate-thumbnail', onGenerate as never)
  try {
    useEditor.setState({ viewLayouts: { ...previousLayouts, edit: sceneLayout('3d') } })
    useViewer.setState({
      projectId: 'proj_retry',
      selection: { ...previousSelection, levelId: level.id },
    })
    panCameraToX(0)
    setEditorThreeContext({
      camera: cam3d,
      raycaster: new Raycaster(),
      domElement: {
        getBoundingClientRect: () =>
          ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      } as HTMLCanvasElement,
    })

    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_busy_retry_pan',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '3d',
      gesture: 'click',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
        aspect: 800 / 600,
      },
      region: [0.4, 0.4, 0.6, 0.6],
    }

    const refreshed = await captureCommentTarget(
      baseContext,
      [0, 2, 0],
      undefined,
      new AbortController().signal,
    )
    expect(attempts).toHaveLength(2)
    expect(attempts[0]?.x0).toBe(320)
    expect(attempts[1]?.x0).toBeLessThan(320)
    expect(refreshed.camera.position[0]).toBe(2)
    expect(refreshed.region?.[0]).toBeLessThan(0.4)

    // When the pan moves the anchor completely offscreen during the busy wait, retry aborts cleanly.
    failFirst = true
    panOffscreen = true
    panCameraToX(0)
    await expect(
      captureCommentTarget(baseContext, [0, 2, 0], undefined, new AbortController().signal),
    ).rejects.toThrow('outside the visible pane')
    expect(attempts).toHaveLength(3)
  } finally {
    emitter.off('camera-controls:generate-thumbnail', onGenerate as never)
    globalThis.createImageBitmap = prevCreateBitmap
    doc.createElement = prevCreateElement
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ projectId: previousProjectId, selection: previousSelection })
    setEditorThreeContext(previousThree)
    cameraPoseStore.setState({ pose: previousPose })
  }
}, 6000)

test('captureCommentTarget respects WebGPU [0, 1] near-plane depth range when clipping 3D footprints and anchors', async () => {
  const previousLayouts = useEditor.getState().viewLayouts
  const previousSelection = useViewer.getState().selection
  const previousThree = getEditorThreeContext()
  const previousPose = cameraPoseStore.getState().pose
  const capturedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  const cropSpy = spyOn(captureCrop, 'captureViewCrop').mockImplementation(async (rect) => {
    capturedRects.push(rect)
    return { dataUrl: 'data:image/jpeg;base64,WEBGPU', width: 200, height: 150 }
  })
  try {
    useEditor.setState({ viewLayouts: { ...previousLayouts, edit: sceneLayout('3d') } })
    useViewer.setState({ selection: { ...previousSelection, levelId: level.id } })
    cameraPoseStore.setState({
      pose: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
      },
    })
    const cam3d = new PerspectiveCamera(50, 800 / 600, 1, 100)
    cam3d.coordinateSystem = WebGPUCoordinateSystem
    cam3d.position.set(0, 2, 10)
    cam3d.lookAt(0, 2, 0)
    cam3d.updateProjectionMatrix()
    cam3d.updateMatrixWorld(true)
    setEditorThreeContext({
      camera: cam3d,
      raycaster: new Raycaster(),
      domElement: {
        getBoundingClientRect: () =>
          ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect,
      } as HTMLCanvasElement,
    })

    const baseContext: PointContext = {
      kind: 'scene-point',
      version: 1,
      askId: 'ask_webgpu_depth',
      capturedAt: '2026-12-03T12:00:00.000Z',
      source: 'editor',
      viewport: '3d',
      gesture: 'region',
      level: { id: level.id, name: 'Level 0' },
      targets: [],
      camera: {
        projection: 'perspective',
        position: [0, 2, 10],
        target: [0, 2, 0],
        fov: 50,
        aspect: 800 / 600,
      },
      region: [0.4, 0.4, 0.6, 0.6],
    }

    // At 0.75m in front of camera (z = 9.25 < near 1.0 -> z_ndc ≈ -0.3367), WebGPU z >= 0 rejects!
    await expect(
      captureCommentTarget(
        baseContext,
        [0, 2, 9.25],
        {
          center: [0, 2, 9.25],
          normal: [0, 1, 0],
          corners: [
            [-0.2, 1.8, 9.25],
            [0.2, 1.8, 9.25],
            [0.2, 2.2, 9.25],
            [-0.2, 2.2, 9.25],
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('outside the visible pane')
    expect(capturedRects).toHaveLength(0)

    // Footprint straddling near plane z=9.0 (from z=9.25 to z=8.0) clips cleanly at near plane and captures!
    await captureCommentTarget(
      baseContext,
      [0, 2, 9.25],
      {
        center: [0, 2, 8.5],
        normal: [0, 1, 0],
        corners: [
          [-0.2, 1.8, 9.25],
          [0.2, 1.8, 9.25],
          [0.2, 2.2, 8.0],
          [-0.2, 2.2, 8.0],
        ],
      },
      new AbortController().signal,
    )
    expect(capturedRects).toHaveLength(1)
  } finally {
    cropSpy.mockRestore()
    useEditor.setState({ viewLayouts: previousLayouts })
    useViewer.setState({ selection: previousSelection })
    setEditorThreeContext(previousThree)
    cameraPoseStore.setState({ pose: previousPose })
  }
})
