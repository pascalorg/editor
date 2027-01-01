import { expect, mock, spyOn, test } from 'bun:test'
import * as backgroundPipelines from '../background-pipelines'
import { RoomCapturePipelines } from './room-capture-pipelines'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** Runs `check` with draws that lack the pipeline builds in `lacking`, one per draw. */
async function withDraws(
  check: (lacking: (Promise<void> | null)[], pipelines: RoomCapturePipelines) => Promise<void>,
) {
  const lacking: (Promise<void> | null)[] = []
  const draw = spyOn(backgroundPipelines, 'drawWithPipelines').mockImplementation(
    (_renderer, render) => {
      render()
      return lacking.shift() ?? null
    },
  )
  try {
    await check(lacking, new RoomCapturePipelines())
  } finally {
    draw.mockRestore()
  }
}

test('a pass that lacked pipelines is drawn again once all of them are built', () =>
  withDraws(async (lacking, pipelines) => {
    const wall = Promise.withResolvers<void>()
    const lamp = Promise.withResolvers<void>()
    const render = mock(() => {})
    lacking.push(wall.promise, null, lamp.promise)
    pipelines.begin()
    for (let slice = 0; slice < 3; slice++) pipelines.draw({}, render)
    expect(render).toHaveBeenCalledTimes(3)
    // The pass goes on over its missing objects, so one pass asks for every pipeline.
    expect(pipelines.building).toBe(false)
    pipelines.finish()
    expect([pipelines.incomplete, pipelines.building]).toEqual([true, true])
    wall.resolve()
    await flush()
    expect(pipelines.building).toBe(true)
    lamp.resolve()
    await flush()
    expect([pipelines.incomplete, pipelines.building]).toEqual([true, false])

    pipelines.begin()
    pipelines.draw({}, render)
    pipelines.finish()
    expect([pipelines.incomplete, pipelines.building]).toEqual([false, false])
  }))

test('a pipeline that cannot be built costs one more pass, not an endless capture', () =>
  withDraws(async (lacking, pipelines) => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const broken = Promise.reject(new Error('1 render pipeline could not be built'))
      lacking.push(broken)
      pipelines.begin()
      pipelines.draw({}, () => {})
      pipelines.finish()
      await flush()
      expect([pipelines.incomplete, pipelines.building]).toEqual([true, false])

      lacking.push(Promise.reject(new Error('1 render pipeline could not be built')))
      pipelines.begin()
      pipelines.draw({}, () => {})
      pipelines.finish()
      await flush()
      expect([pipelines.incomplete, pipelines.building]).toEqual([false, false])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  }))

test('an abandoned pass neither waits for its pipelines nor ends the wait of the next', () =>
  withDraws(async (lacking, pipelines) => {
    const old = Promise.withResolvers<void>()
    const next = Promise.withResolvers<void>()
    lacking.push(old.promise)
    pipelines.begin()
    pipelines.draw({}, () => {})
    pipelines.finish()
    pipelines.reset()
    expect([pipelines.incomplete, pipelines.building]).toEqual([false, false])

    lacking.push(next.promise)
    pipelines.begin()
    pipelines.draw({}, () => {})
    pipelines.finish()
    old.resolve()
    await flush()
    expect(pipelines.building).toBe(true)
    next.resolve()
    await flush()
    expect(pipelines.building).toBe(false)
  }))
