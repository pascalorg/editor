import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  emitter,
  GeometryArtifactManifest,
  initializeWallLayout,
  nodeRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  startPlanHandleDrag,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { duplicateNodeAndPickUp } from '../../../editor/src/components/editor/duplicate-node'
import { doorParametrics } from '../door/parametrics'
import { windowParametrics } from '../window/parametrics'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { inspectorRows, row } from './inspector-rows'
import { pressDown } from './press-click'

// A wall too short for a door or window says so under the pointer, and a click there does nothing.

type At = [number, number]
const NONE = { shiftKey: false, altKey: true, ctrlKey: false, metaKey: false }
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const steps = () => useScene.temporal.getState().pastStates.length
let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

/** As the library places it: built from a script, its size the size of what was built. */
const fromLibrary = {
  width: 1.2,
  height: 2.1,
  source: {
    kind: 'script' as const,
    script: 'b'.repeat(64),
    artifact: 'a'.repeat(64),
    manifest: GeometryArtifactManifest.parse({
      bounds: { min: [-0.6, 0, -0.1], max: [0.6, 2.1, 0.1] },
      triangles: 12,
    }),
  },
}
const openings = {
  'library door': DoorNode.parse({ id: 'door_a', ...fromLibrary, position: [2, 1.05, 0] }),
  door: DoorNode.parse({ id: 'door_a', width: 0.9, height: 2.1, position: [2, 1.05, 0] }),
  window: WindowNode.parse({ id: 'window_a', width: 1.2, height: 1.2, position: [2, 1.4, 0] }),
}
/** A long wall with the opening on it, and a wall piece shorter than any opening. */
async function walls(kind: keyof typeof openings, curveOffset?: number) {
  storey([], '3d')
  const long = WallNode.parse({ id: 'wall_long', parentId: level.id, start: [0, 0], end: [6, 0] })
  const short = WallNode.parse({
    id: 'wall_short',
    parentId: level.id,
    start: [0, 4],
    end: [0.6, 4],
    ...(curveOffset && { curveOffset }),
  })
  initializeWallLayout([long, short])
  useScene.getState().applyNodeChanges({
    create: [
      ...[long, short].map((node) => ({ node, parentId: level.id as AnyNodeId })),
      {
        node: { ...openings[kind], wallId: long.id, parentId: long.id } as AnyNode,
        parentId: long.id as AnyNodeId,
      },
    ],
  })
  useScene.temporal.getState().clear()
  view = await openView('3d')
}
const TAKE = {
  placed: ({ id, type, position, ...rest }: AnyNode & { position: unknown }) =>
    useEditor.setState({ mode: 'build', tool: type as never, toolDefaults: { [type]: rest } }),
  moved: ({ id }: AnyNode) => useEditor.getState().setMovingNode(nodes()[id] as never),
  duplicated: ({ id }: AnyNode) => duplicateNodeAndPickUp(nodes()[id]!),
}
const inHand = () =>
  useEditor.getState().tool ?? (useInteractionScope.getState().scope.kind !== 'idle' || null)

/** The pointer over a wall: what the canvas tells the tool of its face, or the plan of its line. */
const over = (mode: '2d' | '3d', wall: string, [x, z]: At, altKey: boolean) => ({
  async send(type: 'move' | 'click') {
    if (type === 'click') pressDown()
    const nativeEvent = Object.assign(new Event(type), { altKey })
    if (mode === '2d') Object.defineProperty(nativeEvent, 'target', { value: new Plan() })
    await act(async () =>
      mode === '2d'
        ? emitter.emit(`grid:${type}`, {
            position: [x, 0, z],
            normal: [0, 1, 0],
            nativeEvent,
          } as never)
        : emitter.emit(`node:${type}`, {
            node: nodes()[wall],
            position: [x, 1, z],
            normal: [0, 0, 1],
            nativeEvent,
            stopPropagation() {},
          } as never),
    )
  },
})
class Plan {
  closest() {
    return this
  }
}
const elementBefore = Object.getOwnPropertyDescriptor(globalThis, 'Element')
beforeEach(() => Object.defineProperty(globalThis, 'Element', { configurable: true, value: Plan }))
afterEach(() => {
  if (elementBefore) Object.defineProperty(globalThis, 'Element', elementBefore)
  else Reflect.deleteProperty(globalThis, 'Element')
})

