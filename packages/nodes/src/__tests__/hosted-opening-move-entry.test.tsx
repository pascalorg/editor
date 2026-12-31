import { expect, jest, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  CabinetModuleNode,
  CabinetNode,
  ElementNode,
  emitter,
  FenceNode,
  FloorOpeningNode,
  type FloorplanPalette,
  ItemNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  ShelfNode,
  SlabNode,
  StairNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  FloorplanRegistryLayer,
  getMovingNode,
  SelectionManager,
  sfxEmitter,
  useEditor,
  useFloorplanMode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { type ReactNode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { type Mesh, Ray, Raycaster, Vector3 } from 'three'
import { FloorplanHandleLayer } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import {
  building,
  FloorplanRegisteredToolLayer,
  installEditorScene,
  level,
  menuAction,
  planPointer,
  RegistryActionContributions,
  Scene,
  seed,
  select,
  selectedActionMenu,
  site,
  snapshot,
} from './editor-scene'
import { advance, boxAsset, mountCompiled as mount, settle } from './harness'
import { pressDown } from './press-click'

installEditorScene()

// Bun's fake timers also take over requestAnimationFrame. The happy-dom toggles below must keep
// the harness's frame queue, which `settle()` drains, instead of firing frames on `advance()`.
function resumeFakeTimers() {
  jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
}

function fixture(kind: string) {
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [8, 0], height: 3 })
  const fence = FenceNode.parse({ parentId: level.id, start: [0, 0], end: [8, 0] })
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({ parentId: roof.id, width: 8, depth: 8 })
  const host = kind === 'skylight' ? segment : kind.startsWith('fence-') ? fence : wall
  const def = nodeRegistry.get(kind)!
  const node = def.schema.parse({
    ...def.defaults(),
    parentId: host.id,
    wallId: host.id,
    ...(host === segment ? { roofSegmentId: segment.id } : {}),
    position: [1, 1.05, 0],
    center: 1,
  }) as AnyNode
  seed([...(host === segment ? [roof] : []), host, node])
  Object.assign(window, { location: { search: '' } })
  useEditor.setState({ phase: 'building' })
  return { node, host }
}

for (const kind of ['door', 'window', 'fence-gate', 'fence-opening', 'skylight']) {
  for (const view of ['2d', '3d'])
    test(`${kind} ${view}: the selected opening's action bar can pick it up`, async () => {
      const { node } = fixture(kind)
      select(node, view)
      const renderer = await mount(<Scene menu />)
      await settle(renderer)
      const move = menuAction('onMove')
      expect(move).toBeDefined()
      expect(menuAction('onDuplicate')).toBeDefined()
      jest.useRealTimers()
      const dom = new Window()
      resumeFakeTimers()
      const previous = { window, document, Node: globalThis.Node }
      Object.assign(globalThis, { window: dom, document: dom.document, Node: dom.Node })
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      try {
        await act(async () => root.render(selectedActionMenu()!))
        for (const action of ['Move', 'Duplicate', 'Delete', 'Select parent'])
          expect(container.querySelector(`[aria-label^="${action}"]`)).not.toBeNull()
        await act(async () =>
          (container.querySelector('[aria-label="Select parent"]') as HTMLButtonElement).click(),
        )
        expect(useViewer.getState().selection.selectedIds).toEqual([node.parentId!])
        await act(async () => select(node, view))
      } finally {
        await act(async () => root.unmount())
        Object.assign(globalThis, previous)
        jest.useRealTimers()
        await dom.happyDOM.close()
        resumeFakeTimers()
      }
      await act(async () => move!({ stopPropagation() {} }))
      expect(getMovingNode()?.id).toBe(node.id)
      await renderer.unmount()
    })

  test(`${kind} 2d: a first click selects and a second click picks up`, async () => {
    const { node } = fixture(kind)
    select(node, '2d')
    useViewer.getState().setSelection({ selectedIds: [] })
    const renderer = await mount(<Scene />)
    try {
      await withPlan(async ({ click }) => {
        await click(node.id)
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
        expect(getMovingNode()).toBeNull()
        const before = snapshot()
        await click(node.id)
        expect(getMovingNode()?.id).toBe(node.id)
        expect(useEditor.getState().movingNodeOrigin).toBe('2d')
        expect(useViewer.getState().selection.selectedIds).toEqual([])
        expect(snapshot()).toBe(before)
        // Put down where it was picked up, it is as it was.
        await click(null)
        expect(getMovingNode()).toBeNull()
        expect(snapshot()).toBe(before)
        await click(node.id)
        expect(getMovingNode()?.id).toBe(node.id)
        await click(null, { clientX: 2.26, clientY: 0 })
        expect(getMovingNode()).toBeNull()
        expect(snapshot()).not.toBe(before)
      })
    } finally {
      await renderer.unmount()
    }
  })

  test(`${kind} 3d: a first click selects and a second click picks up`, async () => {
    const { node } = fixture(kind)
    select(node)
    useViewer.getState().setSelection({ selectedIds: [] })
    const renderer = await mount(
      <>
        <Scene />
        <SelectionManager />
      </>,
    )
    await settle(renderer)
    const click = () =>
      act(async () =>
        emitter.emit(
          `${kind}:click` as never,
          {
            node,
            position: [1, 1, 0],
            localPosition: [1, 1, 0],
            nativeEvent: { button: 0 },
            stopPropagation() {},
          } as never,
        ),
      )
    await click()
    expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
    expect(getMovingNode()).toBeNull()
    await advance(100)
    await click()
    expect(getMovingNode()?.id).toBe(node.id)
    expect(useViewer.getState().selection.selectedIds).toEqual([])
    await renderer.unmount()
  })
}

for (const kind of ['stair', 'elevator'])
  for (const view of ['2d', '3d'])
    test(`${kind} ${view}: moved and put back where it was, it keeps its floors and heights`, async () => {
      const def = nodeRegistry.get(kind)!
      const upper = LevelNode.parse({ parentId: building.id, level: 1 })
      const datum = (target: string, offset: number) => ({ target, offset, value: offset })
      const node = def.schema.parse({
        ...def.defaults(),
        parentId: kind === 'stair' ? level.id : building.id,
        position: [2, 0, 1],
        fromLevelId: level.id,
        toLevelId: upper.id,
        base: datum(level.id, 0),
        top: datum(upper.id, 0.5),
      }) as AnyNode
      seed([upper, node])
      select(node, view)
      const renderer = await mount(<Scene menu />)
      await settle(renderer)
      const before = snapshot()
      const stored = useScene.getState().nodes[node.id]
      useScene.temporal.getState().clear()
      const grid = (type: string, x: number, z: number) =>
        act(async () =>
          emitter.emit(type as never, { position: [x, 0, z], localPosition: [x, 0, z] } as never),
        )
      const putBack = async (go: (x: number, z: number) => Promise<void>, drop: () => unknown) => {
        await act(async () => menuAction('onMove')!({ stopPropagation() {} }))
        await settle(renderer)
        expect(getMovingNode()?.id).toBe(node.id)
        await go(4, 3)
        await go(2, 1)
        await drop()
        expect(getMovingNode()).toBeNull()
      }
      if (view === '3d')
        await putBack(
          (x, z) => grid('grid:move', x, z),
          () => grid('grid:click', 2, 1),
        )
      else
        await withPlan(({ move, pointer }) =>
          putBack(move, () => pointer('pointerup', null, { clientX: 2, clientY: 1 })),
        )
      expect(useScene.getState().nodes[node.id]).toEqual(stored!)
      expect(snapshot()).toBe(before)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      await renderer.unmount()
    })

