import { expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { useAudioSettings } from '../../sfx/audio-settings'
import useViewer from '../../store/use-viewer'
import { DroneHud, useFirstPersonHud, WalkthroughHud } from '../../ui'

const seenInteract = { kind: 'door', label: 'Front door', verb: 'open', distance: 4 }

test('the default HUD keeps its dot and output; the come-closer prompt is opt-in', () => {
  const original = renderToStaticMarkup(<WalkthroughHud />)
  expect(renderToStaticMarkup(<WalkthroughHud seenInteract={seenInteract} />)).toBe(original)
  expect(original).toContain('data-walkthrough-crosshair')
  const optedIn = renderToStaticMarkup(
    <WalkthroughHud seenInteract={seenInteract} comeCloserLabel="Come a little closer" />,
  )
  expect(optedIn).toContain('Front door · Come a little closer')
  expect(optedIn).not.toContain('or click to')
})

test('extraHints stay visible and clickable when cursor is freed (suspended) in both Walk and Drone HUDs', () => {
  const extraHints = [{ keys: ['C'], action: 'comment', onClick: () => {} }]

  const walkActive = renderToStaticMarkup(<WalkthroughHud extraHints={extraHints} />)
  expect(walkActive).toContain('<button')
  expect(walkActive).toContain('comment')
  expect(walkActive).toContain('Click to lock mouse')

  const walkSuspended = renderToStaticMarkup(
    <WalkthroughHud extraHints={extraHints} onExit={() => {}} suspended />,
  )
  expect(walkSuspended).toContain('to resume')
  expect(walkSuspended).toContain('comment')
  expect(walkSuspended).toContain('<button')
  expect(walkSuspended).toContain('to exit')

  const droneSuspended = renderToStaticMarkup(
    <DroneHud extraHints={extraHints} onExit={() => {}} suspended />,
  )
  expect(droneSuspended).toContain('to resume')
  expect(droneSuspended).toContain('comment')
  expect(droneSuspended).toContain('<button')
})

test('elevator floor picker renders descending floors, badges, and suppresses crosshair', () => {
  const initialHud = { ...useFirstPersonHud.getInitialState() }
  useFirstPersonHud.getState().reset()
  useFirstPersonHud.getState().setHud({ interact: { label: 'floor', verb: 'select' } })
  useFirstPersonHud.getState().openElevatorPicker({
    elevatorId: 'elevator_sky' as never,
    elevatorName: 'Skyview Express Lift',
    currentLevelId: 'level_01' as never,
    floors: [
      {
        id: 'level_00' as never,
        label: '00',
        name: 'Arrival Lobby',
        baseY: 0,
        isCurrent: false,
        disabled: false,
        serviceOnly: false,
      },
      {
        id: 'level_al' as never,
        label: '27',
        name: 'Al Muntaha',
        baseY: 200,
        isCurrent: false,
        disabled: false,
        serviceOnly: false,
      },
      {
        id: 'level_01' as never,
        label: '01',
        name: 'Sahn Eddar',
        baseY: 7,
        isCurrent: true,
        disabled: false,
        serviceOnly: false,
      },
      {
        id: 'level_svc' as never,
        label: 'B1',
        name: 'Plant',
        baseY: -5,
        isCurrent: false,
        disabled: true,
        serviceOnly: true,
      },
    ],
  })
  Object.assign(useFirstPersonHud.getInitialState(), useFirstPersonHud.getState())

  try {
    const html = renderToStaticMarkup(<WalkthroughHud />)
    expect(html).toContain('data-elevator-picker')
    expect(html).not.toContain('data-walkthrough-audio-toggle')
    expect(html).toContain('Skyview Express Lift')
    expect(html).not.toContain('data-walkthrough-crosshair')
    expect(html).not.toContain('or click to')
    const idxAl = html.indexOf('data-elevator-floor-id="level_al"')
    const idx01 = html.indexOf('data-elevator-floor-id="level_01"')
    const idx00 = html.indexOf('data-elevator-floor-id="level_00"')
    const idxSvc = html.indexOf('data-elevator-floor-id="level_svc"')
    expect(idxAl).toBeGreaterThan(-1)
    expect(idxAl).toBeLessThan(idx01)
    expect(idx01).toBeLessThan(idx00)
    expect(idx00).toBeLessThan(idxSvc)
    expect(html).toContain('Current')
    expect(html).toContain('Disabled')
  } finally {
    useFirstPersonHud.getState().reset()
    Object.assign(useFirstPersonHud.getInitialState(), initialHud)
  }
})

test('audio button tracks shared settings, stops clicks, and stays available with a free cursor or touch', async () => {
  const dom = new Window()
  const globals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let bubbled = 0
  document.addEventListener('click', () => bubbled++)
  const { muted, setMuted } = useAudioSettings.getState()
  const { walkthroughInputMode, setWalkthroughInputMode } = useViewer.getState()
  const button = () => container.querySelector<HTMLButtonElement>('[data-walkthrough-audio-toggle]')
  try {
    setMuted(false)
    setWalkthroughInputMode('desktop')
    await act(async () => root.render(<WalkthroughHud />))
    expect(button()?.getAttribute('aria-label')).toBe('Mute walkthrough audio')
    expect(button()?.querySelector('kbd')?.textContent).toBe('M')
    await act(async () => button()!.click())
    expect(useAudioSettings.getState().muted).toBe(true)
    expect(button()?.getAttribute('aria-label')).toBe('Unmute walkthrough audio')
    await act(async () => root.render(<WalkthroughHud suspended />))
    await act(async () => button()!.click())
    expect(useAudioSettings.getState().muted).toBe(false)
    expect(bubbled).toBe(0)
    await act(async () => setMuted(true))
    expect(button()?.getAttribute('aria-label')).toBe('Unmute walkthrough audio')
    await act(async () => setWalkthroughInputMode('touch'))
    expect(button()?.getAttribute('aria-label')).toBe('Unmute walkthrough audio')
    expect(container.querySelector('kbd')).toBeNull()
    await act(async () => root.render(<WalkthroughHud hideBottomHints />))
    expect(button()).toBeNull()
    await act(async () => setWalkthroughInputMode('desktop'))
    expect(button()).toBeNull()
    expect(container.textContent).not.toContain('to exit')
    expect(renderToStaticMarkup(<DroneHud />)).not.toContain('data-walkthrough-audio-toggle')
  } finally {
    await act(async () => root.unmount())
    setMuted(muted)
    setWalkthroughInputMode(walkthroughInputMode)
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
})

test('the height pill shows how high the eyes are, goes through the heights and dims while it waits', async () => {
  const dom = new Window()
  const globals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let bubbled = 0
  document.addEventListener('click', () => bubbled++)
  const before = useViewer.getState()
  const pill = () => container.querySelector<HTMLButtonElement>('[data-walkthrough-height]')
  const label = () => pill()?.querySelector('span')?.textContent?.replace('\u00a0', ' ')
  try {
    useViewer.setState({ unit: 'metric', walkthroughInputMode: 'desktop', walkthroughScale: 1 })
    await act(async () => root.render(<WalkthroughHud suspended />))
    expect(pill()?.querySelector('kbd')?.textContent).toBe('H')
    expect(pill()?.title).toContain('(H)')
    const seen = [label()]
    for (let i = 0; i < 3; i++) {
      await act(async () => pill()!.click())
      seen.push(label())
    }
    expect(seen).toEqual(['1.6 m', '1.05 m', '1.95 m', '1.6 m'])
    expect(bubbled).toBe(0)
    await act(async () => useViewer.setState({ unit: 'imperial', walkthroughScaleWaiting: true }))
    expect(label()).toBe('5′3″')
    expect(pill()?.querySelector('span')?.className).toContain('opacity-50')
    expect(pill()?.title).toContain('headroom')
    await act(async () => useViewer.setState({ walkthroughInputMode: 'touch' }))
    expect(pill()?.querySelector('kbd')).toBeNull()
    await act(async () => root.render(<WalkthroughHud hideBottomHints />))
    expect(pill()).toBeNull()
    expect(renderToStaticMarkup(<DroneHud />)).not.toContain('data-walkthrough-height')
  } finally {
    await act(async () => root.unmount())
    const { unit, walkthroughInputMode, walkthroughScale, walkthroughScaleWaiting } = before
    useViewer.setState({ unit, walkthroughInputMode, walkthroughScale, walkthroughScaleWaiting })
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
})
