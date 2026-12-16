import { describe, expect, test } from 'bun:test'
import {
  conflictVersionOf,
  createPendingSave,
  createSaveConflictTracker,
  createWriteQueue,
  reloadEditor,
  sendRename,
} from './save-conflict'

// The editor loaded v10 and its autosave went out at v10; an agent wrote v11 and another tab v12.
const loaded = 10
const show = (tracker: ReturnType<typeof createSaveConflictTracker>, version: number) =>
  tracker.applyGraph(version, () => {})

describe('a feed event before the refused save', () => {
  test('of the version that won: the editor already shows it, so no prompt', () => {
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 12)
    tracker.refused(12)
    expect(tracker.open).toBe(false)
  })

  test('of an intermediate version: the editor is still behind, so the prompt shows', () => {
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 11)
    tracker.refused(12)
    expect(tracker.open).toBe(true)
  })
})

describe('a feed event after the refused save', () => {
  test('an intermediate graph keeps the prompt; the version that won closes it', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.refused(12)
    expect(tracker.open).toBe(true)
    show(tracker, 11)
    expect(tracker.open).toBe(true)
    show(tracker, 12)
    expect(tracker.open).toBe(false)
  })

  test('two refusals, in either order, need the newer version shown', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.refused(14)
    tracker.refused(12)
    show(tracker, 12)
    expect(tracker.open).toBe(true)
    show(tracker, 14)
    expect(tracker.open).toBe(false)
  })
})

test('when the server does not say which version won, the prompt shows and the feed cannot close it', () => {
  const tracker = createSaveConflictTracker(loaded)
  show(tracker, 12)
  tracker.refused(undefined)
  expect(tracker.open).toBe(true)
  tracker.refused(13)
  show(tracker, 1000)
  expect(tracker.open).toBe(true)
  tracker.dismissed()
  expect(tracker.open).toBe(false)
})

test('a graph that fails to apply does not count as shown', () => {
  const tracker = createSaveConflictTracker(loaded)
  const failure = new Error('saved by a newer version')
  const result = tracker.applyGraph(12, () => {
    throw failure
  })
  expect(result).toEqual({ ok: false, error: failure })
  // Its version was never on screen: a save refused at it still raises the prompt...
  tracker.refused(12)
  expect(tracker.open).toBe(true)
  // ...and a later failure does not close an open one.
  tracker.applyGraph(12, () => {
    throw failure
  })
  expect(tracker.open).toBe(true)
  expect(show(tracker, 12)).toEqual({ ok: true })
  expect(tracker.open).toBe(false)
})

test('the version the editor loaded counts as shown; nothing else does', () => {
  const tracker = createSaveConflictTracker(loaded)
  tracker.refused(10)
  expect(tracker.open).toBe(false)
  tracker.refused(11)
  expect(tracker.open).toBe(true)
})

describe('the version saves are sent against', () => {
  test('a rename response older than a graph already shown does not take it back', () => {
    // The rename made v11, but an agent's v12 reached the editor first.
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 12)
    tracker.stored(11)
    expect(tracker.saveVersion).toBe(12)
  })

  test('only moves forward, with what the server stored from this editor', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.stored(11)
    expect(tracker.saveVersion).toBe(11)
    tracker.stored(13)
    tracker.stored(12)
    expect(tracker.saveVersion).toBe(13)
  })

  test('moves to a graph once it applied, so a refusal it covers leaves saves at it', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.applyGraph(12, () => {
      throw new Error('saved by a newer version')
    })
    expect(tracker.saveVersion).toBe(10)
    show(tracker, 12)
    expect(tracker.saveVersion).toBe(12)
    tracker.refused(12)
    expect(tracker.open).toBe(false)
    expect(tracker.saveVersion).toBe(12)
  })

  test('a save or rename stored by this editor is not a graph shown', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.stored(11)
    tracker.refused(11)
    expect(tracker.open).toBe(true)
  })
})