const PAST_THE_END = "moved by a peer to where the drag would take it past the wall's end"
for (const [kind, name, dragged, peers, alt] of [
  ['door', 'a body dragged in one quick movement goes as far as the pointer', 40],
  ['window', 'a body dragged in one quick movement goes as far as the pointer', 40],
  ['window', `${PAST_THE_END}, it stays in hand`, 300, 6],
  ['window', `${PAST_THE_END}, it stays in hand, with Alt`, 300, 6, true],
] as [string, string, number, number?, boolean?][])
  test(`${kind} 3d: ${name}`, async () => {
    const { node, host } = fixture(kind)
    select(node)
    useEditor.getState().setSnappingMode('item', 'off')
    useScene.temporal.getState().clear()
    const renderer = await mount(
      <>
        <Scene />
        <SelectionManager />
      </>,
    )
    await settle(renderer)
    const previous = globalThis.PointerEvent
    globalThis.PointerEvent = class extends Event {
      constructor(type: string, { target: _, ...init }: Record<string, unknown> = {}) {
        super(type)
        for (const key of ['button', 'buttons', 'pointerId', 'clientX', 'clientY', 'altKey'])
          Object.assign(this, { [key]: init[key] })
      }
    } as unknown as typeof PointerEvent
    // The canvas has one ray, which every event moves.
    const ray = new Ray()
    const lookAt = (x: number) => ray.set(new Vector3(x, 1, 5), new Vector3(0, 0, -1))
    const canvas = new EventTarget()
    const native = (type: string, clientX: number, buttons: number) =>
      Object.assign(new Event(type), {
        button: 0,
        buttons,
        pointerId: 1,
        clientX,
        clientY: 0,
        metaKey: type !== 'pointerup',
        altKey: !!alt && !!getMovingNode(),
      })
    canvas.addEventListener('pointermove', (event) => {
      const x = 1.2 + ((event as PointerEvent).clientX - 100) / 100
      lookAt(x)
      emitter.emit('node:move', {
        node: host,
        position: [x, 1, 0.05],
        localPosition: [x, 1, 0.05],
        normal: [0, 0, 1],
        nativeEvent: { nativeEvent: event, ray, pointerId: 1 },
        stopPropagation() {},
      } as never)
    })
    lookAt(1.2)
    const down = native('pointerdown', 100, 1)
    Object.defineProperty(down, 'target', { value: canvas })
    await act(async () =>
      emitter.emit(
        `${kind}:pointerdown` as never,
        {
          node,
          position: [1.2, 1, 0],
          localPosition: [1.2, 1, 0],
          nativeEvent: {
            nativeEvent: down,
            ray,
            button: 0,
            pointerId: 1,
            clientX: 100,
            clientY: 0,
          },
          stopPropagation() {},
        } as never,
      ),
    )
    const moved = native('pointermove', 100 + dragged, 1)
    await act(async () => window.dispatchEvent(moved))
    await settle(renderer)
    expect(getMovingNode()?.id).toBe(node.id)
    if (peers) {
      await act(async () => canvas.dispatchEvent(native('pointermove', 100 + dragged, 1)))
      const shown = usePlacementPreview.getState().node as unknown as { position: number[] }
      expect(shown.position[0]).toBeCloseTo(4)
      await act(async () =>
        useScene.getState().updateNode(node.id, { position: [peers, 1.05, 0] } as never),
      )
    }
    const had = useScene.temporal.getState().pastStates.length
    const before = snapshot()
    const up = native('pointerup', 100 + dragged, 0)
    Object.defineProperty(up, 'target', { value: canvas })
    await act(async () => window.dispatchEvent(up))
    await settle(renderer)
    if (peers) {
      expect(getMovingNode()?.id).toBe(node.id)
      expect(snapshot()).toBe(before)
    } else {
      expect(getMovingNode()).toBeNull()
      const { position } = useScene.getState().nodes[node.id] as unknown as { position: number[] }
      expect(position[0]).toBeCloseTo(1.4)
    }
    expect(useScene.temporal.getState().pastStates).toHaveLength(peers ? had : 1)
    globalThis.PointerEvent = previous
    await renderer.unmount()
  })

test('window 2d: carried to another wall and back to the pixel it was taken at, it never moved', async () => {
  const { node } = fixture('window')
  const other = WallNode.parse({ parentId: level.id, start: [0, 4], end: [8, 4], height: 3 })
  useScene.getState().createNode(other, level.id)
  select(node, '2d')
  useEditor.getState().setSnappingMode('item', 'off')
  useScene.temporal.getState().clear()
  const renderer = await mount(<Scene />)
  try {
    await withPlan(async ({ pointer }) => {
      const before = snapshot()
      const at = (clientX: number, clientY: number) => ({
        clientX,
        clientY,
        buttons: 1,
        metaKey: true,
      })
      await pointer('pointerdown', node.id, at(1.2, 0))
      for (const [x, y] of [
        [20, 0],
        [5, 4],
      ])
        await pointer('pointermove', null, at(x!, y!))
      await settle(renderer)
      expect(getMovingNode()?.id).toBe(node.id)
      await pointer('pointermove', null, at(5, 4))
      expect(usePlacementPreview.getState().node).toMatchObject({ parentId: other.id })
      await pointer('pointermove', null, at(1.2, 0))
      await pointer('pointerup', null, { clientX: 1.2, clientY: 0 })
      expect(getMovingNode()).toBeNull()
      expect(snapshot()).toBe(before)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    })
  } finally {
    await renderer.unmount()
  }
})

