import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import type { OpenWallEnd } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorLayoutV2 } from './editor-layout-v2'
import { OpenWallEndsHint } from './open-wall-ends-hint'

const ends = [
  { wallId: 'wall_hint', candidate: {} },
  { wallId: 'wall_other', candidate: {} },
] as unknown as OpenWallEnd[]
let dom: Window
let root: Root
let globals: Record<string, unknown>
let raf: ReturnType<typeof mock>

beforeEach(() => {
  dom = new Window({ width: 1280, height: 800 })
  raf = mock(() => 0)
  const replaced = {
    window: dom,
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: raf,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  Object.assign(globalThis, globals)
  await dom.happyDOM.close()
})

function viewerHost() {
  const host = document.createElement('div')
  host.style.position = 'absolute'
  const viewer = document.createElement('div')
  viewer.setAttribute('data-pascal-viewer-3d', '')
  host.append(viewer)
  return host
}

test('the hint follows its viewer container through CSS without reading layout or polling frames', async () => {
  const host = viewerHost()
  document.body.append(host)
  const read = mock(() => ({ left: 100, top: 60, width: 800, height: 600 }) as DOMRect)
  host.getBoundingClientRect = read
  const onShow = mock(() => {})
  await act(async () => root.render(<OpenWallEndsHint ends={ends} onShow={onShow} />))
  const hint = host.querySelector('[data-open-wall-end]')!
  expect(hint).not.toBeNull()
  expect(hint.classList.contains('absolute')).toBe(true)
  expect(hint.classList.contains('left-1/2')).toBe(true)
  expect(hint.classList.contains('top-4')).toBe(true)
  host.style.width = '600px'
  host.style.transform = 'translateX(80px)'
  await act(async () => root.render(<OpenWallEndsHint ends={[...ends]} onShow={onShow} />))
  expect(host.querySelector('[data-open-wall-end]')).toBe(hint)
  await act(async () => hint.querySelector('button')!.click())
  expect(onShow).toHaveBeenLastCalledWith(ends[0])
  await act(async () => hint.querySelector('button')!.click())
  expect(onShow).toHaveBeenLastCalledWith(ends[1])
  expect(read).not.toHaveBeenCalled()
  expect(raf).not.toHaveBeenCalled()
})

test('a late viewer mount and a replacement host receive the hint without a React rerender', async () => {
  await act(async () => root.render(<OpenWallEndsHint ends={ends} onShow={() => {}} />))
  expect(document.querySelector('[data-open-wall-end]')).toBeNull()
  const first = viewerHost()
  await act(async () => {
    document.body.append(first)
    await dom.happyDOM.waitUntilComplete()
  })
  expect(first.querySelector('[data-open-wall-end]')).not.toBeNull()
  await act(async () => {
    first.remove()
    await dom.happyDOM.waitUntilComplete()
  })
  expect(first.querySelector('[data-open-wall-end]')).toBeNull()
  const second = viewerHost()
  await act(async () => {
    document.body.append(second)
    await dom.happyDOM.waitUntilComplete()
  })
  expect(second.querySelector('[data-open-wall-end]')).not.toBeNull()
  expect(raf).not.toHaveBeenCalled()
})

test.each([1280, 600])('the editor hint stacks above stage chrome at width %s', async (width) => {
  dom.happyDOM.setWindowSize({ width, height: 800 })
  await act(async () =>
    root.render(
      <EditorLayoutV2
        overlays={<div data-test-overlay />}
        renderTabContent={() => null}
        stageOverlay={<div data-test-stage-overlay />}
        viewBar={false}
        viewerContent={
          <div className="relative h-full">
            <div className="absolute inset-0 grid">
              <div data-pascal-viewer-3d>
                <OpenWallEndsHint ends={ends} onShow={() => {}} />
              </div>
            </div>
          </div>
        }
        viewerToolbarLeft={<div data-test-toolbar />}
      />,
    ),
  )
  const hint = document.querySelector('[data-open-wall-end]')!
  const host = document.querySelector<HTMLElement>('[data-pascal-editor-stage]')!
  if (width >= 768) {
    const canvas = host.querySelector('.isolate')!
    expect(canvas).not.toBeNull()
    expect(canvas.classList.contains('overflow-hidden')).toBe(true)
    expect(canvas.contains(hint)).toBe(false)
    const stageOverlay = host.querySelector('[data-test-stage-overlay]')!.closest('.z-10')!
    expect(stageOverlay).not.toBeNull()
    expect(stageOverlay.parentElement).toBe(host)
  }
  expect(hint.parentElement).toBe(host)
  expect(hint.classList.contains('z-40')).toBe(true)
  const toolbar = host.querySelector('[data-test-toolbar]')!.closest('.z-20')!
  const overlay = host.querySelector('[data-test-overlay]')!.closest('.z-30')!
  for (const chrome of [toolbar, overlay]) {
    expect(chrome).not.toBeNull()
    expect(chrome.parentElement).toBe(host)
  }
  expect(raf).not.toHaveBeenCalled()
})