describe('a rename', () => {
  const refusal = (currentVersion: number) =>
    new Response(JSON.stringify({ error: 'version_conflict', currentVersion }), { status: 409 })
  const renamed = (version: number) => new Response(JSON.stringify({ version }), { status: 200 })
  // A server that answers each send in turn and records the `If-Match` it was sent against.
  function server(tracker: ReturnType<typeof createSaveConflictTracker>, answers: Response[]) {
    const sentAt: number[] = []
    const send = async () => {
      sentAt.push(tracker.saveVersion)
      return answers.shift()!
    }
    return { send, sentAt }
  }

  const latest = () => true

  test('accepted at once is handed back as it is', async () => {
    const tracker = createSaveConflictTracker(loaded)
    const ok = renamed(11)
    const { send, sentAt } = server(tracker, [ok])
    expect(await sendRename(send, tracker, latest)).toBe(ok)
    expect(sentAt).toEqual([10])
  })

  test('refused by a write the editor already shows is sent again against it', async () => {
    const tracker = createSaveConflictTracker(loaded)
    const ok = renamed(13)
    const { send, sentAt } = server(tracker, [refusal(12), ok])
    // The agent's v12 reached the editor while the rename was in flight.
    const sending = sendRename(send, tracker, latest)
    show(tracker, 12)
    expect(await sending).toBe(ok)
    expect(sentAt).toEqual([10, 12])
    expect(tracker.open).toBe(false)
  })

  test('refused while the editor is behind raises the prompt and is not sent again', async () => {
    const tracker = createSaveConflictTracker(loaded)
    const { send, sentAt } = server(tracker, [refusal(12), renamed(13)])
    expect(await sendRename(send, tracker, latest)).toBe('refused')
    expect(sentAt).toEqual([10])
    expect(tracker.open).toBe(true)
  })

  test('refused again after the second send gives up without a prompt', async () => {
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 12)
    const { send, sentAt } = server(tracker, [refusal(12), refusal(12), renamed(13)])
    expect(await sendRename(send, tracker, latest)).toBe('raced')
    expect(sentAt).toEqual([12, 12])
    expect(tracker.open).toBe(false)
  })
})

describe('the name saves send', () => {
  test('follows the order the server stored renames in, not the order they were sent in', () => {
    const tracker = createSaveConflictTracker(loaded, 'House')
    // "Villa" was sent first and stored at v11, "Cottage" at v12; v12's answer came first.
    tracker.stored(12, 'Cottage')
    tracker.stored(11, 'Villa')
    expect(tracker.name).toBe('Cottage')
  })

  test('a rename that succeeded is kept when a newer one failed', () => {
    const tracker = createSaveConflictTracker(loaded, 'House')
    // "Cottage" was refused; "Villa", sent before it, lands late.
    tracker.stored(11, 'Villa')
    expect(tracker.name).toBe('Villa')
    expect(tracker.saveVersion).toBe(11)
  })

  test('saves and graphs shown leave it as it is', () => {
    const tracker = createSaveConflictTracker(loaded, 'House')
    tracker.stored(11)
    show(tracker, 12)
    expect(tracker.name).toBe('House')
    // A rename stored before a graph that was shown still counts: names only follow renames.
    tracker.stored(11, 'Villa')
    expect(tracker.name).toBe('Villa')
  })
})

test('a rename is not sent again once a newer one has started', async () => {
  const tracker = createSaveConflictTracker(loaded)
  show(tracker, 12)
  const sentAt: number[] = []
  const answers = [
    new Response(JSON.stringify({ error: 'version_conflict', currentVersion: 12 }), {
      status: 409,
    }),
    new Response(JSON.stringify({ version: 13 }), { status: 200 }),
  ]
  const send = async () => {
    sentAt.push(tracker.saveVersion)
    return answers.shift()!
  }
  let renames = 1
  const sending = sendRename(send, tracker, () => renames === 1)
  renames = 2
  expect(await sending).toBe('superseded')
  expect(sentAt).toEqual([12])
})

