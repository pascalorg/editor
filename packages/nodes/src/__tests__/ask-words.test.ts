import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { loadPlugin, nodeRegistry } from '@pascal-app/core'
import {
  followUpSuggestionsFor,
  placeholderFor,
  suggestionsFor,
} from '../../../editor/src/lib/point-ask/suggestions'
import { builtinPlugin } from '../index'

// What the ask bubble offers for the element pointed at. The words are the definition's own, with
// no model call, so they are there on the first frame (spec 2.4). Sentence case, never a repeat.

const at = (type: string, name = 'Kitchen') => [{ id: 'x', type, name, size: '' }]

const restoreRegistry = nodeRegistry._snapshot()
beforeAll(() => loadPlugin(builtinPlugin))
afterAll(restoreRegistry)

describe('the element pointed at', () => {
  test.each([
    ['zone', 'Kitchen', 'Rearrange the furniture', 'Add a rug'],
    ['wall', 'this wall', 'Add a window here', 'Add a door here'],
    ['window', 'this window', 'Make it wider', 'Make it taller'],
    ['door', 'this door', 'Flip the swing', 'Make it wider'],
    ['item', 'this item', 'Swap for something similar', 'Turn it 90°'],
    ['roof', 'this roof', 'Change the pitch', 'Add a skylight'],
    ['roof-segment', 'this roof', 'Change the pitch', 'Add a skylight'],
    ['stair', 'this stair', 'Turn it 90°', 'Add a landing'],
    ['stair-segment', 'this stair', 'Turn it 90°', 'Add a landing'],
    ['fence', 'this', 'Tell me about this', 'Make it bigger'],
    ['a-kind-nobody-registered', 'this', 'Tell me about this', 'Make it bigger'],
  ])('%s', (type, subject, first, next) => {
    expect(placeholderFor(at(type))).toBe(`Ask about ${subject}…`)
    expect(suggestionsFor(at(type))[0]).toBe(first)
    expect(followUpSuggestionsFor(at(type), '')[0]).toBe(next)
  })

  test('an empty room is offered furniture first', () => {
    const [first, ...rest] = suggestionsFor(at('zone'), { emptyRoom: true })
    expect(first).toBe('Furnish this room')
    expect(rest).toEqual(suggestionsFor(at('zone')).slice(1))
  })

  test('several elements, and a region whatever it holds, are asked about as such', () => {
    const two = [...at('wall'), ...at('door')]
    expect(placeholderFor(two)).toBe('Ask about these…')
    expect(placeholderFor([])).toBe('Ask about this area…')
    expect(suggestionsFor(two)[0]).toBe('Make these match')
    expect(suggestionsFor([])[0]).toBe('What’s wrong here?')
    expect(suggestionsFor(two, { isRegion: true })).toEqual(suggestionsFor([]))
    expect(followUpSuggestionsFor(two, '', true)).toEqual(followUpSuggestionsFor([], ''))
  })
})

test('every definition offers three fresh chips, first and after a change', () => {
  const targets = [
    [],
    [...at('wall'), ...at('door')],
    ...[...nodeRegistry.kindEntries()].map(([kind]) => at(kind)),
  ]
  for (const target of targets) {
    const first = suggestionsFor(target)
    const next = followUpSuggestionsFor(target, first[0]!)
    for (const chips of [first, next]) {
      expect(chips).toHaveLength(3)
      expect(new Set(chips).size).toBe(3)
      for (const chip of chips) expect(chip[0]).toBe(chip[0]?.toUpperCase())
    }
    // "Change more" is not the first bubble again: at most one chip is one it already offered.
    expect(next).not.toContain(first[0])
    expect(next.filter((chip) => first.includes(chip)).length).toBeLessThanOrEqual(1)
  }
})

test('skips the words just sent, whatever the case or the full stop', () => {
  const [offered] = followUpSuggestionsFor(at('window'), '')
  const chips = followUpSuggestionsFor(at('window'), ` ${offered!.toUpperCase()}. `)
  expect(chips).toHaveLength(3)
  expect(chips).not.toContain(offered)
})
