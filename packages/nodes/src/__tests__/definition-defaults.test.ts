import { expect, test } from 'bun:test'
import { builtinPlugin } from '../index'

type Issue = { path: PropertyKey[]; code: string }

test('no kind refuses its own default id', () => {
  // A kind may need content no default can give (an image's url); its id is its own to make up.
  const refused = builtinPlugin.nodes.flatMap(({ kind, defaults }) => {
    try {
      defaults()
      return []
    } catch (error) {
      const { issues } = error as { issues?: Issue[] }
      return issues?.every(({ path }) => path[0] !== 'id') ? [] : [`${kind}: ${error}`]
    }
  })
  expect(refused).toEqual([])
})
