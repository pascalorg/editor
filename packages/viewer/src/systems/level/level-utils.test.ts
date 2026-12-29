import { describe, expect, test } from 'bun:test'
import {
  BuildingNode,
  getLevelElevations,
  ItemNode,
  LevelNode,
  SiteNode,
  sceneRegistry,
} from '@pascal-app/core'
import { BoxGeometry, Group, Mesh } from 'three'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { hideFromScene, showInScene } from '../../lib/scene-visibility'
import { resolveLevelVisibility, StoreyPresentation, slideLevelY } from './level-utils'

const decide = (
  overrides: Partial<Parameters<typeof resolveLevelVisibility>[0]> = {},
): ReturnType<typeof resolveLevelVisibility> =>
  resolveLevelVisibility({
    levelMode: 'stacked',
    hideAbove: false,
    hasSelectedLevel: false,
    isSelected: false,
    index: 0,
    selectedIndex: undefined,
    nodeVisible: true,
    revealing: false,
    ...overrides,
  })

describe('slideLevelY', () => {
  test('a floor arrives in a second and then stands still', () => {
    let y = 0
    for (let frame = 0; frame < 60; frame++) {
      const next = slideLevelY(y, 12.05, 1 / 60)
      expect(next).toBeGreaterThanOrEqual(y)
      y = next
    }
    expect(y).toBe(12.05)
    expect(slideLevelY(y, 12.05, 1 / 60)).toBe(12.05)
  })

  test('a slow frame lands instead of overshooting', () => {
    expect(slideLevelY(0, 12, 0.5)).toBe(12)
  })
})

describe('resolveLevelVisibility', () => {
  test('shows every level outside solo mode', () => {
    expect(decide()).toEqual({ visible: true, shadowOnly: false })
    expect(decide({ levelMode: 'exploded', index: 2 })).toEqual({
      visible: true,
      shadowOnly: false,
    })
  })

  test('solo keeps the soloed level, plain-hides the ones below it', () => {
    expect(
      decide({ levelMode: 'solo', hasSelectedLevel: true, isSelected: true, index: 1 }),
    ).toEqual({ visible: true, shadowOnly: false })
    expect(
      decide({ levelMode: 'solo', hasSelectedLevel: true, index: 0, selectedIndex: 1 }),
    ).toEqual({ visible: false, shadowOnly: false })
  })

  test('solo keeps the levels above the soloed one as shadow casters', () => {
    expect(
      decide({ levelMode: 'solo', hasSelectedLevel: true, index: 2, selectedIndex: 1 }),
    ).toEqual({ visible: true, shadowOnly: true })
  })

  test('solo plain-hides everything when the selected level is not registered', () => {
    expect(
      decide({ levelMode: 'solo', hasSelectedLevel: true, index: 2, selectedIndex: undefined }),
    ).toEqual({ visible: false, shadowOnly: false })
  })

  test('the level display keeps upper storeys and roofs as shadow-only casters', () => {
    const base = { hideAbove: true, hasSelectedLevel: true, selectedIndex: 1 }
    for (const index of [2, 3])
      expect(decide({ ...base, index })).toEqual({ visible: true, shadowOnly: true })
    expect(decide({ ...base, index: 1, isSelected: true })).toEqual({
      visible: true,
      shadowOnly: false,
    })
    expect(decide({ ...base, index: 0 })).toEqual({ visible: true, shadowOnly: false })
    expect(decide({ ...base, index: 2, nodeVisible: false })).toEqual({
      visible: false,
      shadowOnly: false,
    })
  })

  test('a level the author hid is hidden outright, never a shadow caster', () => {
    expect(decide({ nodeVisible: false })).toEqual({ visible: false, shadowOnly: false })
    expect(
      decide({
        levelMode: 'solo',
        hasSelectedLevel: true,
        index: 2,
        selectedIndex: 1,
        nodeVisible: false,
      }),
    ).toEqual({ visible: false, shadowOnly: false })
    expect(
      decide({
        levelMode: 'solo',
        hasSelectedLevel: true,
        isSelected: true,
        index: 1,
        selectedIndex: 1,
        nodeVisible: false,
      }),
    ).toEqual({ visible: false, shadowOnly: false })
  })

  test('a level a construction reveal is playing on shows whatever the display hides', () => {
    const above = { hideAbove: true, hasSelectedLevel: true, selectedIndex: 0, index: 1 }
    expect(decide(above)).toEqual({ visible: true, shadowOnly: true })
    expect(decide({ ...above, revealing: true })).toEqual({ visible: true, shadowOnly: false })
    expect(
      decide({
        levelMode: 'solo',
        hasSelectedLevel: true,
        index: 0,
        selectedIndex: 1,
        revealing: true,
      }),
    ).toEqual({ visible: true, shadowOnly: false })
  })

  test('the reveal does not show a level the author hid', () => {
    expect(decide({ nodeVisible: false, revealing: true })).toEqual({
      visible: false,
      shadowOnly: false,
    })
  })
})

test('site-hosted canopy uses the building datum and preserves isolation, reveal and roof overlap', () => {
  const site = SiteNode.parse({})
  const building = BuildingNode.parse({ parentId: site.id, position: [0, 12, 0] })
  const ground = LevelNode.parse({ parentId: building.id, height: 4, level: 0 })
  const upper = LevelNode.parse({ parentId: building.id, height: 4, level: 1 })
  const roof = LevelNode.parse({
    parentId: building.id,
    height: 1,
    level: 2,
    metadata: { role: 'roof' },
    baseElevation: -1,
  })
  building.children = [ground.id, upper.id, roof.id]
  const shell = ItemNode.parse({
    parentId: site.id,
    transversal: 'envelope',
    asset: {
      id: 'skin',
      name: 'Skin',
      category: 'object',
      src: '/skin.glb',
      thumbnail: '',
      dimensions: [2, 12, 2],
    },
  })
  const nodes = Object.fromEntries(
    [site, building, ground, upper, roof, shell].map((n) => [n.id, n]),
  )
  const elevations = getLevelElevations(nodes)
  const root = new Group()
  const source = new Mesh(new BoxGeometry(2, 12, 2))
  source.castShadow = true
  root.position.y = 18
  root.add(source)
  sceneRegistry.nodes.set(shell.id, root)
  sceneRegistry.byType.item!.add(shell.id)
  const display = new StoreyPresentation()
  const solo = { levelMode: 'solo' as const, selectedLevelId: roof.id, hideAbove: false }
  const drawn = () =>
    source.children.filter((c) => c.layers.isEnabled(SCENE_LAYER)).map((c) => c.userData.storeyId)
  try {
    hideFromScene(source, 'isolated')
    display.update(nodes, elevations, solo, [])
    expect(drawn()).toEqual([])
    root.traverse((obj) => showInScene(obj, 'isolated'))
    expect(drawn()).toEqual([upper.id, roof.id])
    expect(source.children[0]!.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    display.update(nodes, elevations, solo, [ground.id])
    expect(drawn()).toEqual([ground.id, upper.id, roof.id])
    display.update(nodes, elevations, { ...solo, selectedLevelId: upper.id }, [])
    expect(drawn()).toEqual([upper.id, upper.id])
    display.update(nodes, elevations, { ...solo, hideAbove: true, levelMode: 'stacked' }, [])
    expect(drawn()).toEqual([ground.id, upper.id, upper.id, roof.id])
  } finally {
    display.dispose()
    sceneRegistry.nodes.delete(shell.id)
    sceneRegistry.byType.item!.delete(shell.id)
  }
  expect(source.layers.mask).toBe(1)
})
