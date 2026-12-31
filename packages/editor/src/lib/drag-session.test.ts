import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  ColumnNode,
  clearSceneHistory,
  createSceneApi,
  type DragAction,
  useScene,
} from '@pascal-app/core'
import { createDragSession } from './drag-session'
import { cancelGestures, hasLiveGestures } from './gesture-lifecycle'

const column = ColumnNode.parse({ id: 'column_gesture', height: 3 })
const modifiers = { shift: false, alt: false, ctrl: false, meta: false }
const height = () => (useScene.document.get(column.id) as typeof column).height
const action = (): DragAction<null, number> => ({
  begin: () => null,
  preview: (_ctx, point) => point[0],
  apply: (value, _ctx, scene) => {
    scene.update(column.id, { height: value } as Partial<AnyNode>)
    return [column.id]
  },
  cancel: () => {},
})

beforeEach(() => {
  useScene.getState().setScene({ [column.id]: column }, [column.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
})
afterEach(() => cancelGestures('unmount'))

test('preview and snap stay transient; commit is one undo step', () => {
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  const session = createDragSession(
    { ...action(), snap: (value) => Math.round(value) },
    createSceneApi(useScene),
  )
  session.start({ node: column, point: [0, 0] })
  session.move([4.1, 0], modifiers)
  session.move([5.2, 0], modifiers)
  expect(session.getDraft()).toBe(5)
  expect(height()).toBe(3)
  expect(writes).toBe(0)
  expect(session.commit()).toBe(true)
  expect(height()).toBe(5)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(height()).toBe(3)
  stop()
})

test.each(['cancel', 'dispose', 'context', 'refused'] as const)(
  '%s restores authored state without a history entry',
  (end) => {
    let cancelled = 0
    const session = createDragSession(
      { ...action(), commit: () => false },
      createSceneApi(useScene),
      {
        onCancel: () => cancelled++,
      },
    )
    session.start({ node: column, point: [0, 0] })
    session.move([9, 0], modifiers)
    if (end === 'context') cancelGestures('mode')
    else if (end === 'refused') expect(session.commit()).toBe(false)
    else session[end]()
    expect(height()).toBe(3)
    expect(session.isActive()).toBe(false)
    expect([...useScene.document.transient.entries()]).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(cancelled).toBe(end === 'dispose' ? 0 : 1)
    session.cancel()
    expect(cancelled).toBe(end === 'dispose' ? 0 : 1)
  },
)

test('start is idempotent; ended sessions ignore moves; dispose can restart', () => {
  let begins = 0
  const session = createDragSession(
    {
      ...action(),
      begin: () => {
        begins++
        return null
      },
    },
    createSceneApi(useScene),
  )
  const input = { node: column, point: [0, 0] as const }
  session.start(input)
  session.start(input)
  expect(begins).toBe(1)
  session.dispose()
  session.move([8, 0], modifiers)
  expect(session.getDraft()).toBeNull()
  session.start(input)
  session.move([6, 0], modifiers)
  session.commit()
  expect(begins).toBe(2)
  expect(height()).toBe(6)
})

test('begin failure releases the lifecycle owner', () => {
  const session = createDragSession(
    {
      ...action(),
      begin: () => {
        throw new Error('refused')
      },
    },
    createSceneApi(useScene),
  )
  expect(() => session.start({ point: [0, 0] })).toThrow('refused')
  expect(hasLiveGestures()).toBe(false)
})

test('let go over what someone else set meanwhile, it was not taken', () => {
  const ends: string[] = []
  const session = createDragSession(action(), createSceneApi(useScene), {
    onCommit: () => ends.push('commit'),
    onCancel: () => ends.push('cancel'),
  })
  session.start({ node: column, point: [0, 0] })
  session.move([6, 0], modifiers)
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(column.id, { height: 9 }),
  )
  expect(session.commit()).toBe(false)
  expect(height()).toBe(9)
  expect(ends).toEqual(['cancel'])
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(hasLiveGestures()).toBe(false)
})

test('used again, it goes from what stands at each press', () => {
  const session = createDragSession(action(), createSceneApi(useScene))
  for (const to of [6, 3]) {
    session.start({ node: useScene.document.get(column.id)!, point: [0, 0] })
    session.move([to, 0], modifiers)
    expect(useScene.document.transient.proposed().overrides?.[column.id]).toEqual({ height: to })
    expect(session.commit()).toBe(true)
    expect(height()).toBe(to)
  }
  expect(useScene.temporal.getState().pastStates).toHaveLength(2)
})

test.each(['another key', 'the same key'])(
  '%s of one record set by someone else meanwhile',
  (which) => {
    const box = (width: number, depth: number) =>
      ({ metadata: { box: { width, depth } } }) as Partial<AnyNode>
    useScene.getState().updateNode(column.id, box(1, 1))
    clearSceneHistory()
    const session = createDragSession(
      {
        ...action(),
        apply: (width, _ctx, scene) => {
          scene.update(column.id, box(width, 1))
          return [column.id]
        },
      },
      createSceneApi(useScene),
    )
    session.start({ node: useScene.document.get(column.id)!, point: [0, 0] })
    session.move([2, 0], modifiers)
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(column.id, which === 'another key' ? box(1, 4) : box(3, 1)),
    )
    expect(session.commit()).toBe(which === 'another key')
    expect(useScene.document.get(column.id)).toMatchObject(
      which === 'another key' ? box(2, 4) : box(3, 1),
    )
    expect(useScene.temporal.getState().pastStates).toHaveLength(which === 'another key' ? 1 : 0)
  },
)
