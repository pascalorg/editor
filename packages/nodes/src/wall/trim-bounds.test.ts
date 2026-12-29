import { expect, test } from 'bun:test'
import type { ParametricTargetContext, ParamField, ParamValues } from '@pascal-app/core'
import { wallFieldPatch, wallInspector } from './inspector'
import { WallNode } from './schema'

const face = WallNode.parse({
  id: 'wall_shared',
  start: [0, 0],
  end: [8, 0],
  skirting: { enabled: true, sides: 'a' },
})
let wall = face
const context = {
  sceneApi: {
    nodes: () => ({ [wall.id]: wall }),
    get: () => wall,
    update: (_: string, data: Partial<WallNode>) => {
      wall = { ...wall, ...data }
    },
  },
  subId: null,
  select: () => {},
} as unknown as ParametricTargetContext
const fields = () =>
  wallInspector.groups(wall, context).find(({ label }) => label === 'Skirting')!
    .fields as ParamField<ParamValues>[]
const list = () =>
  fields().find(({ key }) => key === 'skirting/spans') as Extract<
    ParamField<ParamValues>,
    { kind: 'list' }
  >
const set = (key: string, value: unknown) => {
  wall = { ...wall, ...wallFieldPatch(wall, { [key]: value }, context) }
}

test('a trim is bounded to stretches of its wall, edited and given back its whole face', () => {
  wall = face
  expect(list().items).toEqual([])
  list().add![0]!.onClick()
  expect(wall.skirting!.spans).toEqual([{ face: 'a', u0: 0, u1: 8 }])

  set('skirting/spans/0/u1', 4)
  expect(wallInspector.value(wall, 'skirting/spans/0/u1', context)).toBe(4)
  expect(fields().find(({ key }) => key === 'skirting/spans/0/u0')).toMatchObject({
    min: 0,
    max: 3.99,
  })
  list().add![0]!.onClick()
  set('skirting/spans/1/face', 'b')
  expect(wall.skirting).toMatchObject({
    sides: 'both',
    spans: [
      { face: 'a', u0: 0, u1: 4 },
      { face: 'b', u0: 0, u1: 8 },
    ],
  })

  list().items[0]!.onRemove!()
  expect(wall.skirting).toMatchObject({ sides: 'b', spans: [{ face: 'b', u0: 0, u1: 8 }] })
  list().add![1]!.onClick()
  expect(wall.skirting!.spans).toBeUndefined()
  expect(wall.skirting!.sides).toBe('b')
})

test('a stretch without ends reads as the length of its wall', () => {
  wall = { ...face, skirting: { ...face.skirting!, spans: [{ face: 'a' }] } }
  expect(wallInspector.value(wall, 'skirting/spans/0/u0', context)).toBe(0)
  expect(wallInspector.value(wall, 'skirting/spans/0/u1', context)).toBe(8)
})