/** A window of the first wall, held by its body in plan among parallel walls at these depths. */
async function carryWindow(
  depths: number[],
  run: (drag: {
    node: AnyNode
    walls: AnyNode[]
    to: (x: number, y: number, over?: Element) => Promise<void>
    peer: (edit: () => void) => Promise<void>
    release: (x: number, y: number, over?: Element, altKey?: boolean) => Promise<void>
    click: (x: number, y: number) => Promise<void>
    steps: () => number
  }) => Promise<void>,
  byClick = false,
) {
  const { node } = fixture('window')
  const walls = depths.map((y) =>
    WallNode.parse({ parentId: level.id, start: [0, y], end: [8, y], height: 3 }),
  )
  for (const wall of walls) useScene.getState().createNode(wall, level.id)
  select(node, '2d')
  useEditor.getState().setSnappingMode('item', 'off')
  useScene.temporal.getState().clear()
  const renderer = await mount(<Scene />)
  try {
    await withPlan(async ({ pointer }) => {
      const at = (clientX: number, clientY: number, buttons = byClick ? 0 : 1) =>
        ({ clientX, clientY, buttons, metaKey: buttons === 1 }) as const
      await pointer('pointerdown', node.id, { ...at(1, 0, 1), metaKey: !byClick })
      if (byClick) for (const type of ['pointerup', 'click']) await pointer(type, node.id, at(1, 0))
      await pointer('pointermove', null, at(20, 0))
      await settle(renderer)
      expect(getMovingNode()?.id).toBe(node.id)
      await run({
        node,
        walls,
        to: (x, y, over) => pointer('pointermove', over ?? null, at(x, y)),
        peer: async (edit) => {
          await act(async () => edit())
          await settle(renderer)
        },
        release: (x, y, over, altKey) =>
          pointer('pointerup', over ?? null, { ...at(x, y, 0), altKey }),
        click: async (x, y) => {
          await pointer('pointerdown', null, { ...at(x, y), metaKey: false })
          await pointer('pointerup', null, at(x, y, 0))
          await pointer('click', null, at(x, y, 0))
        },
        steps: () => useScene.temporal.getState().pastStates.length,
      })
    })
  } finally {
    await renderer.unmount()
  }
}

for (const [what, edit] of Object.entries({
  deleted: (wall: AnyNode) => useScene.getState().deleteNode(wall.id),
  moved: (wall: AnyNode) =>
    useScene.getState().updateNode(wall.id, { start: [0, 6], end: [8, 6] } as never),
}))
  test(`window 2d: let go on a wall a peer has just ${what}, nothing is written`, () =>
    carryWindow([4], async ({ node, walls, to, peer, release, steps }) => {
      await to(4, 4)
      expect(usePlacementPreview.getState().node).toMatchObject({ parentId: walls[0]!.id })
      await peer(() => edit(walls[0]!))
      const before = snapshot()
      const had = steps()
      await release(4, 4)
      expect(snapshot()).toBe(before)
      expect(steps()).toBe(had)
      // A wall that is gone ends it where it stands; one that went elsewhere leaves it in hand.
      expect(getMovingNode()?.id).toBe(what === 'moved' ? node.id : undefined)
      if (what === 'deleted') return
      await to(5, 0)
      expect(usePlacementPreview.getState().node).toMatchObject({ parentId: node.parentId })
    }))

for (const alt of [false, true])
  test(`window 2d: ${PAST_THE_END}, it stays in hand${alt ? ', with Alt' : ''}`, () =>
    carryWindow([], async ({ node, to, peer, release, steps }) => {
      await to(4, 0)
      if (alt)
        await act(async () =>
          window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Alt' })),
        )
      await peer(() => useScene.getState().updateNode(node.id, { position: [6, 1.05, 0] } as never))
      const before = snapshot()
      const had = steps()
      await release(4, 0, undefined, alt)
      expect(getMovingNode()?.id).toBe(node.id)
      expect(snapshot()).toBe(before)
      expect(steps()).toBe(had)
    }))

test('window 2d: past another wall, the wall under the pointer takes it, not its own beside that', () =>
  carryWindow([4, 0.4], async ({ node, walls, to, release }) => {
    await to(4, 4)
    await to(5, 0.4)
    await release(5, 0.4)
    expect(getMovingNode()).toBeNull()
    expect(useScene.getState().nodes[node.id]?.parentId).toBe(walls[1]!.id)
  }))

test('window 2d: once the page is left, only the pointer brings the preview back', () =>
  carryWindow([4], async ({ node, to, peer, release }) => {
    // Refused where another one is, it stays in hand.
    const { schema, defaults } = nodeRegistry.get('window')!
    const there = { parentId: node.parentId, wallId: node.parentId, position: [5, 1.05, 0] }
    await peer(() =>
      useScene.getState().createNode(schema.parse({ ...defaults(), ...there }) as AnyNode),
    )
    await to(5, 0)
    await release(5, 0)
    expect(getMovingNode()?.id).toBe(node.id)
    expect(usePlacementPreview.getState()).toMatchObject({ valid: false, node: { id: node.id } })
    await act(async () => window.dispatchEvent(new window.Event('blur')))
    expect(usePlacementPreview.getState().node).toBeNull()
    await peer(() => useScene.getState().updateNode(node.parentId as never, { name: 'North' }))
    expect(usePlacementPreview.getState().node).toBeNull()
    await to(7, 0)
    expect(usePlacementPreview.getState().node).not.toBeNull()
  }))

type Drag = Parameters<Parameters<typeof carryWindow>[1]>[0]
const press = (key: string) => async () => {
  for (const type of ['keydown', 'keyup'])
    await act(async () => window.dispatchEvent(new window.KeyboardEvent(type, { key, code: key })))
}
/** Every way to let go of what is shown at `x, y`, after what a peer has done to it. */
const ROADS: Record<string, (drag: Drag, x: number, y: number) => Promise<void>> = {
  release: (drag, x, y) => drag.release(x, y),
  Enter: async (drag, x, y) => {
    await press('Enter')()
    await drag.release(x, y)
  },
  ...Object.fromEntries(
    ['Alt', 'r', 'o'].map((key) => [
      `release after ${key}`,
      async (drag: Drag, x: number, y: number) => {
        await press(key)()
        await drag.release(x, y)
      },
    ]),
  ),
  'release after another snap': async (drag, x, y) => {
    await act(async () => useEditor.getState().setSnappingMode('item', 'grid'))
    await drag.release(x, y)
  },
  'release, then clicks in place': async (drag, x, y) => {
    await drag.release(x, y)
    await drag.click(x, y)
    await press('Alt')()
    await drag.click(x, y)
  },
  'second click': (drag, x, y) => drag.click(x, y),
  'release outside': (drag) => drag.release(500, 50, document.body),
}
/** What a peer does while it is shown somewhere, and where it then may go. */
const MEANWHILE: Record<
  string,
  { at: [number, number]; along: number; edit: (drag: Drag) => void }
