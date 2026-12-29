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

const choose = (label: string, value: string) =>
  act(async () => {
    const select = field<HTMLSelectElement>(label)!
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })

const type = (label: string, text: string) =>
  act(async () => {
    const input = field<HTMLInputElement>(label)!
    input.focus()
    input.value = text
    input.blur()
  })

test('showing the section and leaving its fields as they are writes nothing', async () => {
  await mount({ water: { levelM: -1.234, extent: 'bay' } })
  for (const label of ['Water level', 'Far shore', 'Width']) {
    await act(async () => {
      field<HTMLInputElement>(label)!.focus()
      field<HTMLInputElement>(label)!.blur()
    })
  }
  expect(patches).toEqual([])
})

test('a site without water or surroundings shows none, and choosing the neutral values leaves no field', async () => {
  await mount({})
  expect(field<HTMLSelectElement>('Water')!.value).toBe('none')
  expect(field('Water level')).toBeNull()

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

test('a length is held to what the schema takes and goes when it is cleared', async () => {
  await mount({ water: { levelM: -1, extent: 'lake' } })
  await type('Far shore', '9000')
  expect(site.water?.reachM).toBe(4000)
  await type('Far shore', '')
  expect(site.water).toEqual({ levelM: -1, extent: 'lake' })
  await type('Water level', 'deep')
  await type('Water level', '')
  expect(field<HTMLInputElement>('Water level')!.value).toBe('-1')
  expect(site.water?.levelM).toBe(-1)
})

test('the sea starts at its real level under a surveyed lot, and inland water by the ground', () => {
  const surveyed = (datumFt: number) => ({ metadata: { terrainSample: { datumFt } } })
  expect(initialWaterLevel(surveyed(50), 'coast')).toBe(-15.2)
  expect(initialWaterLevel(surveyed(50), 'lake')).toBe(-2)
  expect(initialWaterLevel(surveyed(5280), 'coast')).toBe(-2)
  expect(initialWaterLevel({ metadata: {} }, 'coast')).toBe(-2)
})
