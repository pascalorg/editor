import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { useEditor } from '@pascal-app/editor'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { createRunHangerToolHint } from './run-hanger-mode'

let saved: ReturnType<typeof useEditor.getState>['toolDefaults']
afterEach(() => useEditor.setState({ toolDefaults: saved }))
beforeEach(() => {
  saved = useEditor.getState().toolDefaults
  useEditor.setState({ toolDefaults: {} })
})

describe('run hanger mode', () => {
  test('toggles each run tool independently', () => {
    const ductHint = createRunHangerToolHint('duct-segment')
    const pipeHint = createRunHangerToolHint('pipe-segment')

    expect(ductHint.chip?.value()).toBe('off')
    expect(pipeHint.chip?.value()).toBe('off')

    ductHint.chip?.cycle()

    expect(ductHint.chip?.value()).toBe('on')
    expect(pipeHint.chip?.value()).toBe('off')
  })

  test('registers the live H shortcut on duct and DWV drawing tools', () => {
    for (const definition of [ductSegmentDefinition, pipeSegmentDefinition]) {
      const hint = definition.toolHints?.find((candidate) => candidate.key === 'H')
      expect(hint?.chip?.labels).toEqual({
        off: 'Auto hangers: Off',
        on: 'Auto hangers: On',
      })
    }
  })

  test('notifies the contextual helper when the active value changes', () => {
    const hint = createRunHangerToolHint('pipe-segment')
    let changes = 0
    const unsubscribe = hint.chip?.subscribe(() => {
      changes += 1
    })

    createRunHangerToolHint('duct-segment').chip?.cycle()
    createRunHangerToolHint('pipe-segment').chip?.cycle()
    unsubscribe?.()

    expect(changes).toBe(1)
  })
})