> = {
  nothing: { at: [1.5, 0], along: 1.5, edit: () => {} },
  'the window moved': {
    at: [1.5, 0],
    along: 3.5,
    edit: ({ node }) =>
      useScene.getState().updateNode(node.id, { position: [3, 1.05, 0] } as never),
  },
  'its new wall moved': {
    at: [4, 4],
    along: 3.5,
    edit: ({ walls }) =>
      useScene.getState().updateNode(walls[0]!.id, { start: [0.5, 4.2], end: [8.5, 4.2] } as never),
  },
  'its new wall deleted': {
    at: [4, 4],
    along: Number.NaN,
    edit: ({ walls }) => useScene.getState().deleteNode(walls[0]!.id),
  },
}
for (const [road, letGo] of Object.entries(ROADS))
  for (const [what, { at, along, edit }] of Object.entries(MEANWHILE))
    test(`window 2d: ${road}, with ${what}, saves what is true by then or nothing`, () =>
      carryWindow(
        [4],
        async (drag) => {
          const { node, walls, to, peer } = drag
          await to(...at)
          const shown = usePlacementPreview.getState().node?.parentId
          expect(shown).toBe(at[1] ? walls[0]!.id : node.parentId)
          if (road === 'release outside') await to(500, 50, document.body)
          await peer(() => edit(drag))
          const before = useScene.getState().nodes[node.id]
          await letGo(drag, ...at)
          const after = useScene.getState().nodes[node.id] as typeof before & { position: number[] }
          if (what !== 'nothing' && Bun.deepEquals(after, before)) return
          expect(after.parentId).toBe(shown!)
          expect(after.position[0]).toBeCloseTo(along)
        },
        road === 'second click',
      ))

for (const [from, to] of [
  [0, 1],
  [1, 0.3],
])
  for (const last of [false, true])
    test(`robot 2d: a peer takes it from ${from} to ${to} m ${last ? 'just before the release' : 'on the way'}, it lands there`, async () => {
      const def = nodeRegistry.get('robot')!
      const node = def.schema.parse({
        ...def.defaults(),
        parentId: level.id,
        position: [1, from, 0],
      }) as AnyNode
      seed([node])
      select(node, '2d')
      useEditor.getState().setSnappingMode('item', 'off')
      const renderer = await mount(<Scene />)
      try {
        await withPlan(async ({ pointer }) => {
          const move = (clientX: number) =>
            pointer('pointermove', null, { clientX, clientY: 0, buttons: 1, metaKey: true })
          await pointer('pointerdown', node.id, {
            clientX: 1,
            clientY: 0,
            buttons: 1,
            metaKey: true,
          })
          await move(20)
          await settle(renderer)
          expect(getMovingNode()?.id).toBe(node.id)
          await move(2)
          await act(async () =>
            useScene.getState().updateNode(node.id, { position: [1, to, 0] } as never),
          )
          await settle(renderer)
          if (!last) await move(3)
          await pointer('pointerup', null, { clientX: last ? 2 : 3, clientY: 0 })
          expect(getMovingNode()).toBeNull()
          const { position } = useScene.getState().nodes[node.id] as unknown as {
            position: number[]
          }
          expect(position[0]).toBeCloseTo(last ? 2 : 3)
          expect(position[1]).toBeCloseTo(to!)
        })
      } finally {
        await renderer.unmount()
      }
    })

for (const view of ['2d', '3d'])
  test(`door ${view}: Move snaps on its host, refuses overlap, commits once and undoes`, async () => {
    const { node, host } = fixture('door')
    const blocker = nodeRegistry
      .get('door')!
      .schema.parse({ ...node, id: 'door_blocker', position: [6, 1.05, 0] }) as AnyNode
    useScene.getState().createNode(blocker, host.id)
    select(node, view)
    useEditor.setState({ gridSnapStep: 0.5 })
    useEditor.getState().setSnappingMode('item', 'grid')
    useScene.temporal.getState().clear()
    const before = snapshot()
    const renderer = await mount(<Scene menu />)
    await settle(renderer)
    const move = menuAction('onMove')
    expect(move).toBeDefined()
    await act(async () => move!({ stopPropagation() {} }))
    const send = async (x: number, click = false) => {
      if (view === '2d') return planPointer(x, 0, click)
      if (click) pressDown()
      await act(async () =>
        emitter.emit(click ? 'node:click' : 'node:move', {
          node: host,
          position: [x, 1.05, 0.05],
          normal: [0, 0, 1],
          nativeEvent: { altKey: false },
          stopPropagation() {},
        } as never),
      )
    }
    const wallHit = (x: number) => {
      const object = sceneRegistry.nodes.get(host.id)!
      object.updateWorldMatrix(true, false)
      return (
        new Raycaster(new Vector3(x, 1, 2), new Vector3(0, 0, -1)).intersectObject(object, false)
          .length > 0
      )
    }
    expect(wallHit(3.5)).toBe(true)
    let writes = 0
    const stopWrites = useScene.subscribe(() => writes++)
    await send(6)
    await settle(renderer)
    const colors: number[] = []
    const [over] = renderer.scene.findAll((at) => at.instance?.name === 'refused-overlay')
    ;(over!.instance as unknown as Object3D).traverseVisible((object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh) return
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
        if (material.visible && 'color' in material)
          colors.push((material.color as { getHex(): number }).getHex())
    })
    expect(colors.length).toBeGreaterThan(0)
    expect(colors.every((color) => color === 0xef4444)).toBe(true)
    expect(usePlacementPreview.getState().valid).toBe(false)
    await send(6, true)
    expect(getMovingNode()?.id).toBe(node.id)
    expect(snapshot()).toBe(before)
    await send(3.26)
    await settle(renderer)
    expect(wallHit(3.5)).toBe(false)
    expect(wallHit(1)).toBe(true)
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect(usePlacementPreview.getState().node).toMatchObject({
      parentId: host.id,
      position: [3.5, 1.05, 0],
    })
    expect(snapshot()).toBe(before)
    stopWrites()
    expect(writes).toBe(0)
    await send(3.26, true)
    await settle(renderer)
    expect(getMovingNode()).toBeNull()
    expect(useScene.getState().nodes[node.id]).toMatchObject({ position: [3.5, 1.05, 0] })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(snapshot()).toBe(before)
    await renderer.unmount()
  })

/** The plan with the handles of what is selected. */
const DrawnPlan = () => (
  <FloorplanRenderProvider
    getSceneRotationDeg={() => 0}
    hatchPatternId="hatch"
    palette={{} as FloorplanPalette}
    sceneRotationDeg={0}
    unitsPerPixel={0.01}
  >
    <FloorplanRegistryLayer />
    <FloorplanRegisteredToolLayer />
    <FloorplanHandleLayer />
  </FloorplanRenderProvider>
)

