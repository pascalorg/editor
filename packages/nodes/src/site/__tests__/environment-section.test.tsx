import { afterEach, beforeEach, expect, test } from 'bun:test'
import { SiteNode } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EnvironmentSection, initialWaterLevel } from '../environment-section'

let root: Root
let container: HTMLElement
let site: SiteNode
let patches: Partial<SiteNode>[]
let restore: () => void

beforeEach(() => {
  const dom = new Window({ url: 'http://localhost/' })
  const replaced = {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    Event: dom.Event,
    Element: dom.Element,
    SVGElement: dom.SVGElement,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const g = globalThis as Record<string, unknown>
  const before = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(g, replaced)
  restore = () => Object.assign(g, before)
  patches = []
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as never)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  restore()
})

function Host({ initial }: { initial: SiteNode }) {
  const [node, setNode] = useState(initial)
  site = node
  return (
    <EnvironmentSection
      node={node}
      update={(patch) => {
        patches.push(patch)
        setNode((current) => ({ ...current, ...patch }))
      }}
    />
  )
}

const mount = (initial: Partial<SiteNode>) =>
  act(async () => root.render(<Host initial={SiteNode.parse({ ...initial, type: 'site' })} />))

const field = <T extends HTMLElement>(label: string) => {
  const row = [...container.querySelectorAll('label')].find((el) =>
    el.querySelector('span')?.textContent?.startsWith(label),
  )
  return (row?.querySelector('select, input') ?? null) as T | null
}

const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (el) => el.getAttribute('aria-label') === name || el.textContent === name,
  ) as HTMLElement | undefined

/** A length, opened for typing by a click on what it reads. */
const open = async (label: string) => {
  await act(async () => button(`Edit ${label}`)!.click())
  return container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
}

const choose = (label: string, value: string) =>
  act(async () => {
    const select = field<HTMLSelectElement>(label)!
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })

const type = (label: string, text: string) =>
  open(label).then(async (input) => {
    await act(async () => {
      const { FocusEvent, KeyboardEvent } = window
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keyup', { key: '0', bubbles: true }))
    })
    await act(async () => input.blur())
  })

test('showing the section and leaving its fields as they are writes nothing', async () => {
  await mount({ water: { levelM: -1.234, extent: 'bay' } })
  for (const label of ['Water level', 'Far shore', 'Width']) {
    const input = await open(label)
    await act(async () => input.blur())
  }
  expect(patches).toEqual([])
})

test('a site without water or surroundings shows none, and choosing the neutral values leaves no field', async () => {
  await mount({})
  expect(field<HTMLSelectElement>('Water')!.value).toBe('none')
  expect(button('Edit Water level')).toBeUndefined()

  await choose('Water', 'coast')
  expect(site.water).toEqual({ levelM: -2, extent: 'coast' })
  await choose('Water', 'none')
  expect(site.water).toBeUndefined()

  await choose('Horizon', 'mountain')
  await choose('Biome', 'alpine')
  expect(site.environment).toEqual({ surround: 'mountain', biome: 'alpine' })
  await choose('Horizon', 'auto')
  expect(site.environment).toEqual({ biome: 'alpine' })
  await choose('Biome', 'default')
  expect(site.environment).toBeUndefined()
})

test('a chosen side replaces the bearing a read coast came with', async () => {
  await mount({ water: { levelM: -4, extent: 'coast', azimuthDeg: 93.4 } })
  expect(field<HTMLSelectElement>('Water side')!.value).toBe('bearing')
  await choose('Water side', 'south')
  expect(site.water).toEqual({ levelM: -4, extent: 'coast', shoreDirection: 'south' })
})

test('a length is held to what the schema takes and goes when it is set back to auto', async () => {
  await mount({ water: { levelM: -1, extent: 'lake' } })
  await type('Far shore', '9000')
  expect(site.water?.reachM).toBe(4000)
  expect(button('Edit Far shore')!.textContent).toBe('4000.0m')
  await act(async () => button('Reset to auto')!.click())
  expect(site.water).toEqual({ levelM: -1, extent: 'lake' })
  expect(button('Edit Far shore')!.textContent).toBe('auto')
  expect(button('Reset to auto')).toBeUndefined()
  await type('Water level', 'deep')
  await type('Water level', '')
  expect(button('Edit Water level')!.textContent).toBe('-1.00m')
  expect(site.water?.levelM).toBe(-1)
})

test('the sea starts at its real level under a surveyed lot, and inland water by the ground', () => {
  const surveyed = (datumFt: number) => ({ metadata: { terrainSample: { datumFt } } })
  expect(initialWaterLevel(surveyed(50), 'coast')).toBe(-15.2)
  expect(initialWaterLevel(surveyed(50), 'lake')).toBe(-2)
  expect(initialWaterLevel(surveyed(5280), 'coast')).toBe(-2)
  expect(initialWaterLevel({ metadata: {} }, 'coast')).toBe(-2)
})
