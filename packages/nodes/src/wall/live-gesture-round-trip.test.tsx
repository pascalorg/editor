import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from 'bun:test'
import {
  type AnyNodeId,
  clearSceneHistory,
  emitter,
  type GridEvent,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { DrawingFamilyMoveTool, sceneLayout } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { createElement, type ReactNode } from 'react'
import useEditor from '../../../editor/src/store/use-editor'
import useInteractionScope from '../../../editor/src/store/use-interaction-scope'
import {
  expectCancelRestores,
  expectCommitIsOneUndoStep,
  expectPreviewMatchesCommit,
  expectRemoteEditSurvives,
  type LiveGesture,
  seedRoundTripScene,
} from '../../../editor/src/test-utils/live-gesture-round-trip'
import { planHandleDrag } from '../__tests__/plan-handle-drag'
import { wallDefinition } from './definition'

// The wall's own live gestures (the endpoint drag, and the body carried
// in either view) under the editor's round-trip harness: Escape leaves every
// node — the derived plates, ceilings and zones included — exactly as before,
// and a release is one undo step.

const LEVEL = 'level_wall_round_trip'
const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
const savedRaf = globalThis.requestAnimationFrame
const savedCancelRaf = globalThis.cancelAnimationFrame
let frameId = 0
const frames = new Map<number, FrameRequestCallback>()
function advanceFrame() {
  const callbacks = [...frames.values()]
  frames.clear()
  for (const callback of callbacks) callback(0)
}
let stop = () => {}
let html: { mockRestore: () => void } | null = null

const nodes = () => useScene.getState().nodes
const eastWall = () =>
  Object.values(nodes()).find(
    (n): n is WallNode => n.type === 'wall' && n.start[0] === 6 && n.end[0] === 6,
  )!
const endAt = (wall: WallNode, point: readonly [number, number]) =>
  wall.end[0] === point[0] && wall.end[1] === point[1] ? 'end' : 'start'
const hasOverrides = () => useLiveNodeOverrides.getState().overrides.size > 0

function grid(x: number, z: number) {
  emitter.emit('grid:move', {
    position: [x, 0, z],
    localPosition: [x, 0, z],
    nativeEvent: { altKey: false },
  } as unknown as GridEvent)
}
const pointerUp = () => window.dispatchEvent(Object.assign(new Event('pointerup'), { button: 0 }))

beforeAll(() => {
  // The tools arm click-swallow cleanup timers on `window`; virtual time drains them at the end.
  jest.useFakeTimers()
  globalThis.window = new EventTarget() as Window & typeof globalThis
  globalThis.document = { querySelector: () => null, activeElement: null } as never
  // Measurement pills and hints are DOM labels; there is no DOM here.
  html = spyOn(Html as unknown as { render: () => ReactNode }, 'render').mockImplementation(
    () => null,
  )
})
afterAll(() => {
  jest.runOnlyPendingTimers()
  jest.useRealTimers()
  globalThis.requestAnimationFrame = savedRaf
  globalThis.cancelAnimationFrame = savedCancelRaf
  html?.mockRestore()
  if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow)
  else Reflect.deleteProperty(globalThis, 'window')
  if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})

let restoreRegistry: () => void
beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  registerNode(wallDefinition as never)
  frames.clear()
  globalThis.requestAnimationFrame = (callback) => frames.set(++frameId, callback) && frameId
  globalThis.cancelAnimationFrame = (id) => frames.delete(id)
  useInteractionScope.getState().end()
  useScene.temporal.getState().resume()
  ;({ stop } = seedRoundTripScene('building_wall_round_trip', LEVEL))
  useViewer.getState().setSelection({
    buildingId: 'building_wall_round_trip',
    levelId: LEVEL,
    selectedIds: [],
  })
  useEditor.setState({ phase: 'building', mode: 'select', gridSnapStep: 0.5 })
  clearSceneHistory()
})

afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useEditor.getState().setMovingNode(null)
  useEditor.setState({ placementDragMode: false })
  stop()
  restoreRegistry()
})

/** A mounted 3D wall tool: Escape (`tool:cancel`) or a release ends it, then it unmounts. */
function mountedTool(element: () => ReturnType<typeof createElement>, drive: () => void) {
  let renderer: Awaited<ReturnType<typeof create>> | null = null
  const unmount = async () => {
    await renderer?.unmount()
    renderer = null
  }
  return {
    start: async () => {
      renderer = await create(element())
      await act(async () => {
        drive()
        advanceFrame()
      })
    },
    previewed: hasOverrides,
    cancel: async () => {
      await act(async () => {
        emitter.emit('tool:cancel')
        // Still holding the button when Escape lands: the release comes
        // before the tool unmounts, and must not commit what was cancelled.
        pointerUp()
      })
      await unmount()
    },
    commit: async () => {
      await act(async () => pointerUp())
      await unmount()
    },
  } satisfies LiveGesture
}

/** The wall picked up with Move in one view, and carried by the pointer. */
const bodyMove = (view: '2d' | '3d') => () => {
  const wall = eastWall()
  useEditor.getState().setViewLayout(sceneLayout(view))
  useEditor.setState({ placementDragMode: true })
  useEditor.getState().setMovingNode(wall)
  return mountedTool(
    () => createElement(DrawingFamilyMoveTool, { headless: view === '2d' }),
    () => {
      grid(6, 2)
      grid(7.2, 2)
    },
  )
}

const gestures: Record<string, () => LiveGesture> = {
  'wall body move (3D)': bodyMove('3d'),
  'endpoint drag': () => {
    let drag: ReturnType<typeof planHandleDrag>
    return {
      start: () => {
        const wall = eastWall()
        drag = planHandleDrag(wall.id, endAt(wall, [6, 4]), [6, 4])
        drag.move([7, 4.5])
        drag.move([7.5, 5])
      },
      previewed: hasOverrides,
      cancel: () => drag.escape(),
      commit: () => drag.release(),
    }
  },
  'wall body move (floor plan)': bodyMove('2d'),
}

describe('wall live gestures: Escape restores exactly, release is one undo step', () => {
  for (const [name, gesture] of Object.entries(gestures)) {
    test(`${name}: cancel`, () => expectCancelRestores(gesture()))
    test(`${name}: commit`, () => expectCommitIsOneUndoStep(gesture()))
    test(`${name}: a collaborator's edit mid-drag survives`, () =>
      expectRemoteEditSurvives(gesture, () => eastWall().id as AnyNodeId))
  }
  // The endpoint drags draw no floors live; the body moves do.
  for (const name of ['wall body move (3D)', 'wall body move (floor plan)'])
    test(`${name}: the preview is the commit, and only what it reshapes`, () =>
      expectPreviewMatchesCommit(gestures[name]!()))
  for (const view of ['3d', '2d'] as const)
    test(`a wall in hand moved by someone else stays where they put it (${view})`, async () => {
      const wall = eastWall()
      const gesture = bodyMove(view)()
      await gesture.start()
      expect(gesture.previewed()).toBe(true)
      const theirs = { start: [6, 1], end: [6, 3] }
      await act(async () => {
        useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
          tx.updateNodes(
            Object.values(nodes())
              .filter((node) => node.type === 'wall')
              .map(({ id }) => ({ id, data: { links: [], ...(id === wall.id && theirs) } })),
          ),
        )
      })
      await gesture.commit()
      expect(nodes()[wall.id]).toMatchObject(theirs)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    })
})
