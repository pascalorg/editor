import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  ColumnNode,
  clearSceneHistory,
  type DocumentTx,
  type FloorplanAffordanceSession,
  type FloorplanMoveTargetSession,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { startFloorplanGesture } from './floorplan-gesture'
import { cancelGestures } from './gesture-lifecycle'

const column = ColumnNode.parse({ id: 'column_plan_gesture', height: 3 })
const input = {
  planPoint: [6, 0] as [number, number],
  modifiers: { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false },
}
beforeEach(() => {
  useScene.getState().setScene({ [column.id]: column }, [column.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
})
afterEach(() => cancelGestures('unmount'))

for (const explicitCommit of [false, true]) {
  test(`plan session (${explicitCommit ? 'explicit commit' : 'apply-only'}) stages preview and records one undo`, () => {
    const session = startFloorplanGesture(
      (scene): FloorplanAffordanceSession => ({
        affectedIds: [column.id],
        apply: ({ planPoint }: typeof input) => scene.update(column.id, { height: planPoint[0] }),
        canCommit: () => true,
        ...(explicitCommit ? { commit: () => scene.update(column.id, { height: 7 }) } : {}),
      }),
      column.id,
    )
    let writes = 0
    const unsubscribe = useScene.subscribe(() => writes++)
    session.apply(input)
    expect(writes).toBe(0)
    expect(useScene.document.get(column.id)).toEqual(column)
    expect(useLiveNodeOverrides.getState().get(column.id)).toMatchObject({ height: 6 })
    // A concurrent field survives the staged patch and has its own history step.
    useScene.getState().updateNode(column.id, { name: 'Renamed during drag' })
    session.commit?.()
    expect(useScene.document.get(column.id)).toMatchObject({
      height: explicitCommit ? 7 : 6,
      name: 'Renamed during drag',
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(2)
    useScene.temporal.getState().undo()
    expect(useScene.document.get(column.id)).toMatchObject({
      height: 3,
      name: 'Renamed during drag',
    })
    expect([...useScene.document.transient.entries()]).toHaveLength(0)
    unsubscribe()
  })
}

test('cancel discards staged edits and releases the preview without an authored notification', () => {
  const session = startFloorplanGesture(
    (scene): FloorplanAffordanceSession => ({
      affectedIds: [column.id],
      apply: () => scene.update(column.id, { height: 9 }),
      canCommit: () => true,
    }),
    column.id,
  )
  let writes = 0
  const unsubscribe = useScene.subscribe(() => writes++)
  session.apply(input)
  session.cancel?.()
  expect(writes).toBe(0)
  expect(useScene.document.get(column.id)).toEqual(column)
  expect([...useScene.document.transient.entries()]).toHaveLength(0)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  unsubscribe()
})

test('a dispatcher that committed on its own ends the gesture; a later cancel does not cancel it', () => {
  let cancelled = 0
  const session = startFloorplanGesture(
    (): FloorplanAffordanceSession => ({
      affectedIds: [column.id],
      apply: () => {},
      canCommit: () => true,
      cancel: () => cancelled++,
    }),
    column.id,
  )
  session.apply(input)
  session.end()
  session.cancel?.()
  expect(cancelled).toBe(0)
})

test('a flip re-runs the last apply and republishes its staged preview', () => {
  let flipped = false
  const session = startFloorplanGesture(
    (scene): FloorplanMoveTargetSession => ({
      affectedIds: [column.id],
      apply({ planPoint }: typeof input) {
        scene.update(column.id, { height: flipped ? -planPoint[0] : planPoint[0] })
      },
      flipSide() {
        flipped = !flipped
        this.apply(input)
      },
      canCommit: () => true,
    }),
    column.id,
  )
  session.apply(input)
  expect(useLiveNodeOverrides.getState().get(column.id)).toMatchObject({ height: 6 })
  session.flipSide?.()
  expect(useLiveNodeOverrides.getState().get(column.id)).toMatchObject({ height: -6 })
  session.cancel?.()
})

test('a staged create deleted again commits nothing; an upsert with a new parent reparents', () => {
  const host = ColumnNode.parse({ id: 'column_plan_host' })
  useScene.getState().setScene({ [column.id]: column, [host.id]: host }, [column.id, host.id])
  clearSceneHistory()
  const draft = ColumnNode.parse({ id: 'column_plan_draft' })
  const session = startFloorplanGesture(
    (scene): FloorplanAffordanceSession => ({
      affectedIds: [column.id],
      apply: () => {
        scene.upsert(draft)
        scene.delete(draft.id)
        scene.upsert(column, host.id)
      },
      canCommit: () => true,
    }),
    column.id,
  )
  session.apply(input)
  session.commit?.()
  expect(useScene.document.get(draft.id)).toBeUndefined()
  expect(useScene.document.get(column.id)?.parentId).toBe(host.id)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('a session that only creates and deletes again has nothing to commit', () => {
  const draft = ColumnNode.parse({ id: 'column_plan_ephemeral' })
  const session = startFloorplanGesture(
    (scene): FloorplanAffordanceSession => ({
      affectedIds: [column.id],
      apply: () => {
        scene.upsert(draft)
        scene.delete(draft.id)
      },
      canCommit: () => true,
    }),
    column.id,
  )
  session.apply(input)
  expect(session.commit).toBeUndefined()
  session.cancel?.()
})

describe('someone else edits what a plan session holds', () => {
  const theirs = (write: (tx: DocumentTx) => void) =>
    useScene.document.transact({ origin: 'host', history: 'ignore' }, write)
  const drag = (onRehung?: () => void) => {
    const session = startFloorplanGesture(
      (scene): FloorplanAffordanceSession => ({
        affectedIds: [column.id],
        apply: ({ planPoint }: typeof input) =>
          scene.update(column.id, { height: planPoint[0], width: column.width }),
        canCommit: () => true,
      }),
      column.id,
      onRehung,
    )
    session.apply(input)
    return session
  }
  const shown = () => useLiveNodeOverrides.getState().get(column.id)

  test('its preview comes back with only what the session changes', async () => {
    const session = drag()
    theirs((tx) => tx.updateNode(column.id, { width: 0.8 }))
    expect(shown()).toBeUndefined()
    await Promise.resolve()
    expect(shown()).toEqual({ height: 6 })
    session.commit!()
    expect(session.refused).toBe(false)
    expect(useScene.document.get(column.id)).toMatchObject({ height: 6, width: 0.8 })
  })

  test('the value they changed too is theirs', () => {
    const session = drag()
    theirs((tx) => tx.updateNode(column.id, { height: 9 }))
    session.commit!()
    expect(session.refused).toBe(true)
    expect(useScene.document.get(column.id)).toMatchObject({ height: 9 })
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('so it is where the session stages its write only at the release', () => {
    const session = startFloorplanGesture(
      (scene): FloorplanAffordanceSession => ({
        affectedIds: [column.id],
        apply: () => {},
        canCommit: () => true,
        commit: () => scene.update(column.id, { height: 6 }),
      }),
      column.id,
    )
    session.apply(input)
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(column.id, { height: 5 }),
    )
    session.commit?.()
    expect(session.refused).toBe(true)
    expect(useScene.document.get(column.id)).toMatchObject({ height: 5 })
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('hung elsewhere it is let go of; deleted, it was already', () => {
    const other = ColumnNode.parse({ id: 'column_plan_beside' })
    useScene.getState().createNode(other)
    let rehung = 0
    const session = drag(() => rehung++)
    theirs((tx) => tx.reparentNode(column.id, other.id))
    expect(session.refused).toBe(true)
    expect(rehung).toBe(1)
    expect(shown()).toBeUndefined()
    drag(() => rehung++)
    theirs((tx) => tx.deleteNode(column.id))
    expect(rehung).toBe(1)
  })
})

test.each(['another key', 'the same key'])(
  '%s of one record set by someone else meanwhile',
  (which) => {
    const box = (width: number, depth: number) =>
      ({ metadata: { box: { width, depth } } }) as Partial<AnyNode>
    useScene.getState().updateNode(column.id, box(1, 1))
    clearSceneHistory()
    const session = startFloorplanGesture(
      (scene): FloorplanAffordanceSession => ({
        affectedIds: [column.id],
        apply: () => scene.update(column.id, box(2, 1)),
        canCommit: () => true,
      }),
      column.id,
    )
    session.apply(input)
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(column.id, which === 'another key' ? box(1, 4) : box(3, 1)),
    )
    session.commit!()
    expect(session.refused).toBe(which === 'the same key')
    expect(useScene.document.get(column.id)).toMatchObject(
      which === 'another key' ? box(2, 4) : box(3, 1),
    )
    expect(useScene.temporal.getState().pastStates).toHaveLength(which === 'another key' ? 1 : 0)
  },
)
