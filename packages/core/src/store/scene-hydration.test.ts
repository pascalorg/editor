import { afterEach, expect, test } from 'bun:test'
import { clearSceneHistory, runAsHydrationNormalization, useScene } from '../index'
import { isHydrationNormalization } from './scene-hydration'

const previous = useScene.getState()

afterEach(() => {
  useScene.setState(previous, true)
  clearSceneHistory()
})

test('runAsHydrationNormalization supports nesting and restores on throw', () => {
  expect(isHydrationNormalization()).toBe(false)
  const result = runAsHydrationNormalization(() => {
    expect(isHydrationNormalization()).toBe(true)
    const inner = runAsHydrationNormalization(() => {
      expect(isHydrationNormalization()).toBe(true)
      return 42
    })
    expect(isHydrationNormalization()).toBe(true)
    return inner
  })
  expect(result).toBe(42)
  expect(isHydrationNormalization()).toBe(false)

  expect(() =>
    runAsHydrationNormalization(() => {
      expect(isHydrationNormalization()).toBe(true)
      throw new Error('boom')
    }),
  ).toThrow('boom')
  expect(isHydrationNormalization()).toBe(false)
})

test('runAsHydrationNormalization preserves hydrationToken across plugin installs while normal writes clear it', () => {
  useScene.getState().setScene({}, [], {
    installedPlugins: ['pascal:architect'],
    hasExplicitPluginInstallState: true,
  })
  clearSceneHistory()

  const token = {}
  useScene.setState({ hydrationId: token, hydrationToken: token })

  runAsHydrationNormalization(() => {
    useScene.transaction(
      () =>
        useScene
          .getState()
          .setInstalledPlugins(['pascal:architect', 'pascal:fpv'], { explicit: true }),
      { origin: 'host', history: 'ignore' },
    )
  })
  expect(useScene.getState().hydrationToken).toBe(token)
  expect(useScene.getState().installedPlugins).toEqual(['pascal:architect', 'pascal:fpv'])
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)

  useScene.transaction(
    () => useScene.getState().setInstalledPlugins(['pascal:architect'], { explicit: true }),
    { origin: 'host', history: 'ignore' },
  )
  expect(useScene.getState().hydrationToken).toBeNull()
})
