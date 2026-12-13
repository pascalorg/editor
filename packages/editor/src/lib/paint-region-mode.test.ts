import { afterEach, describe, expect, test } from 'bun:test'
import type { AnyNodeId } from '@pascal-app/core'
import { usePaintIsolation } from './paint-isolation'
import { endPaintPick, resetPaintMode, usePaintRegionMode } from './paint-region-mode'

const chair = 'item_chair' as AnyNodeId

afterEach(() => {
  usePaintIsolation.setState({ enabled: false, targetId: null })
  resetPaintMode()
})

describe('the paint area while isolated painting waits for its object', () => {
  test('rests on Whole, keeps the chosen area, and resumes it once the object is picked', () => {
    usePaintRegionMode.getState().setMode('rectangle')
    usePaintIsolation.setState({ enabled: true, targetId: null })
    expect(usePaintRegionMode.getState().mode).toBe('surface')
    expect(usePaintRegionMode.getState().drawMode).toBe('rectangle')

    usePaintIsolation.setState({ targetId: chair })
    expect(usePaintRegionMode.getState().mode).toBe('rectangle')
  })

  test('a tool switch during the wait does not lose the area', () => {
    usePaintRegionMode.getState().setMode('polygon')
    usePaintIsolation.setState({ enabled: true, targetId: null })
    usePaintRegionMode.getState().setMode('erase')
    // Back to the paint tool, as the panel does: it asks for the held area.
    usePaintRegionMode.getState().setMode(usePaintRegionMode.getState().drawMode)
    expect(usePaintRegionMode.getState().mode).toBe('surface')

    usePaintIsolation.setState({ targetId: chair })
    expect(usePaintRegionMode.getState().mode).toBe('polygon')
  })

  test('the eyedropper during the wait returns to the held area', () => {
    usePaintRegionMode.getState().setMode('rectangle')
    usePaintIsolation.setState({ enabled: true, targetId: null })
    usePaintRegionMode.getState().setMode('pick')
    endPaintPick()
    expect(usePaintRegionMode.getState().drawMode).toBe('rectangle')

    usePaintIsolation.setState({ enabled: false })
    expect(usePaintRegionMode.getState().mode).toBe('rectangle')
  })

  test('choosing Whole is kept as Whole', () => {
    usePaintRegionMode.getState().setMode('rectangle')
    usePaintRegionMode.getState().setMode('surface')
    usePaintIsolation.setState({ enabled: true, targetId: chair })
    expect(usePaintRegionMode.getState().mode).toBe('surface')
    expect(usePaintRegionMode.getState().drawMode).toBe('surface')
  })

  test('a new project starts on regular painting, nothing isolated', () => {
    usePaintIsolation.setState({ enabled: true, targetId: chair, view: 'top' })
    resetPaintMode()
    const { enabled, targetId, view } = usePaintIsolation.getState()
    expect({ enabled, targetId, view }).toEqual({ enabled: false, targetId: null, view: 'front' })
  })
})
