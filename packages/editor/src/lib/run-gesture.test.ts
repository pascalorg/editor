import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ColumnNode, clearSceneHistory, type EditGesture, useScene } from '@pascal-app/core'
import { cancelGestures, hasLiveGestures } from './gesture-lifecycle'
import { runGesture } from './run-gesture'

const column = ColumnNode.parse({ id: 'column_uniform', height: 3 })
beforeEach(() => {
  useScene.getState().setScene({ [column.id]: column }, [column.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
})
afterEach(() => cancelGestures('unmount'))

for (const kind of ['point', 'extent', 'angle', 'action'] as const) {
  test(`${kind}: preview is transient, release is one undo step, cancel restores authored state`, () => {
    const field =
      kind === 'point'
        ? 'position'
        : kind === 'extent'
          ? 'height'
          : kind === 'angle'
            ? 'rotation'
            : 'name'
    const value =
      kind === 'point' ? [4, 0, 2] : kind === 'extent' ? 7 : kind === 'angle' ? 1 : 'Edited'
    const patch = { [field]: value }
    let pending = patch
    const edit: EditGesture<typeof patch> = {
      begin: () => {},
      preview: (input) => {
        pending = input
        return kind === 'point'
          ? { transforms: { [column.id]: { position: [4, 0, 2], rotation: 0 } } }
          : { overrides: { [column.id]: input } }
      },
      commit: (tx) => tx.updateNode(column.id, pending),
      cancel: () => {},
    }
    const original = useScene.document.get(column.id)
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    const cancelled = runGesture(edit, { kind })
    cancelled.preview(patch)
    cancelled.preview(patch)
    expect(writes).toBe(0)
    expect(useScene.document.get(column.id)).toBe(original)
    cancelled.cancel()
    expect(useScene.document.get(column.id)).toBe(original)
    expect([...useScene.document.transient.entries()]).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    const committed = runGesture(edit, { kind })
    committed.preview(patch)
    committed.commit()
    expect(useScene.document.get(column.id)).toMatchObject(patch)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.document.get(column.id)).toEqual(original)
    stop()
  })
}

test('one transaction can create, reparent, delete and update; a throw rolls it all back', () => {
  const child = ColumnNode.parse({ id: 'column_created' })
  const other = ColumnNode.parse({ id: 'column_deleted' })
  useScene.getState().createNode(other)
  clearSceneHistory()
  const before = useScene.document.snapshot()
  const edit: EditGesture<void> = {
    begin: () => {},
    preview: () => ({}),
    cancel: () => {},
    commit: (tx) => {
      tx.createNode(child)
      tx.reparentNode(child.id, column.id)
      tx.updateNode(column.id, { height: 8 })
      tx.deleteNode(other.id)
    },
  }
  let [commits, ends] = [0, 0]
  const stop = useScene.document.subscribe(() => commits++)
  const failed = runGesture(
    {
      ...edit,
      commit: (tx) => {
        edit.commit(tx)
        throw new Error('abort')
      },
    },
    { kind: 'composite', onEnd: () => ends++ },
  )
  expect(() => failed.commit()).toThrow('abort')
  expect(ends).toBe(1)
  expect(useScene.document.snapshot()).toEqual(before)
  expect(commits).toBe(0)
  expect(hasLiveGestures()).toBe(false)
  runGesture(edit, { kind: 'composite' }).commit()
  expect(commits).toBe(1)
  expect(useScene.document.get(child.id)?.parentId).toBe(column.id)
  expect(useScene.document.get(other.id)).toBeUndefined()
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.snapshot().nodes).toEqual(before.nodes)
  stop()
})

test('an unrelated edit while previewing retains its own undo step', () => {
  const gesture = runGesture<void>(
    {
      begin: () => {},
      preview: () => ({ overrides: { [column.id]: { height: 6 } } }),
      commit: (tx) => tx.updateNode(column.id, { height: 6 }),
      cancel: () => {},
    },
    { kind: 'extent' },
  )
  gesture.preview()
  useScene.getState().updateNode(column.id, { name: 'Concurrent edit' })
  gesture.commit()
  expect(useScene.temporal.getState().pastStates).toHaveLength(2)
  useScene.temporal.getState().undo()
  expect(useScene.document.get(column.id)).toMatchObject({ height: 3, name: 'Concurrent edit' })
})

test('what comes back to where it was takes no undo step', () => {
  const before = useScene.document.get(column.id)
  const write = (data: Partial<ColumnNode>, removeFields?: string[]) =>
    runGesture<void>(
      {
        begin: () => {},
        preview: () => ({}),
        commit: (tx) => tx.updateNode(column.id, data, removeFields),
        cancel: () => {},
      },
      { kind: 'extent' },
    ).commit()
  write({ height: 0.1 + 2.9 + 1e-13, position: [1e-16, 0, 0] })
  expect(useScene.document.get(column.id)).toBe(before)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  write({ height: 3, position: [0.001, 0, 0] })
  expect(useScene.document.get(column.id)).toMatchObject({ height: 3, position: [0.001, 0, 0] })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})