async function withPlan(
  run: (driver: {
    container: HTMLDivElement
    pointer: (
      type: string,
      target: string | Element | null,
      options?: PointerEventInit,
    ) => Promise<void>
    mouseClick: (id: string) => Promise<void>
    key: (key: string) => Promise<void>
    move: (x: number, y: number) => Promise<void>
    click: (id: string | null, options?: PointerEventInit, subId?: string) => Promise<void>
  }) => Promise<void>,
  content: ReactNode = (
    <>
      <FloorplanRegistryLayer />
      <FloorplanRegisteredToolLayer />
    </>
  ),
) {
  useEditor.setState({ phase: 'building' })
  jest.useRealTimers()
  const dom = new Window()
  resumeFakeTimers()
  const previous = {
    window,
    document,
    Node: globalThis.Node,
    PointerEvent: globalThis.PointerEvent,
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Node: dom.Node,
    PointerEvent: dom.PointerEvent,
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <svg data-pascal-floorplan-2d="">
          <g data-floorplan-scene="">{content}</g>
        </svg>,
      ),
    )
    const svg = container.querySelector('svg')!
    const scene = container.querySelector('[data-floorplan-scene]')!
    Object.assign(svg, {
      getBoundingClientRect: () => ({ left: -100, top: -100, right: 100, bottom: 100 }),
      createSVGPoint: () => ({
        x: 0,
        y: 0,
        matrixTransform() {
          return { x: this.x, y: this.y }
        },
      }),
    })
    Object.assign(scene, { getScreenCTM: () => ({ inverse: () => ({}) }) })
    await run({
      container,
      pointer: async (type, target, options = {}) => {
        const element =
          typeof target === 'string'
            ? container.querySelector(`[data-node-id="${target}"]`)
            : (target ?? svg)
        expect(element).not.toBeNull()
        await act(async () =>
          element!.dispatchEvent(
            new dom.PointerEvent(type, {
              bubbles: true,
              button: 0,
              pointerId: 1,
              clientX: 1,
              clientY: 0,
              detail: 1,
              ...options,
            }) as unknown as Event,
          ),
        )
      },
      mouseClick: async (id) => {
        const target = container.querySelector(`[data-node-id="${id}"]`)!
        expect(target).not.toBeNull()
        await act(async () =>
          target.dispatchEvent(
            new dom.MouseEvent('click', {
              bubbles: true,
              button: 0,
              clientX: 1,
              clientY: 0,
              detail: 1,
            }) as unknown as Event,
          ),
        )
      },
      key: async (key) => {
        await act(async () =>
          (document.activeElement ?? document.body).dispatchEvent(
            new dom.KeyboardEvent('keydown', { key, code: key, bubbles: true }) as unknown as Event,
          ),
        )
      },
      move: async (clientX, clientY) => {
        await act(async () =>
          svg.dispatchEvent(
            new dom.PointerEvent('pointermove', {
              bubbles: true,
              pointerId: 1,
              clientX,
              clientY,
            }) as unknown as Event,
          ),
        )
      },
      click: async (id, options = {}, subId) => {
        const target = id
          ? container.querySelector(subId ? `[data-sub-id="${subId}"]` : `[data-node-id="${id}"]`)
          : svg
        expect(target).not.toBeNull()
        const init = {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 1,
          clientY: 0,
          detail: 1,
          ...options,
        }
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'click']) {
          await act(async () =>
            (type === 'pointermove' || type === 'pointerup' ? svg : target!).dispatchEvent(
              new dom.PointerEvent(type, {
                ...init,
                clientX: init.clientX + (type === 'pointerdown' ? 0 : 1),
              }) as unknown as Event,
            ),
          )
        }
      },
    })
  } finally {
    await act(async () => root.unmount())
    await advance(350)
    Object.assign(globalThis, previous)
    jest.useRealTimers()
    await dom.happyDOM.close()
    resumeFakeTimers()
  }
}

const pose = { parentId: level.id, position: [1, 0, 1] }
const shelf = ShelfNode.parse(pose)
const cabinet = CabinetNode.parse(pose)
const stair = StairNode.parse({ ...pose, fromLevelId: level.id })
for (const [host, child, at] of [
  [
    shelf,
    ItemNode.parse({ parentId: shelf.id, asset: boxAsset }),
    (x: number) => `${x - 0.05},${x - 0.05}`,
  ],
  [
    cabinet,
    CabinetModuleNode.parse({ parentId: cabinet.id }),
    (x: number) => `translate(${x} ${x})`,
  ],
  [
    stair,
    FloorOpeningNode.parse({
      parentId: level.id,
      source: 'stair',
      ownerId: stair.id,
      polygon: [
        [0.5, 0.5],
        [1.5, 0.5],
        [1.5, 1.5],
        [0.5, 1.5],
      ],
    }),
    (x: number) => `M ${x - 0.5} ${x - 0.5}`,
  ],
] as const)
  test(`a new ${child.type} sees its host move in the same layout pass`, async () => {
    seed([host])
    select(host, '2d')
    const live = useLiveTransforms.getState()
    function Drag() {
      const present = useScene((state) => !!state.nodes[child.id])
      useLayoutEffect(() => {
        if (present) live.set(host.id, { position: [5, 0, 5], rotation: 0 })
      }, [present])
      return null
    }
    await withPlan(
      async ({ container }) => {
        const symbol = () => container.querySelector(`[data-node-id="${child.id}"]`)?.innerHTML
        await act(async () => useScene.getState().createNode(child, child.parentId!))
        expect(symbol()).toContain(at(5))
        const draw = spyOn(nodeRegistry.forNode(child)!, 'floorplan')
        try {
          await act(async () => live.clear(host.id))
          expect(symbol()).toContain(at(1))
          expect(draw).toHaveBeenCalledTimes(1)
        } finally {
          draw.mockRestore()
        }
      },
      <>
        <FloorplanRegistryLayer />
        <Drag />
      </>,
    )
  })

for (const kind of ['wall', 'elevator', 'tree']) {
  test(`${kind}: Select parent excludes hierarchy containers`, async () => {
    const def = nodeRegistry.get(kind)!
    const parent = kind === 'wall' ? level : kind === 'elevator' ? building : site
    const node = def.schema.parse({ ...def.defaults(), parentId: parent.id }) as AnyNode
    seed([node])
    select(node, '2d')
    await withPlan(
      async ({ container }) => {
        expect(container.querySelector('[aria-label="Select parent"]')).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      },
      <foreignObject>
        <RegistryActionContributions />
      </foreignObject>,
    )
  })
}

