import { expect, test } from 'bun:test'
import usePlacementPreview from './use-placement-preview'

test('the same verdict said at every move wakes nobody, a new one or a new spot does', () => {
  const { setValidity, clear } = usePlacementPreview.getState()
  clear()
  let woken = 0
  const stop = usePlacementPreview.subscribe(() => woken++)
  try {
    for (let move = 0; move < 50; move++) setValidity(true)
    expect(woken).toBe(0)
    for (let move = 0; move < 50; move++) setValidity(false, 'In the way', [1, 0, 2])
    expect(woken).toBe(1)
    setValidity(false, 'In the way', [1, 0, 3])
    expect(woken).toBe(2)
    setValidity(true)
    expect(woken).toBe(3)
  } finally {
    stop()
    clear()
  }
})
