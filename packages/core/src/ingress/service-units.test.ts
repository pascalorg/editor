import { expect, test } from 'bun:test'
import { activationVersions, familyVersionFields } from './family-versions'
import { normalizeScene, upgradeFamilies } from './normalize-scene'
import { upgradeServiceProfile, upgradeSiteUnits } from './service-units'

test('a stored reducer, its parameters, repeated rows and dormant overrides change units together', () => {
  const reducer = {
    diameter: 10,
    diameter2: 7,
    width2: 12,
    height2: 9,
    angle: 45,
    panelHeight: 0.25,
  }
  const row = { paramOverrides: { width2: 16, angle: 60 } }
  const source = {
    ...reducer,
    params: { height2: 5 },
    placements: { rows: [row], retainedOverrides: { parked: row } },
  }
  const converted = upgradeServiceProfile('duct-fitting', source)
  const expectedRow = { paramOverrides: { width2: 16 * 0.0254, angle: 60 } }
  expect(converted).toEqual({
    diameter: 10 * 0.0254,
    diameter2: 7 * 0.0254,
    width: 14 * 0.0254,
    height: 8 * 0.0254,
    width2: 12 * 0.0254,
    height2: 9 * 0.0254,
    angle: 45,
    panelHeight: 0.25,
    params: { height2: 5 * 0.0254 },
    placements: { rows: [expectedRow], retainedOverrides: { parked: expectedRow } },
  })
  expect(source.placements.retainedOverrides.parked.paramOverrides.width2).toBe(16)
  expect(upgradeServiceProfile('lineset', {})).toEqual({
    suctionDiameter: 0.875 * 0.0254,
    liquidDiameter: 0.375 * 0.0254,
  })
})

test('site areas, contours and design lengths use their respective source units exactly once', () => {
  const source = {
    sightTriangleFt: 10,
    contourIntervalIn: 6,
    parcel: { lotAreaSqFt: 1000, address: 'A' },
    terrainContours: { intervalFt: 2, lines: [{ elevationFt: -5, points: [[1, 3]] }] },
  }
  const site = upgradeSiteUnits(source)
  expect(site).toEqual({
    sightTriangle: 10 * 0.3048,
    contourInterval: 6 * 0.0254,
    parcel: { lotArea: 1000 * 0.09290304, address: 'A' },
    terrainContours: {
      interval: 2 * 0.3048,
      lines: [{ elevation: -5 * 0.3048, points: [[1, 3]] }],
    },
  })
  expect(upgradeSiteUnits(site)).toEqual(site)
  expect(() => upgradeSiteUnits({ ...source, contourInterval: 6 })).toThrow('contradictory')
})

test('the last inch writer upgrades a survey, a reducer and a refrigerant line together', () => {
  const site = {
    type: 'site',
    id: 'site_survey',
    children: ['building_home'],
    parcel: { lotAreaSqFt: 900 },
    terrainContours: {
      datum: 'NAVD88',
      intervalFt: 2,
      lines: [
        {
          elevationFt: -1,
          points: [
            [0, 0],
            [0, 2],
          ],
        },
      ],
    },
  }
  const reducer = {
    type: 'duct-fitting',
    id: 'duct-fitting_reducer',
    parentId: 'level_main',
    fittingType: 'reducer',
    position: [1, 2, 3],
    diameter: 12,
    diameter2: 8,
  }
  const line = {
    type: 'lineset',
    id: 'lineset_pair',
    parentId: 'level_main',
    path: [
      [1, 0, 2],
      [3, 0, 2],
    ],
    liquidDiameter: 0.375,
  }
  const source = {
    ...familyVersionFields(activationVersions({})),
    nodes: {
      [site.id]: site,
      building_home: {
        id: 'building_home',
        type: 'building',
        parentId: site.id,
        children: ['level_main'],
      },
      level_main: {
        id: 'level_main',
        type: 'level',
        parentId: 'building_home',
        children: [reducer.id, line.id],
      },
      [reducer.id]: reducer,
      [line.id]: line,
    },
    rootNodeIds: [site.id],
  }
  const { scene } = normalizeScene(source, { strict: true })
  expect(scene.nodes[site.id]).toMatchObject({
    parcel: { lotArea: 900 * 0.09290304 },
    terrainContours: {
      datum: 'NAVD88',
      interval: 2 * 0.3048,
      lines: [
        {
          elevation: -0.3048,
          points: [
            [0, 0],
            [0, 2],
          ],
        },
      ],
    },
  })
  expect(scene.nodes[reducer.id]).toMatchObject({
    position: reducer.position,
    diameter: 12 * 0.0254,
    diameter2: 8 * 0.0254,
  })
  expect(scene.nodes[line.id]).toMatchObject({
    path: line.path,
    liquidDiameter: 0.375 * 0.0254,
    suctionDiameter: 0.875 * 0.0254,
  })
  const saved = JSON.parse(JSON.stringify(scene))
  expect(normalizeScene(saved, { strict: true }).scene).toEqual(scene)
})

