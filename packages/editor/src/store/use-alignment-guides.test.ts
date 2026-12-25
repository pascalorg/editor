import { expect, test } from 'bun:test'
import useAlignmentGuides from './use-alignment-guides'

test('clearing guides that are not there wakes nobody', () => {
  const { clear, setDraft } = useAlignmentGuides.getState()
  clear()
  let woken = 0
  const stop = useAlignmentGuides.subscribe(() => woken++)
  try {
    for (let move = 0; move < 50; move++) clear()
    expect(woken).toBe(0)
    setDraft({ lines: [], intersections: [] })
    clear()
    expect(woken).toBe(2)
    expect(useAlignmentGuides.getState().draft).toBeNull()
  } finally {
    stop()
    clear()
  }
})