function elementFixture() {
  const node = ElementNode.parse({
    bimClass: 'building-element-proxy',
    parentId: level.id,
    containedIn: level.id,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: ['one', 'two'].map((placementId, i) => ({ placementId, pose: [i * 3, 0, 0, 0, 0, 0] })),
    },
  })
  seed([node])
  select(node, '2d')
  return node
}

test('Select parent steps from a sub-target to its owner before its selectable parent', async () => {
  const node = elementFixture()
  useViewer.getState().setSelection({ selectedIds: [node.id], selectedSubId: `${node.id}#one` })
  await withPlan(
    async ({ container }) => {
      const button = container.querySelector('[aria-label="Select parent"]') as HTMLButtonElement
      expect(button).not.toBeNull()
      await act(async () => button.click())
      expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      expect(useViewer.getState().selectedSubId).toBeNull()
      expect(container.querySelector('[aria-label="Select parent"]')).toBeNull()
    },
    <foreignObject>
      <RegistryActionContributions />
    </foreignObject>,
  )
})

for (const initial of [null, 'one'])
  test(`2d sub-selection switches from ${initial ?? 'owner'} without pickup`, async () => {
    const node = elementFixture()
    useViewer.getState().setSelection({
      selectedIds: [node.id],
      selectedSubId: initial ? `${node.id}#${initial}` : null,
    })
    await withPlan(async ({ click }) => {
      await click(node.id, {}, `${node.id}#two`)
      expect(getMovingNode()).toBeNull()
      expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      expect(useViewer.getState().selectedSubId).toBe(`${node.id}#two`)
    })
  })

for (const guard of ['read-only', 'edit', 'delete', 'alt', 'shift', 'ctrl', 'meta', 'multi'])
  test(`2d body pickup respects ${guard}`, async () => {
    const { node, host } = fixture('door')
    select(node, '2d')
    if (guard === 'read-only') useScene.setState({ readOnly: true })
    if (guard === 'edit' || guard === 'delete') useEditor.setState({ mode: guard })
    if (guard === 'multi') useViewer.getState().setSelection({ selectedIds: [node.id, host.id] })
    const before = snapshot()
    await withPlan(async ({ click }) => {
      await click(node.id, { [`${guard}Key`]: true })
      expect(getMovingNode()).toBeNull()
      if (guard === 'delete') expect(useScene.getState().nodes[node.id]).toBeUndefined()
      else expect(snapshot()).toBe(before)
    })
  })

for (const kind of ['pipe-segment', 'duct-segment', 'pipe-fitting', 'duct-fitting'])
  test(`${kind}: a click on it in plan picks it up, as anything else`, async () => {
    const def = nodeRegistry.get(kind)!
    const node = def.schema.parse({ ...def.defaults(), parentId: level.id }) as AnyNode
    seed([node])
    select(node, '2d')
    await withPlan(async ({ click }) => {
      await click(node.id)
      expect(getMovingNode()?.id).toBe(node.id)
    })
  })

test('2d pickup checks the resolved parent lock before sound, origin or selection changes', async () => {
  const parent = CabinetNode.parse({
    parentId: level.id,
    metadata: { nodeSelectionProxyId: 'cabinet-module_locked' },
  })
  const node = CabinetModuleNode.parse({ parentId: parent.id })
  seed([parent, node])
  select(node, '2d')
  let sounds = 0
  const onSound = () => {
    sounds++
  }
  sfxEmitter.on('sfx:item-pick', onSound)
  try {
    await withPlan(async ({ click }) => {
      await click(node.id)
      expect(getMovingNode()).toBeNull()
      expect(sounds).toBe(0)
      expect(useEditor.getState().movingNodeOrigin).toBe('3d')
      expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
    })
  } finally {
    sfxEmitter.off('sfx:item-pick', onSound)
  }
})

for (const kind of ['wall', 'beam'])
  test(`${kind} 2d: the real mover survives pickup jitter and commits a later click`, async () => {
    const def = nodeRegistry.get(kind)!
    const node = def.schema.parse({
      ...def.defaults(),
      parentId: level.id,
      start: [0, 0],
      end: [8, 0],
    }) as AnyNode
    seed([node])
    select(node, '2d')
    useEditor.setState({ phase: 'building' })
    const renderer = await mount(<Scene />)
    try {
      await withPlan(async ({ click, move }) => {
        const before = snapshot()
        await click(node.id)
        expect(getMovingNode()?.id).toBe(node.id)
        expect(snapshot()).toBe(before)
        await move(1, 0)
        await click(null, { clientX: 3, clientY: 1 })
        expect(getMovingNode()).toBeNull()
        expect(snapshot()).not.toBe(before)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        await act(async () => useScene.temporal.getState().undo())
        expect(snapshot()).toBe(before)
      })
    } finally {
      await renderer.unmount()
    }
  })

for (const interruption of ['pointerup', 'pointercancel', 'Escape', 'selection', 'mode', 'tool'])
  test(`2d pickup gesture dies on ${interruption} before a later label click`, async () => {
    const { node, host } = fixture('door')
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ container, pointer, key }) => {
      await renderer.update(<Scene />)
      const previousMode = useFloorplanMode.getState().mode
      await act(async () => useFloorplanMode.setState({ mode: 'expert' }))
      try {
        const before = snapshot()
        await pointer('pointerdown', node.id)
        if (interruption === 'pointerup' || interruption === 'pointercancel') {
          await pointer(interruption, null)
          if (interruption === 'pointerup') await advance(501)
        } else if (interruption === 'Escape') await key('Escape')
        else if (interruption === 'selection') {
          await act(async () => useViewer.getState().setSelection({ selectedIds: [host.id] }))
        } else {
          await act(async () =>
            useEditor.setState(interruption === 'mode' ? { mode: 'edit' } : { tool: 'wall' }),
          )
          await act(async () => useEditor.setState({ mode: 'select', tool: null }))
        }
        // Returning to the original selection must not revive an old press.
        if (interruption === 'Escape' || interruption === 'selection') {
          await act(async () => useViewer.getState().setSelection({ selectedIds: [node.id] }))
        }
        const label = container.querySelector(
          `[data-node-id="${node.id}"] [data-floorplan-annotation-screen-upright]`,
        )!
        expect(label).not.toBeNull()
        await pointer('click', label)
        expect(getMovingNode()).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
        expect(snapshot()).toBe(before)
      } finally {
        await renderer.unmount()
        await act(async () => useFloorplanMode.setState({ mode: previousMode }))
      }
    })
  })

