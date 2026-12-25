import { afterEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import useEditor from '../../store/use-editor'
import { usePlacementTyping } from '../../store/use-placement-typing'
import { FloorplanCursorIndicatorOverlay } from './floorplan-cursor-indicator-overlay'

const globals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
  (name) => [name, Reflect.get(globalThis, name)] as const,
)
const editor = useEditor.getState()
const typing = usePlacementTyping.getState()
afterEach(() => {
  useEditor.setState(editor)
  usePlacementTyping.setState(typing)
  for (const [name, value] of globals) Reflect.set(globalThis, name, value)
})

test('the badge at the pointer makes way for the typed-length box', async () => {
  const dom = new Window()
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  useEditor.setState({ mode: 'build', tool: 'wall', catalogCategory: null })
  usePlacementTyping.setState({ isActive: false })
  const container = dom.document.createElement('div')
  const root = createRoot(container as never)
  try {
    await act(async () =>
      root.render(
        <FloorplanCursorIndicatorOverlay
          cursorColor="#fff"
          cursorPosition={{ x: 10, y: 10 }}
          floorplanSelectionTool="click"
          isPanning={false}
          movingOpeningType={null}
        />,
      ),
    )
    expect(container.querySelector('img')).not.toBeNull()
    await act(async () => usePlacementTyping.setState({ isActive: true }))
    expect(container.querySelector('img')).toBeNull()
    await act(async () => usePlacementTyping.setState({ isActive: false }))
    expect(container.querySelector('img')).not.toBeNull()
  } finally {
    await act(async () => root.unmount())
  }
})
