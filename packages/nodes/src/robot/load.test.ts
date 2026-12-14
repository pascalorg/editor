import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  configureRobotDescriptions,
  type RobotDescriptionLocation,
  subscribeRobotDescriptions,
} from './descriptions'
import { ROBOT_DESCRIPTION_MAX_BYTES } from './limits'
import { holdRobotDescription } from './load'

/**
 * The renderer and the inspector read a robot's description through one held load: resolved (the
 * host first), its URDF read only past the asset policy, parsed once and shared while held. What
 * nobody holds stops or is let go; a new host resolver starts again.
 */

const urdf = (name: string) =>
  `<robot name="${name}"><link name="base"><visual><geometry><box size="1 1 1"/></geometry></visual></link></robot>`

/** A microtask turn: a release lets go after the turn it was made in. */
const turn = () => new Promise<void>((resolve) => queueMicrotask(resolve))

afterEach(() => configureRobotDescriptions(null))

describe('holding a description', () => {
  test('a URDF URL the policy refuses is never fetched', async () => {
    const watched = spyOn(globalThis, 'fetch')
    try {
      configureRobotDescriptions(() => ({ format: 'urdf', url: 'file:///etc/robot.urdf' }))
      const hold = holdRobotDescription({ source: 'acme', id: 'arm', format: 'urdf' })
      await expect(hold.loaded).rejects.toThrow(/refused/)
      hold.release()
      expect(watched).not.toHaveBeenCalled()
    } finally {
      watched.mockRestore()
    }
  })

  test('an invalid reference from an unparsed scene is refused without asking the host or fetching', async () => {
    const watched = spyOn(globalThis, 'fetch')
    const asked: unknown[] = []
    configureRobotDescriptions((ref) => {
      asked.push(ref)
      return null
    })
    try {
      for (const reference of [
        { source: 'file', id: 'x', format: 'urdf', url: 'file:///etc/robot.urdf' },
        'sample-arm',
        null,
      ])
        await expect(holdRobotDescription(reference).loaded).rejects.toThrow()
      expect(asked).toEqual([])
      expect(watched).not.toHaveBeenCalled()
    } finally {
      watched.mockRestore()
    }
  })

  test('one load per reference whatever the order of its fields; a new host resolver loads it again', async () => {
    let answers = 0
    configureRobotDescriptions(() => {
      answers++
      return { format: 'urdf', text: urdf('first') }
    })
    const a = holdRobotDescription({
      source: 'acme',
      id: 'arm',
      format: 'urdf',
      url: 'https://cdn.example.com/arm.urdf',
      packages: { b: 'https://cdn.example.com/b', a: 'https://cdn.example.com/a' },
    })
    const b = holdRobotDescription({
      packages: { a: 'https://cdn.example.com/a', b: 'https://cdn.example.com/b' },
      url: 'https://cdn.example.com/arm.urdf',
      format: 'urdf',
      id: 'arm',
      source: 'acme',
    })
    expect(a.loaded).toBe(b.loaded)
    await a.loaded
    expect(answers).toBe(1)
    let heard = 0
    const unsubscribe = subscribeRobotDescriptions(() => heard++)
    configureRobotDescriptions(() => ({ format: 'urdf', text: urdf('second') }))
    unsubscribe()
    expect(heard).toBe(1)
    const again = holdRobotDescription({ source: 'acme', id: 'arm', format: 'urdf' })
    expect((await again.loaded).description.name).toBe('second')
    for (const hold of [a, b, again]) hold.release()
  })

  test('a failed load is forgotten, so the next hold tries again', async () => {
    let answers = 0
    configureRobotDescriptions(() => {
      answers++
      return answers === 1
        ? { format: 'urdf', text: '<robot' }
        : { format: 'urdf', text: urdf('ok') }
    })
    const ref = { source: 'acme', id: 'flaky', format: 'urdf' } as const
    const first = holdRobotDescription(ref)
    await expect(first.loaded).rejects.toThrow(/well-formed/)
    first.release()
    expect((await holdRobotDescription(ref).loaded).description.name).toBe('ok')
  })

  test('a few descriptions nobody holds are kept; past them the oldest is let go, never a held one', async () => {
    const asked: string[] = []
    configureRobotDescriptions((ref) => {
      asked.push(ref.id)
      return { format: 'urdf', text: urdf(ref.id) }
    })
    const ref = (id: string) => ({ source: 'acme', id, format: 'urdf' })
    const kept = holdRobotDescription(ref('kept'))
    await kept.loaded
    for (let index = 0; index < 12; index++) {
      const hold = holdRobotDescription(ref(`r${index}`))
      await hold.loaded
      hold.release()
      await turn()
    }
    asked.length = 0
    await holdRobotDescription(ref('r11')).loaded
    await holdRobotDescription(ref('kept')).loaded
    expect(asked).toEqual([])
    await holdRobotDescription(ref('r0')).loaded
    expect(asked).toEqual(['r0'])
    kept.release()
  })

  test('letting go of a load under way aborts its read; taking hold again in the same turn keeps it', async () => {
    let aborted!: () => void
    const stopped = new Promise<void>((resolve) => (aborted = resolve))
    let asked!: () => void
    const requested = new Promise<void>((resolve) => (asked = resolve))
    const requests: string[] = []
    const watched = spyOn(globalThis, 'fetch').mockImplementation(((
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      requests.push(String(input))
      asked()
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => {
          aborted()
          reject(init.signal?.reason)
        }),
      )
    }) as typeof fetch)
    try {
      configureRobotDescriptions(
        (): RobotDescriptionLocation => ({ format: 'urdf', url: 'https://cdn.example.com/a.urdf' }),
      )
      const ref = { source: 'acme', id: 'slow', format: 'urdf' }
      const first = holdRobotDescription(ref)
      first.loaded.catch(() => {})
      first.release()
      const remount = holdRobotDescription(ref)
      expect(remount.loaded).toBe(first.loaded)
      await requested
      remount.release()
      await stopped
      await expect(first.loaded).rejects.toBeDefined()
      expect(requests).toEqual(['https://cdn.example.com/a.urdf'])
    } finally {
      watched.mockRestore()
    }
  })

  test('a description past its size limit is refused, handed inline or read', async () => {
    const huge = `<robot name="huge">${' '.repeat(ROBOT_DESCRIPTION_MAX_BYTES)}</robot>`
    configureRobotDescriptions(() => ({ format: 'urdf', text: huge }))
    const inline = holdRobotDescription({ source: 'acme', id: 'inline', format: 'urdf' })
    await expect(inline.loaded).rejects.toThrow(/larger than 4 MB/)
    inline.release()

    let cancelled = false
    const chunk = new Uint8Array(64 * 1024).fill(32)
    const watched = spyOn(globalThis, 'fetch').mockImplementation(
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => controller.enqueue(chunk),
            cancel: () => {
              cancelled = true
            },
          }),
        )) as unknown as typeof fetch,
    )
    try {
      configureRobotDescriptions(() => ({ format: 'urdf', url: 'https://cdn.example.com/a.urdf' }))
      const read = holdRobotDescription({ source: 'acme', id: 'endless', format: 'urdf' })
      await expect(read.loaded).rejects.toThrow(/larger than 4 MB/)
      read.release()
      expect(cancelled).toBe(true)
    } finally {
      watched.mockRestore()
    }
  })
})