describe('Reload', () => {
  test('is a full page load', () => {
    let reloads = 0
    reloadEditor({ reload: () => void reloads++ })
    expect(reloads).toBe(1)
  })

  test('after it, the editor starts at the version that won, with no prompt', () => {
    const tracker = createSaveConflictTracker(12)
    expect(tracker.open).toBe(false)
    tracker.refused(12)
    expect(tracker.open).toBe(false)
  })
})

test('the version a 409 reports is read only when it is a plain version number', () => {
  expect(conflictVersionOf({ error: 'version_conflict', currentVersion: 12 })).toBe(12)
  expect(conflictVersionOf({ error: 'version_conflict', currentVersion: 0 })).toBe(0)
  expect(conflictVersionOf({ error: 'version_conflict' })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: '12' })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: -1 })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: 1.5 })).toBeUndefined()
  expect(conflictVersionOf(null)).toBeUndefined()
})

test("the editor's own save and rename go one at a time, so neither is refused by the other", async () => {
  const tracker = createSaveConflictTracker(10, 'House')
  const queue = createWriteQueue()
  let serverVersion = 10
  const sent: number[] = []
  // A stand-in server: refuses a write made against an old version, like the scene API.
  const write = async (stored?: string) => {
    sent.push(tracker.saveVersion)
    await Promise.resolve()
    if (tracker.saveVersion !== serverVersion) return tracker.refused(serverVersion)
    serverVersion++
    tracker.stored(serverVersion, stored)
    return true
  }
  // An autosave, then a rename started while it is in flight.
  const save = queue(() => write())
  const rename = queue(() => write('Villa'))
  expect(await Promise.all([save, rename])).toEqual([true, true])
  expect(sent).toEqual([10, 11])
  expect(tracker.open).toBe(false)
  expect(tracker.name).toBe('Villa')
})

test('a write that fails does not hold up the next one', async () => {
  const queue = createWriteQueue()
  const order: string[] = []
  const failed = queue(async () => {
    order.push('first')
    throw new Error('offline')
  })
  const next = queue(async () => {
    order.push('second')
    return 'ok'
  })
  await expect(failed).rejects.toThrow('offline')
  expect(await next).toBe('ok')
  expect(order).toEqual(['first', 'second'])
})

test('queued saves send the newest graph once; a live graph drops the one it replaced', async () => {
  const queue = createWriteQueue()
  const pending = createPendingSave<string>()
  const sent: string[] = []
  let release: () => void = () => {}
  const running = new Promise<void>((resolve) => {
    release = resolve
  })
  const save = (graph: string) => {
    pending.offer(graph)
    return queue(async () => {
      const newest = pending.take()
      if (!newest) return
      sent.push(newest)
      if (newest === 'first') await running
    })
  }
  const first = save('first')
  await Promise.resolve()
  await Promise.resolve()
  expect(sent).toEqual(['first'])
  // Two edits while the first save is on the wire: the newest is sent, once.
  const second = save('second')
  const third = save('third')
  release()
  await Promise.all([first, second, third])
  expect(sent).toEqual(['first', 'third'])

  // An edit waiting when a live graph replaces the scene is not sent; one made after it is.
  pending.offer('before the live graph')
  pending.drop()
  await save('after the live graph')
  expect(sent).toEqual(['first', 'third', 'after the live graph'])
})

test('the unload flush claims the newest graph, so nothing queued sends an older one after it', async () => {
  const queue = createWriteQueue()
  const pending = createPendingSave<string>()
  const sent: string[] = []
  let release: () => void = () => {}
  const running = new Promise<void>((resolve) => {
    release = resolve
  })
  pending.offer('in flight')
  const inFlight = queue(async () => {
    sent.push(pending.take()!)
    await running
  })
  await Promise.resolve()
  pending.offer('queued edit')
  const queued = queue(async () => {
    const newest = pending.take()
    if (newest) sent.push(newest)
  })
  // Leaving: the flush sends the latest graph (which includes the queued edit) at once.
  pending.take()
  sent.push('flush: latest')
  release()
  await Promise.all([inFlight, queued])
  expect(sent).toEqual(['in flight', 'flush: latest'])
})
