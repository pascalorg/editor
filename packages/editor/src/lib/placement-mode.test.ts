import { afterEach, describe, expect, test } from 'bun:test'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import { placementAcceptsLevel } from './placement-mode'

describe('placement mode', () => {
  afterEach(() => useEditor.getState().setPlacementMode('level'))

  test('On level places only on the selected level', () => {
    useViewer.getState().setSelection({ levelId: 'level_ground' })
    expect(placementAcceptsLevel('level_ground')).toBe(true)
    expect(placementAcceptsLevel('level_roof')).toBe(false)
  })

  test('Free placement takes a host on any level', () => {
    useViewer.getState().setSelection({ levelId: 'level_roof' })
    useEditor.getState().setPlacementMode('free')
    expect(placementAcceptsLevel('level_ground')).toBe(true)
    expect(placementAcceptsLevel(null)).toBe(false)
  })
})