for (const mode of ['2d', '3d'] as const)
  for (const kind of Object.keys(openings) as (keyof typeof openings)[])
    for (const [how, take] of Object.entries(TAKE))
      for (const alt of [false, true]) {
        const named = `${mode}: a ${kind} ${how}${alt ? ' freely' : ''}`
        const refused = async (wall: string, at: At) => {
          await walls(kind)
          await act(async () => void take(openings[kind]))
          const before = nodes()
          // What is moved is held by where the pointer first is.
          await over(mode, 'wall_long', [2, 0], alt).send('move')
          const there = over(mode, wall, at, alt)
          await there.send('move')
          const { valid, reason } = usePlacementPreview.getState()
          expect([valid, reason]).toEqual([false, 'There isn’t room for this here.'])
          await there.send('click')
          expect(nodes()).toEqual(before)
          expect(steps()).toBe(0)
          expect(inHand()).toBeTruthy()
          // The same thing still goes where there is room.
          const long = over(mode, 'wall_long', [4.5, 0], alt)
          await long.send('move')
          await long.send('click')
          expect(steps()).toBe(1)
        }
        test(`${named} does not go on a piece too short for it`, () =>
          refused('wall_short', [0.3, 4]))
        if (alt)
          test(`${named} does not run past the end of its wall`, () =>
            refused('wall_long', [0.2, 0]))

        // No tool puts an opening on a curved wall; in the plan one that is moved stays on its own.
        test(`${named} is not left on a curved piece`, async () => {
          await walls(kind, 0.1)
          await act(async () => void take(openings[kind]))
          await over(mode, 'wall_long', [2, 0], alt).send('move')
          const there = over(mode, 'wall_short', [0.3, 4.1], alt)
          await there.send('move')
          await there.send('click')
          expect(nodes().wall_short).toMatchObject({ children: [] })
        })
      }

for (const kind of ['door', 'window'] as const)
  for (const curve of [0, 0.4])
    test(`a ${kind} on a ${curve ? 'curved' : 'straight'} wall takes no typed size that runs past its end`, async () => {
      await walls(kind)
      const id = `${kind}_a` as AnyNodeId
      await act(async () => useScene.getState().updateNode('wall_long', { curveOffset: curve }))
      useViewer.getState().setSelection({ selectedIds: [id] })
      const rows = () => inspectorRows(kind === 'door' ? doorParametrics : windowParametrics)
      const at = (key: string) => row(rows(), key)
      const stored = () => nodes()[id] as DoorNode
      const before = [nodes(), steps()]
      // It stands at 2 m: what is typed is held to what fits around it, and the row says why.
      const { max, hint } = at('width').field
      expect(hint).toBeUndefined()
      expect(max).toBeCloseTo(kind === 'door' ? 3 : 4)
      at('width').set(5)
      expect([nodes(), steps()]).toEqual(before)
      await act(async () => at('position/0').set(1))
      at('width').set(at('width').field.max)
      expect(stored().width).toBeCloseTo(2)
      expect(at('width').field.hint).toMatchObject({
        message: expect.stringContaining('limited to the wall'),
      })
      if (kind === 'window') return
      // A sidelight widens the opening on its own side.
      expect(at('sidelightLeft').field.max).toBeCloseTo(0)
      expect(at('sidelightRight').field.max).toBe(0.6)
      const full = nodes()
      at('sidelightLeft').set(0.3)
      expect(nodes()).toEqual(full)
      at('sidelightRight').set(0.6)
      expect(stored().sidelightRight).toBe(0.6)
    })

for (const kind of ['door', 'window'] as const)
  for (const facing of [0, Math.PI])
    for (const side of [-1, 1])
      test(`the ${side < 0 ? 'left' : 'right'} width arrow of a ${kind} turned ${facing.toFixed()} stops at the end of its wall`, async () => {
        await walls(kind)
        const id = `${kind}_a` as AnyNodeId
        const extra = kind === 'door' ? { sidelightRight: 0.4 } : {}
        await act(async () =>
          useScene.getState().updateNode(id, { rotation: [0, facing, 0], ...extra }),
        )
        const had = steps()
        const node = nodes()[id] as DoorNode
        const { handles } = nodeRegistry.forNode(node)!
        const drag = startPlanHandleDrag({
          descriptor: (typeof handles === 'function' ? handles(node) : handles!).find(
            (handle) =>
              handle.kind === 'extent' &&
              handle.axis === 'x' &&
              handle.anchor === (side < 0 ? 'max' : 'min'),
          )!,
          nodeId: id,
          levelId: level.id,
          planPoint: [2, 0],
          modifiers: NONE,
        })!
        const end = side * Math.cos(facing) > 0 ? 6 : 0
        await act(async () => {
          drag.preview({ planPoint: [end ? 50 : -50, 0], modifiers: NONE })
          drag.commit()
        })
        const { position, width, sidelightRight = 0 } = nodes()[id] as DoorNode
        // The sidelight is on the door's own right.
        const beside = side > 0 ? sidelightRight : 0
        const edge = position[0] + (end ? 1 : -1) * (width / 2 + beside)
        expect(edge).toBeCloseTo(end)
        expect(steps()).toBe(had + 1)
      })
