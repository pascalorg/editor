import { expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { keepPageTextUnselected } from './page-text-selection'

const dom = new Window()
const page = dom.document
page.body.innerHTML =
  '<p>Label</p><input id="field"><div id="rich" contenteditable="true">Note</div>'
const at = (id: string) => page.querySelector(id)!
/** Whether the browser may start selecting text there, after `input`. */
const selects = (input: Event | object, target: { dispatchEvent(event: never): boolean }) => {
  page.body.dispatchEvent(input as never)
  return target.dispatchEvent(
    new dom.Event('selectstart', { bubbles: true, cancelable: true }) as never,
  )
}
const press = (shiftKey = false) => new dom.MouseEvent('mousedown', { bubbles: true, shiftKey })
const selectAll = () => new dom.KeyboardEvent('keydown', { bubbles: true, key: 'a', metaKey: true })

test('Shift+click and select-all leave the page text alone; text fields keep both', () => {
  const stop = keepPageTextUnselected(page as never)
  for (const input of [() => press(true), selectAll]) {
    expect(selects(input(), at('p').firstChild!)).toBe(false)
    expect(selects(input(), page.body)).toBe(false)
    expect(selects(input(), at('#field'))).toBe(true)
    expect(selects(input(), at('#rich').firstChild!)).toBe(true)
  }
  // A plain drag over text, to copy it.
  expect(selects(press(), at('p').firstChild!)).toBe(true)
  stop()
  expect(selects(selectAll(), page.body)).toBe(true)
})
