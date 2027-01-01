import { afterEach, beforeEach, expect, test } from 'bun:test'
import { recordedBrowser, recordedEngine } from './__tests__/recorded-engine'

const browser = recordedBrowser
beforeEach(browser.install)
afterEach(browser.restore)

/** The surfaces of a scene that loads. */
const SCENE = ['a', 'b', 'c', 'd', 'e', 'f']

test('no picture of a loading scene waits for the program of a surface', async () => {
  const { engine, drawn, add, compiled, waited, compiling } = await recordedEngine()
  try {
    browser.building = 1
    add(...SCENE)
    for (let i = 0; i < 4; i++) expect(drawn()).toBe(0)
    expect(waited).not.toContain(2)
    expect(compiling.length).toBe(SCENE.length)
    expect(engine.initialPresentation.complete).toBe(false)

    await compiled()
    expect(drawn()).toBe(SCENE.length)
    expect(engine.initialPresentation.complete).toBe(true)
    expect(waited).not.toContain(2)
  } finally {
    await engine.dispose()
  }
})

test('a loaded scene shows an edit in the frame after it', async () => {
  const { engine, drawn, add, compiled, waited } = await recordedEngine()
  try {
    add(...SCENE)
    for (let i = 0; i < 3; i++) drawn()
    await compiled()
    expect(drawn()).toBe(SCENE.length)
    expect(waited).not.toContain(2)

    add('g')
    expect(drawn()).toBe(SCENE.length + 1)
    expect(waited).toContain(2)
  } finally {
    await engine.dispose()
  }
})

test.each(['surface', 'pane'])(
  'a recording made during the load never keeps out a %s that comes later',
  async (kind) => {
    const { engine, drawn, add, panes, compiled, waited, recordings } = await recordedEngine()
    try {
      if (kind === 'pane') panes()
      browser.building = 1
      add(...SCENE)
      for (let i = 0; i < 3; i++) drawn()
      await compiled()
      drawn()
      // These share the cell of the first ones, which are recorded while they compile.
      add('g', 'h')
      for (let i = 0; i < 12; i++) expect(drawn()).toBe(SCENE.length)
      expect(recordings.length).toBeGreaterThan(0)
      expect(Math.max(...recordings)).toBeLessThanOrEqual(SCENE.length)
      expect(waited).not.toContain(2)

      await compiled()
      for (let i = 0; i < 12; i++) expect(drawn()).toBe(SCENE.length + 2)
      expect(Math.max(...recordings)).toBeGreaterThan(SCENE.length)
    } finally {
      await engine.dispose()
    }
  },
)

test('a step by hand compiles what it draws, and is whole once nothing is on its way', async () => {
  const { engine, drawn, add, compiled, waited } = await recordedEngine()
  const { initialPresentation: presentation } = engine
  try {
    browser.building = 1
    add(...SCENE)
    for (let i = 0; i < 3; i++) drawn()
    add('g')
    engine.step(browser.now + 21)
    expect(waited.filter((outputs) => outputs === 2).length).toBe(1)
    expect(presentation.complete).toBe(false)

    await compiled()
    engine.step(browser.now + 42)
    expect(presentation.complete).toBe(true)
    // The load goes on as before.
    expect(presentation.loading).toBe(true)
    add('h')
    drawn()
    expect(waited.filter((outputs) => outputs === 2).length).toBe(1)
  } finally {
    await engine.dispose()
  }
})
