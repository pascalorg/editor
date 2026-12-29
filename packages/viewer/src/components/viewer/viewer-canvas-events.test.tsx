import { expect, test } from 'bun:test'
import { act, createRoot, events, type RootState, useThree } from '@react-three/fiber'
import { Scene } from 'three'
import { connectedTo } from './viewer-canvas'

function fakeElement() {
  const listeners: string[] = []
  return {
    listeners,
    style: {},
    addEventListener: (name: string) => listeners.push(name),
    removeEventListener: (name: string) => listeners.splice(listeners.indexOf(name), 1),
  }
}

/** The element a label that mounts with the island finds, one entry per value it goes through. */
async function targetsSeen(name: boolean) {
  const host = fakeElement()
  const element = host as unknown as HTMLElement
  const seen: unknown[] = []
  function Label() {
    const target = useThree((state) => state.events.connected)
    if (!seen.length || seen.at(-1) !== target) seen.push(target)
    return null
  }
  const root = createRoot(fakeElement() as unknown as HTMLCanvasElement)
  await act(async () => {
    await root.configure({
      gl: { setPixelRatio() {}, setSize() {}, render() {}, shadowMap: {}, xr: null } as never,
      scene: new Scene(),
      events: (store) => connectedTo(name ? element : null, events(store)),
      frameloop: 'never',
      size: { width: 100, height: 100, top: 0, left: 0 },
      onCreated: (state: RootState) => state.events.connect?.(element),
    })
    root.render(<Label />)
  })
  const { listeners } = host
  const connected = [...listeners]
  await act(async () => root.unmount())
  return { seen, element, connected }
}

test('a label that mounts with the island finds the host element at once and keeps it', async () => {
  const { seen, element, connected } = await targetsSeen(true)
  expect(seen).toEqual([element])
  // Naming it does not listen on it: the island connects once, as before.
  expect(connected).toContain('pointermove')
  expect(new Set(connected).size).toBe(connected.length)
})

test('left to R3F, the element comes after the first render', async () => {
  const { seen, element } = await targetsSeen(false)
  expect(seen).toEqual([undefined, element])
})