test('a held class crosses the element version boundary without becoming a native profile', () => {
  for (const bimClass of ['pipe-segment', 'pipe-fitting', 'duct-segment', 'duct-fitting']) {
    const item = {
      id: 'element_example',
      type: 'element',
      bimClass,
      containedIn: null,
      params: { diameter: 22 },
      shapeSource: { kind: 'none' },
    }
    const { scene } = normalizeScene(
      { nodes: { [item.id]: item }, rootNodeIds: [item.id] },
      { strict: true },
    )
    expect(scene.nodes[item.id]).toMatchObject({
      type: bimClass,
      params: { diameter: 22 },
      shapeSource: { kind: 'none' },
    })
    expect(JSON.stringify(normalizeScene(scene, { strict: true }).scene)).toBe(
      JSON.stringify(scene),
    )
  }
})

test('the SI checkpoint and reload retain historical IDs, poses and documentation-only rooms', () => {
  const nodes = {
    site: { id: 'site', type: 'site', children: ['building'], sightTriangleFt: 15 },
    building: {
      id: 'building',
      type: 'building',
      parentId: 'site',
      children: ['level_one'],
      position: [9, 0, 4],
    },
    level_one: {
      id: 'level_one',
      type: 'level',
      parentId: 'building',
      children: ['zone_notes', 'pipe-trap_one'],
    },
    zone_notes: { id: 'zone_notes', type: 'zone', name: 'Ward', parentId: 'level_one' },
    'pipe-trap_one': {
      id: 'pipe-trap_one',
      type: 'pipe-trap',
      parentId: 'level_one',
      position: [1, 2, 3],
      diameter: 2,
    },
  }
  for (const versions of [{}, familyVersionFields(activationVersions({}))]) {
    const source = { ...versions, rootNodeIds: ['site'], nodes }
    const upgraded = normalizeScene(source, { strict: true }).scene
    const reloaded = normalizeScene(JSON.parse(JSON.stringify(upgraded)), { strict: true }).scene
    expect(reloaded.quarantine).toBeUndefined()
    expect(Object.keys(reloaded.nodes).sort()).toEqual(Object.keys(nodes).sort())
    expect(reloaded.nodes.site).toMatchObject({ sightTriangle: 15 * 0.3048 })
    expect(reloaded.nodes.building).toMatchObject({ position: [9, 0, 4] })
    expect(reloaded.nodes.zone_notes).toMatchObject(nodes.zone_notes)
    expect(reloaded.nodes['pipe-trap_one']).toMatchObject({
      diameter: 2 * 0.0254,
      position: [1, 2, 3],
    })
    expect(() => upgradeFamilies(reloaded)).toThrow('site')
  }
})

test('stored general type overrides survive activation and reload without authorizing new ones', () => {
  const type = {
    id: 'element-type_proxy',
    type: 'element-type',
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'none' },
  }
  const occurrence = {
    id: 'element_column',
    type: 'element',
    bimClass: 'column',
    containedIn: null,
    typeId: type.id,
  }
  const source = {
    ...familyVersionFields(activationVersions({})),
    nodes: { [type.id]: type, [occurrence.id]: occurrence },
    rootNodeIds: [type.id, occurrence.id],
  }
  const upgraded = normalizeScene(source, { strict: true }).scene
  const reloaded = normalizeScene(JSON.parse(JSON.stringify(upgraded)), { strict: true }).scene
  const { bimClass, ...fields } = occurrence
  expect(reloaded.nodes[occurrence.id]).toMatchObject({ ...fields, type: bimClass })
  expect(reloaded.nodes[occurrence.id]).not.toHaveProperty('bimClass')
  expect(reloaded.nodes[type.id]).toMatchObject(type)
  expect(() => upgradeFamilies(reloaded)).toThrow('class mismatch')
})
