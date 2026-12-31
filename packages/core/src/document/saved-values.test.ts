import { expect, test } from 'bun:test'
import useScene from '../store/use-scene'
import { areSavedValuesEqual as equal } from '../utils/semantic-equal'
import { copyLoadValue, own, ownFields, ownSaved } from './values'

test('the document holds a value that equals what saving it gives back', () => {
  const written = {
    host: undefined,
    rotation: [-0, 1, -0],
    metadata: { source: undefined, turn: -0, rows: [{ note: undefined, at: 2 }] },
  }
  const saved = JSON.parse(JSON.stringify(written))
  expect(equal(ownSaved(written), saved)).toBe(true)
  const load = copyLoadValue(written)
  let step = load.next()
  while (!step.done) step = load.next()
  expect(equal(step.value, saved)).toBe(true)
  // A preview keeps them: there they clear what it shows.
  expect(own(written)).toStrictEqual(written)
  // Values that cannot be cloned take another way in.
  const { call: _, ...rest } = ownSaved({ ...written, call: () => {} })
  expect(equal(rest, saved)).toBe(true)
  expect(written.metadata).toHaveProperty('source')
})

test('a write keeps the empty field that removes one, on both ways in', () => {
  for (const extra of [{}, { metadata: { note: undefined } }]) {
    const fields = ownFields({ ...extra, host: undefined, at: [0, 1], turn: 0 } as never)
    expect(Object.hasOwn(fields, 'host')).toBe(true)
    expect(fields).toStrictEqual({
      ...('metadata' in extra ? { metadata: {} } : {}),
      host: undefined,
      at: [0, 1],
      turn: 0,
    })
  }
})

test('what a newer version left aside is kept as saving gives it back', () => {
  const { quarantine: before } = useScene.getState()
  const quarantine = { nodes: { future_1: { id: 'future_1', note: undefined, at: -0 } } }
  useScene.setState({ quarantine } as never)
  const kept = useScene.getState().quarantine
  useScene.setState({ quarantine: before })
  expect(equal(kept, JSON.parse(JSON.stringify(quarantine)))).toBe(true)
})
