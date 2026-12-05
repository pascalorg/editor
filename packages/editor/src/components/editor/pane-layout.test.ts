import { describe, expect, test } from 'bun:test'
import { resolveEditorPaneStyle, resolveViewer3dPaneStyle } from './index'

describe('editor pane visibility styles', () => {
  test('non-3D panes hide with display: none and place in grid columns when shown', () => {
    expect(resolveEditorPaneStyle(null)).toEqual({ display: 'none' })
    expect(resolveEditorPaneStyle(0)).toEqual({ gridColumn: 1, gridRow: 1 })
    expect(resolveEditorPaneStyle(1)).toEqual({ gridColumn: 2, gridRow: 1 })
  })

  test('3D pane stays mounted with non-zero layout when hidden and uses grid columns when shown', () => {
    expect(resolveViewer3dPaneStyle(null)).toEqual({
      position: 'absolute',
      inset: 0,
      visibility: 'hidden',
      pointerEvents: 'none',
      zIndex: -1,
    })
    expect(resolveViewer3dPaneStyle(0)).toEqual({ gridColumn: 1, gridRow: 1 })
    expect(resolveViewer3dPaneStyle(1)).toEqual({ gridColumn: 2, gridRow: 1 })
  })
})