for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey'])
  test(`2d pickup ignores ${modifier} added before release without changing selection or eating the next click`, async () => {
    const { node } = fixture('door')
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ container, pointer }) => {
      await renderer.update(<Scene />)
      try {
        await pointer('pointerdown', node.id)
        await pointer('pointerup', null, { [modifier]: true })
        await pointer('click', node.id, { [modifier]: true })
        expect(getMovingNode()).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
        const button = document.createElement('button')
        container.appendChild(button)
        let clicks = 0
        button.addEventListener('click', () => clicks++)
        await act(async () => button.click())
        expect(clicks).toBe(1)
      } finally {
        await renderer.unmount()
      }
    })
  })

for (const interruption of ['Escape', 'selection', 'mode', 'tool'])
  test(`2d pickup ignores a click after ${interruption} during the press`, async () => {
    const { node, host } = fixture('door')
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ pointer, key }) => {
      await renderer.update(<Scene />)
      try {
        await pointer('pointerdown', node.id)
        if (interruption === 'Escape') await key('Escape')
        else if (interruption === 'selection') {
          await act(async () => useViewer.getState().setSelection({ selectedIds: [host.id] }))
        } else {
          await act(async () =>
            useEditor.setState(interruption === 'mode' ? { mode: 'edit' } : { tool: 'wall' }),
          )
          await act(async () => useEditor.setState({ mode: 'select', tool: null }))
        }
        const selected = useViewer.getState().selection.selectedIds
        await pointer('pointerup', null)
        await pointer('click', node.id)
        expect(getMovingNode()).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual(selected)
      } finally {
        await renderer.unmount()
      }
    })
  })

test('2d double-click on an unselected node selects without pickup', async () => {
  const { node } = fixture('door')
  select(node, '2d')
  useViewer.getState().setSelection({ selectedIds: [] })
  const renderer = await mount(<></>)
  await withPlan(async ({ click }) => {
    await renderer.update(<Scene />)
    try {
      await click(node.id, { detail: 1 })
      await advance(150)
      await click(node.id, { detail: 2 })
      expect(getMovingNode()).toBeNull()
      expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
    } finally {
      await renderer.unmount()
    }
  })
})

for (const travel of [4, 5, 300])
  test(`2d selected slab pickup respects ${travel} px travel`, async () => {
    const node = SlabNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [400, 0],
        [400, 400],
        [0, 400],
      ],
    })
    seed([node])
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ pointer }) => {
      await renderer.update(<Scene />)
      try {
        const before = snapshot()
        await pointer('pointerdown', node.id, { clientX: 0 })
        await pointer('pointermove', null, { clientX: travel })
        await pointer('pointerup', null, { clientX: travel })
        await pointer('click', node.id, { clientX: travel })
        expect(getMovingNode()?.id ?? null).toBe(travel <= 4 ? node.id : null)
        expect(snapshot()).toBe(before)
      } finally {
        await renderer.unmount()
      }
    })
  })

for (const field of ['input', 'textarea', 'contenteditable', 'select', 'combobox', 'textbox'])
  test(`2d directDrag pickup releases ${field} focus so R rotates and Escape cancels`, async () => {
    const def = nodeRegistry.get('procedural-item')!
    const node = def.schema.parse({ ...def.defaults(), parentId: level.id }) as AnyNode
    seed([node])
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ container, click, move, key }) => {
      await renderer.update(<Scene />)
      try {
        const customField = ['contenteditable', 'combobox', 'textbox'].includes(field)
        const input = document.createElement(customField ? 'div' : field)
        if (customField) input.tabIndex = 0
        if (field === 'combobox' || field === 'textbox') input.setAttribute('role', field)
        if (field === 'contenteditable') {
          input.contentEditable = 'true'
          input.tabIndex = 0
        }
        container.appendChild(input)
        input.focus()
        expect(document.activeElement === input).toBe(true)
        const before = snapshot()
        await click(node.id)
        expect(getMovingNode()?.id).toBe(node.id)
        expect(document.activeElement === input).toBe(false)
        await move(2, 1)
        const rotation = (usePlacementPreview.getState().node as any)?.rotation?.[1] ?? 0
        await key('r')
        expect((usePlacementPreview.getState().node as any)?.rotation?.[1]).toBeCloseTo(
          rotation + Math.PI / 4,
        )
        expect(snapshot()).toBe(before)
        await key('Escape')
        expect(getMovingNode()).toBeNull()
        expect(snapshot()).toBe(before)
      } finally {
        await renderer.unmount()
      }
    })
  })

for (const boundary of ['pointer', 'entry', 'new press'])
  test(`2d pickup requires the same gesture ${boundary}`, async () => {
    const { node, host } = fixture('door')
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ pointer }) => {
      await renderer.update(<Scene />)
      try {
        await pointer('pointerdown', node.id)
        if (boundary === 'new press') await pointer('pointerdown', null)
        await pointer('pointerup', null)
        await pointer('click', boundary === 'entry' ? host.id : node.id, {
          pointerId: boundary === 'pointer' ? 2 : 1,
        })
        expect(getMovingNode()).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      } finally {
        await renderer.unmount()
      }
    })
  })

test('2d pickup requires the same sub-target on press and click', async () => {
  const node = elementFixture()
  useViewer.getState().setSelection({ selectedIds: [node.id], selectedSubId: `${node.id}#one` })
  const renderer = await mount(<></>)
  await withPlan(async ({ container, pointer }) => {
    await renderer.update(<Scene />)
    try {
      await pointer('pointerdown', container.querySelector(`[data-sub-id="${node.id}#one"]`)!)
      await pointer('pointerup', null)
      await pointer('click', container.querySelector(`[data-sub-id="${node.id}#two"]`)!)
      expect(getMovingNode()).toBeNull()
      expect(useViewer.getState().selectedSubId).toBe(`${node.id}#one`)
    } finally {
      await renderer.unmount()
    }
  })
})

for (const kind of ['door', 'procedural-item'])
  test(`${kind} 2d: cancelled release cannot arm a later click`, async () => {
    const node =
      kind === 'door'
        ? fixture(kind).node
        : (nodeRegistry
            .get(kind)!
            .schema.parse({ ...nodeRegistry.get(kind)!.defaults(), parentId: level.id }) as AnyNode)
    if (kind !== 'door') seed([node])
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ pointer }) => {
      await renderer.update(<Scene />)
      try {
        await pointer('pointerdown', node.id)
        await pointer('pointercancel', null)
        await pointer('click', node.id)
        expect(getMovingNode()).toBeNull()
        expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      } finally {
        await renderer.unmount()
      }
    })
  })

