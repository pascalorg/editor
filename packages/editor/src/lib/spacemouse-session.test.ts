import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Box3, Matrix4, Vector3 } from 'three'
import type { SpaceMouseMotion } from './spacemouse-motion'
import { openSpaceMouseSession, type SpaceMouseStatus } from './spacemouse-session'

const TOPIC = '3dconnexion:3dcontroller/42'
const original = {
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  window: globalThis.window,
  document: globalThis.document,
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** The driver's side of the connection. */
class FakeDriver {
  static last: FakeDriver | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  sent: unknown[][] = []

  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeDriver.last = this
  }
  say(message: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
  send(data: string) {
    const message = JSON.parse(data) as unknown[]
    this.sent.push(message)
    if (message[0] !== 2) return
    const created = message[3] === '3dconnexion:3dmouse' ? { connexion: 'c' } : { instance: 42 }
    const result = message[2] === '3dx_rpc:create' ? created : {}
    queueMicrotask(() => this.say([3, message[1], result]))
  }
  close() {
    this.onclose?.()
  }
  ask(property: string) {
    this.say([8, TOPIC, [2, `read ${property}`, 'self:read', '', property]])
    return this.sent.at(-1)
  }
  write(property: string, value: unknown) {
    this.say([8, TOPIC, [2, `write ${property}`, 'self:update', '', property, value]])
  }
  focusClaims() {
    return this.sent
      .map((message) => message[4] as { focus?: boolean } | undefined)
      .filter((update) => update?.focus !== undefined)
      .map((update) => update?.focus)
  }
}

let page: EventTarget
let focused: boolean
let driverRuns: boolean

beforeEach(() => {
  FakeDriver.last = null
  page = new EventTarget()
  focused = true
  driverRuns = true
  Object.assign(globalThis, {
    window: page,
    document: { hasFocus: () => focused },
    WebSocket: FakeDriver,
    fetch: async () => {
      if (!driverRuns) throw new TypeError('refused')
      return { json: async () => ({ port: 8182 }) }
    },
  })
})
afterEach(() => {
  Object.assign(globalThis, original)
})

async function connect(kind: 'perspective' | 'plan' = 'perspective') {
  const log: string[] = []
  const motions: SpaceMouseMotion[] = []
  const statuses: SpaceMouseStatus[] = []
  const close = openSpaceMouseSession(
    {
      read: () => ({
        kind,
        camera: new Matrix4().setPosition(1, 2, 20),
        distance: 10,
        viewWidth: 8,
        aspect: 2,
        bounds: () => new Box3(new Vector3(-1, 0, -1), new Vector3(1, 3, 1)),
      }),
      begin: () => log.push('begin'),
      move: (motion) => motions.push(motion),
      end: () => log.push('end'),
    },
    (status) => statuses.push(status),
  )
  await flush()
  FakeDriver.last?.say([0, 'session', 1, 'driver'])
  await flush()
  await flush()
  return { close, log, motions, statuses }
}

test('answers the driver with the view it shows', async () => {
  const { statuses } = await connect()
  const driver = FakeDriver.last!
  expect(driver.url).toBe('wss://127.51.68.120:8182')
  expect(statuses).toEqual(['connecting', 'connected'])
  expect(driver.ask('view.affine')).toEqual([
    3,
    'read view.affine',
    [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 20, 0, 0, 0, 1],
  ])
  expect(driver.ask('hit.lookat')).toEqual([3, 'read hit.lookat', [1, 2, 10]])
  expect(driver.ask('view.extents')?.[2]).toEqual([-4, -2, -1000, 4, 2, 1000])
  expect(driver.ask('model.extents')?.[2]).toEqual([-1, 0, -1, 1, 3, 1])
  expect(driver.ask('nonsense')?.[0]).toBe(4)
})

test('the plan may not be turned', async () => {
  await connect('plan')
  expect(FakeDriver.last!.ask('view.rotatable')?.[2]).toBe(false)
  expect(FakeDriver.last!.ask('view.perspective')?.[2]).toBe(false)
})

test('moves the view by what changed between the writes', async () => {
  const { log, motions } = await connect()
  const driver = FakeDriver.last!
  driver.ask('view.affine')
  driver.ask('view.extents')
  driver.write('motion', true)
  driver.write('view.affine', [1, 0, 0, 1.5, 0, 1, 0, 2, 0, 0, 1, 20, 0, 0, 0, 1])
  driver.write('view.affine', [1, 0, 0, 1.5, 0, 1, 0, 2, 0, 0, 1, 19, 0, 0, 0, 1])
  driver.write('view.extents', [-2, -1, -1000, 2, 1, 1000])
  driver.write('view.affine', 'garbage')
  driver.write('motion', false)
  expect(log).toEqual(['begin', 'end'])
  expect(motions.map((m) => [m.right, m.forward, m.widthFactor])).toEqual([
    [0.5, 0, 1],
    [0, 1, 1],
    [0, 0, 0.5],
  ])
})

test('gives the cap up while another window is in front', async () => {
  await connect()
  focused = false
  page.dispatchEvent(new Event('blur'))
  focused = true
  page.dispatchEvent(new Event('focus'))
  expect(FakeDriver.last!.focusClaims()).toEqual([true, false, true])
})

test('ends a move the connection cut short, and reconnects on return', async () => {
  const { log, statuses } = await connect()
  const first = FakeDriver.last!
  first.write('motion', true)
  first.close()
  expect(log).toEqual(['begin', 'end'])
  expect(statuses.at(-1)).toBe('unavailable')
  page.dispatchEvent(new Event('focus'))
  await flush()
  expect(FakeDriver.last).not.toBe(first)
})

test('says so when no driver answers', async () => {
  driverRuns = false
  const { statuses } = await connect()
  expect(statuses).toEqual(['connecting', 'unavailable'])
})

test('stays closed once closed', async () => {
  const { close, statuses } = await connect()
  const first = FakeDriver.last
  close()
  page.dispatchEvent(new Event('focus'))
  await flush()
  expect(FakeDriver.last).toBe(first)
  expect(statuses).toEqual(['connecting', 'connected'])
})
