import { describe, expect, test } from 'bun:test'
import { sidePanelEscape } from './side-panel-escape'

describe('Escape and the side panel', () => {
  test('with something selected it does not close the panel, wherever the keyboard is', () => {
    expect(sidePanelEscape({ busy: true, field: null, inPanel: false })).toBe('keep')
    // A button of the panel was just pressed: the selection still goes first.
    expect(sidePanelEscape({ busy: true, field: null, inPanel: true })).toBe('keep')
  })

  test('with nothing in hand and nothing selected it closes the panel', () => {
    expect(sidePanelEscape({ busy: false, field: null, inPanel: false })).toBe('close')
    expect(sidePanelEscape({ busy: false, field: null, inPanel: true })).toBe('close')
    expect(sidePanelEscape({ busy: false, field: 'text', inPanel: true })).toBe('close')
  })

  test('typing outside the panel keeps its Escape', () => {
    expect(sidePanelEscape({ busy: false, field: 'text', inPanel: false })).toBe('ignore')
    expect(sidePanelEscape({ busy: true, field: 'text', inPanel: false })).toBe('ignore')
  })

  test('from a field of the panel, the field goes first and the selection next', () => {
    expect(sidePanelEscape({ busy: true, field: 'text', inPanel: true })).toBe('release')
    // A slider has nothing typed to drop: the selection is cleared at once.
    expect(sidePanelEscape({ busy: true, field: 'control', inPanel: true })).toBe('cancel')
  })
})