test('2d pickup release timer preserves a newer press', async () => {
  const { node } = fixture('door')
  select(node, '2d')
  const renderer = await mount(<></>)
  await withPlan(async ({ pointer }) => {
    await renderer.update(<Scene />)
    try {
      await pointer('pointerdown', node.id)
      await pointer('pointerup', null)
      await pointer('pointerdown', node.id, { pointerId: 2 })
      await advance(501)
      await pointer('pointerup', null, { pointerId: 2 })
      await pointer('click', node.id, { pointerId: 2 })
      expect(getMovingNode()?.id).toBe(node.id)
    } finally {
      await renderer.unmount()
    }
  })
})

test('2d Escape clears the pickup gesture even when a text field owns selection shortcuts', async () => {
  const { node } = fixture('door')
  select(node, '2d')
  const renderer = await mount(<></>)
  await withPlan(async ({ container, pointer, key }) => {
    await renderer.update(<Scene />)
    try {
      const input = document.createElement('input')
      container.appendChild(input)
      input.focus()
      await pointer('pointerdown', node.id)
      await key('Escape')
      expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
      await pointer('pointerup', null)
      await pointer('click', node.id)
      expect(getMovingNode()).toBeNull()
    } finally {
      await renderer.unmount()
    }
  })
})

test('2d pickup accepts a MouseEvent click without pointer identity', async () => {
  const { node } = fixture('door')
  select(node, '2d')
  const renderer = await mount(<></>)
  await withPlan(async ({ pointer, mouseClick }) => {
    await renderer.update(<Scene />)
    try {
      await pointer('pointerdown', node.id)
      await pointer('pointerup', null)
      await mouseClick(node.id)
      expect(getMovingNode()?.id).toBe(node.id)
    } finally {
      await renderer.unmount()
    }
  })
})

for (const delay of [1, 499, 501])
  test(`2d pickup click ${delay} ms after release respects the release window`, async () => {
    const { node } = fixture('door')
    select(node, '2d')
    const renderer = await mount(<></>)
    await withPlan(async ({ pointer, mouseClick }) => {
      await renderer.update(<Scene />)
      try {
        const before = snapshot()
        await pointer('pointerdown', node.id, { pointerType: 'touch' })
        await advance(600)
        await pointer('pointerup', null, { pointerType: 'touch' })
        let timerRan = false
        setTimeout(() => {
          timerRan = true
        }, 0)
        await advance(delay)
        expect(timerRan).toBe(true)
        await mouseClick(node.id)
        expect(getMovingNode()?.id ?? null).toBe(delay < 500 ? node.id : null)
        expect(snapshot()).toBe(before)
      } finally {
        await renderer.unmount()
      }
    })
  })

for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey'])
  for (const outcome of ['click', 'drag', 'Escape before drag', 'pointercancel'])
    test(`2d directDrag ${modifier} preserves selection on press until ${outcome}`, async () => {
      const def = nodeRegistry.get('procedural-item')!
      const node = def.schema.parse({ ...def.defaults(), parentId: level.id }) as AnyNode
      seed([node])
      select(node, '2d')
      const renderer = await mount(<></>)
      await withPlan(async ({ pointer, key }) => {
        await renderer.update(<Scene />)
        try {
          const before = snapshot()
          await pointer('pointerdown', node.id, { [modifier]: true })
          expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
          expect(getMovingNode()).toBeNull()
          await pointer('pointermove', null, { clientX: 3, buttons: 1, [modifier]: true })
          expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
          if (outcome === 'drag') {
            await pointer('pointermove', null, { clientX: 6, buttons: 1, [modifier]: true })
            expect(getMovingNode()?.id).toBe(node.id)
            await key('Escape')
          } else if (outcome === 'Escape before drag') {
            await key('Escape')
            await pointer('pointermove', null, { clientX: 6, buttons: 1, [modifier]: true })
          } else if (outcome === 'pointercancel') {
            await pointer('pointercancel', null)
          }
          await pointer('pointerup', null, { [modifier]: true })
          await pointer('click', node.id, { [modifier]: true })
          expect(getMovingNode()).toBeNull()
          expect(useViewer.getState().selection.selectedIds).toEqual(
            outcome === 'click' ? [] : [node.id],
          )
          expect(snapshot()).toBe(before)
        } finally {
          await renderer.unmount()
        }
      })
    })

test('2d Shift directDrag defers adding an unselected item until release', async () => {
  const def = nodeRegistry.get('procedural-item')!
  const node = def.schema.parse({ ...def.defaults(), parentId: level.id }) as AnyNode
  const other = def.schema.parse({ ...def.defaults(), parentId: level.id }) as AnyNode
  seed([node, other])
  select(other, '2d')
  const renderer = await mount(<></>)
  await withPlan(async ({ pointer }) => {
    await renderer.update(<Scene />)
    try {
      await pointer('pointerdown', node.id, { shiftKey: true })
      expect(useViewer.getState().selection.selectedIds).toEqual([other.id])
      await pointer('pointerup', null, { shiftKey: true })
      await pointer('click', node.id, { shiftKey: true })
      expect(useViewer.getState().selection.selectedIds).toEqual([other.id, node.id])
      expect(getMovingNode()).toBeNull()
    } finally {
      await renderer.unmount()
    }
  })
})

test('pipe fitting 2d: dragged by its move point it goes as far as the pointer', async () => {
  const def = nodeRegistry.get('pipe-fitting')!
  const node = def.schema.parse({
    ...def.defaults(),
    parentId: level.id,
    position: [2, 1, 1],
  }) as AnyNode
  seed([node])
  select(node, '2d')
  useViewer.getState().setSelection({ selectedIds: [] })
  useEditor.getState().setSnappingMode('item', 'off')
  const renderer = await mount(<Scene />)
  try {
    await withPlan(
      async ({ container, pointer, click }) => {
        await click(node.id)
        const dot = container.querySelector('[data-floorplan-handle-layer] [style*="cursor: move"]')
        await pointer('pointerdown', dot, { clientX: 2.05, clientY: 1, buttons: 1 })
        await pointer('pointermove', null, { clientX: 20, clientY: 1, buttons: 1 })
        await settle(renderer)
        expect(getMovingNode()?.id).toBe(node.id)
        await pointer('pointermove', null, { clientX: 4.05, clientY: 1, buttons: 1 })
        await pointer('pointerup', null, { clientX: 4.05, clientY: 1 })
        expect(getMovingNode()).toBeNull()
        const { position } = useScene.getState().nodes[node.id] as unknown as { position: number[] }
        expect(position.map((v) => +v.toFixed(6))).toEqual([4, 1, 1])
      },
      <DrawnPlan />,
    )
  } finally {
    await renderer.unmount()
  }
})
