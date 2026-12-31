import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { ColumnNode, clearSceneHistory, type EditGesture, useScene } from '@pascal-app/core'
import useFloorplanMode from '../store/use-floorplan-mode'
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

describe('someone else edits what is in hand', () => {
  const now = () => useScene.document.get(column.id) as ColumnNode
  const theirs = (data: Partial<ColumnNode>) =>
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(column.id, data),
    )
  const shown = () => useScene.document.transient.proposed().overrides?.[column.id]
  const steps = () => useScene.temporal.getState().pastStates.length
  const frame = () => new Promise((resolve) => setTimeout(resolve, 40))
  let plans = 0
  let said = 0
  let stopHearing: () => void
  beforeEach(() => {
    said = 0
    stopHearing = useFloorplanMode.subscribe(({ notice }, was) => {
      if (notice && notice !== was.notice) said++
    })
  })
  afterEach(() => {
    stopHearing()
    useFloorplanMode.getState().dismissNotice()
  })
  /** Writes `height` as `as` gives it for the column as it stands. */
  const hold = (
    options: Partial<Parameters<typeof runGesture>[1]> = {},
    as = (height: number): Partial<ColumnNode> => ({ height }),
  ) => {
    plans = 0
    let patch: Partial<ColumnNode> = {}
    return runGesture<number>(
      {
        begin: () => {},
        preview: (height) => {
          plans++
          patch = as(height)
          return { overrides: { [column.id]: patch } }
        },
        commit: (tx) => tx.updateNode(column.id, patch),
        cancel: () => {},
      },
      { kind: 'extent', ...options },
    )
  }

  test('what it shows comes back by itself, planned from their edit', async () => {
    const gesture = hold({}, (height) => ({ height, name: `${now().width}` }))
    gesture.preview(6)
    theirs({ width: 0.7 })
    expect(shown()).toBeUndefined()
    await Promise.resolve()
    expect(shown()).toEqual({ height: 6, name: '0.7' })
    gesture.commit()
    expect(now()).toMatchObject({ height: 6, width: 0.7, name: '0.7' })
    expect(steps()).toBe(1)
  })

  test('a burst is planned from once, whatever the frames do', async () => {
    const gesture = hold()
    gesture.preview(6)
    for (let i = 1; i <= 20; i++) theirs({ width: i / 10 })
    await Promise.resolve()
    expect(plans).toBe(2)
    expect(shown()).toEqual({ height: 6 })
    theirs({ width: 0.7 })
    await Promise.resolve()
    expect(plans).toBe(3)
  })

  test('one that touches nothing shown plans nothing', async () => {
    const other = ColumnNode.parse({ id: 'column_beside' })
    useScene.getState().createNode(other)
    const gesture = hold()
    gesture.preview(6)
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(other.id, { height: 1 }),
    )
    await Promise.resolve()
    expect(plans).toBe(1)
  })

  test('let go before it came back, it is planned again first', () => {
    const gesture = hold({}, (height) => ({ height, name: `${now().width}` }))
    gesture.preview(6)
    theirs({ width: 0.7 })
    gesture.commit()
    expect(plans).toBe(2)
    expect(now()).toMatchObject({ height: 6, width: 0.7, name: '0.7' })
  })

  test('once it ended nothing comes back, however it ended', async () => {
    for (const end of ['cancel', 'end', 'commit'] as const) {
      const gesture = hold()
      gesture.preview(6)
      theirs({ width: Math.random() + 0.1 })
      gesture[end]()
      const planned = plans
      theirs({ width: Math.random() + 0.1 })
      await frame()
      expect(plans).toBe(planned)
      expect([...useScene.document.transient.entries()]).toHaveLength(0)
      theirs({ height: 3 })
    }
  })

  test.each(['by itself', 'at the release'])(
    'one that can no longer be planned ends %s: nothing is written, and that is said',
    async (when) => {
      const warned = spyOn(console, 'warn').mockImplementation(() => {})
      let broken = false
      const ends: unknown[] = []
      const gesture = hold({ onEnd: (reason) => ends.push(reason) }, (height) => {
        if (broken) throw new Error('no such place')
        return { height }
      })
      gesture.preview(6)
      broken = true
      theirs({ width: 0.7 })
      if (when === 'by itself') await Promise.resolve()
      gesture.commit()
      expect(now()).toMatchObject({ height: 3, width: 0.7 })
      expect(steps()).toBe(0)
      expect(said).toBe(1)
      expect(ends).toHaveLength(1)
      expect(warned).toHaveBeenCalledWith('[gesture] refused', expect.any(Error))
      expect(hasLiveGestures()).toBe(false)
      expect([...useScene.document.transient.entries()]).toHaveLength(0)
      warned.mockRestore()
    },
  )

  test('Escape while it is being shown again leaves nothing on the screen', async () => {
    const gesture = hold({}, (height) => {
      if (plans > 1) gesture.cancel()
      return { height }
    })
    gesture.preview(6)
    theirs({ width: 0.7 })
    await Promise.resolve()
    expect(hasLiveGestures()).toBe(false)
    expect([...useScene.document.transient.entries()]).toHaveLength(0)
  })

  test('of two hands on it, the later one is seen', async () => {
    const first = hold()
    first.preview(6)
    theirs({ width: 0.7 })
    const second = hold()
    second.preview(4)
    await Promise.resolve()
    expect(shown()).toEqual({ height: 4 })
    second.cancel()
    first.cancel()
  })

  test('a hand that goes on after a later one began is seen again', async () => {
    let second: ReturnType<typeof hold> | null = null
    const first = hold({}, (height) => {
      if (plans > 1 && !second) {
        second = hold()
        second.preview(4)
      }
      return { height }
    })
    first.preview(6)
    theirs({ width: 0.7 })
    await Promise.resolve()
    expect(shown()).toEqual({ height: 4 })
    for (const height of [7, 8]) {
      first.preview(height)
      expect(shown()).toEqual({ height })
    }
    second!.cancel()
    first.cancel()
  })

  test('a preview without a hand, put there since, is not covered by itself', async () => {
    const gesture = hold()
    gesture.preview(6)
    theirs({ width: 0.7 })
    useScene.document.transient.publish('panel:1', { overrides: { [column.id]: { height: 4 } } })
    await Promise.resolve()
    expect(shown()).toEqual({ height: 4 })
    gesture.cancel()
    useScene.document.transient.clear('panel:1')
  })

  test('another scene under it ends it, whatever its nodes are called', async () => {
    const gesture = hold({ holds: column.id })
    gesture.preview(6)
    useScene.getState().setScene({ [column.id]: { ...column, width: 0.9 } }, [column.id])
    await Promise.resolve()
    expect(gesture.active).toBe(false)
    gesture.commit()
    expect(now()).toMatchObject({ height: 3, width: 0.9 })
    expect([...useScene.document.transient.entries()]).toHaveLength(0)
  })

  test.each(['another scene', 'another hand'])(
    '%s begun while it is being shown again is what stands',
    async (what) => {
      let begun: ReturnType<typeof hold> | null = null
      const gesture = hold({}, (height) => {
        if (plans > 1 && !begun) {
          if (what === 'another scene')
            useScene.getState().setScene({ [column.id]: { ...column, width: 0.9 } }, [column.id])
          begun = hold()
          begun.preview(4)
        }
        return { height }
      })
      gesture.preview(6)
      theirs({ width: 0.7 })
      await Promise.resolve()
      expect(shown()).toEqual({ height: 4 })
      expect(gesture.active).toBe(what === 'another hand')
      begun!.cancel()
      if (what === 'another hand') return
      gesture.commit()
      expect(now()).toMatchObject({ height: 3, width: 0.9 })
      expect(steps()).toBe(0)
    },
  )

  test('hung elsewhere, what it holds is let go, and that is said', () => {
    const other = ColumnNode.parse({ id: 'column_beside' })
    useScene.getState().createNode(other)
    const ends: unknown[] = []
    const gesture = hold({ holds: column.id, onEnd: (reason) => ends.push(reason) })
    gesture.preview(6)
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.reparentNode(column.id, other.id),
    )
    expect(gesture.active).toBe(false)
    expect(ends).toEqual(['stale'])
    expect(said).toBe(1)
  })
})
