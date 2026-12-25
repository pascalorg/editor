import { isTypingTarget } from '@pascal-app/viewer'

/**
 * Shift+click and Cmd/Ctrl+A act on the scene, so they select none of the page's text; dragging
 * over text still does, and text fields keep both. Returns its disposer.
 */
export function keepPageTextUnselected(page: Document): () => void {
  // Selecting starts from a plain press only: not from a key, nor from Shift stretching the
  // selection from wherever the last press left it.
  let plainPress = false
  const press = (event: MouseEvent) => {
    plainPress = !event.shiftKey
  }
  const key = () => {
    plainPress = false
  }
  const start = (event: Event) => {
    const target = event.target as Node | null
    // Rich text answers with the text itself.
    const element = target?.nodeType === 3 ? target.parentElement : target
    if (!plainPress && !isTypingTarget(element)) event.preventDefault()
  }
  page.addEventListener('mousedown', press, true)
  page.addEventListener('keydown', key, true)
  page.addEventListener('selectstart', start, true)
  return () => {
    page.removeEventListener('mousedown', press, true)
    page.removeEventListener('keydown', key, true)
    page.removeEventListener('selectstart', start, true)
  }
}
