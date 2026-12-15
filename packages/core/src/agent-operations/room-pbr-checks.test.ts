import { describe, expect, test } from 'bun:test'
import { type AnyNode, ColumnNode, SceneMaterial, SlabNode } from '../schema'
import { house, PAINT, PARQUET } from './__fixtures__/room-check-scenes'
import { type PbrCheckCode, roomLightingIssues, roomPbrCheckIssues } from './room-pbr-checks'
import { readRooms } from './room-readings'
import type { SceneNodes } from './types'
import { verifyScene } from './verify-scene'
import './room-pbr-checks'

type RawScene = {
  nodes: Record<string, any>
  materials: Record<string, SceneMaterial>
}

function makeCleanScene(overrides: { floor?: string } = {}): RawScene {
  const base = house({
    name: 'Living Room',
    floor: overrides.floor ?? PARQUET,
    walls: PAINT,
    skirting: true,
    ceiling: PAINT,
  })
  const nodes: Record<string, any> = { ...base.nodes }
  const zone = Object.values(nodes).find((n: any) => n.type === 'zone') as any
  const level = Object.values(nodes).find((n: any) => n.type === 'level') as any
  const building = Object.values(nodes).find((n: any) => n.type === 'building') as any
  const walls = Object.values(nodes).filter((n: any) => n.type === 'wall') as any[]
  const northWall = walls[0]!

  // Exterior window on the north wall so the room is daylit
  const win = {
    id: 'window_n',
    type: 'window',
    parentId: northWall.id,
    position: [2, 1.5, 0],
    wallT: 0.5,
    width: 1.6,
    height: 1.4,
  }
  nodes[win.id] = win
  northWall.children = [...(northWall.children ?? []), win.id]

  // Finished column
  const col = {
    id: 'column_1',
    type: 'column',
    name: 'Concrete Column',
    parentId: level.id,
    position: [2, 0, 2],
    slots: { column: 'library:concrete-plate' },
  }
  nodes[col.id] = col

  // Active ceiling luminaire inside the room
  const lamp = {
    id: 'item_lamp',
    type: 'item',
    name: 'Ceiling Pendant',
    parentId: level.id,
    position: [2, 2.5, 2],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    asset: {
      id: 'pendant',
      name: 'Pendant',
      category: 'lighting',
      dimensions: [0.5, 0.5, 0.5],
      interactive: {
        controls: [{ kind: 'toggle', label: 'Light' }],
        effects: [{ kind: 'light', color: '#ffe6c4', intensity: 40, distance: 6 }],
      },
    },
  }
  nodes[lamp.id] = lamp

  // Multi-slot authored script item with 1 textured wood + 1 physical steel + 1 emissive slot
  const table = {
    id: 'item_table',
    type: 'item',
    name: 'Authored Dining Table',
    parentId: level.id,
    position: [2, 0, 2],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    asset: { id: 'table', name: 'Table', category: 'furniture', dimensions: [1.8, 0.75, 0.9] },
    source: {
      kind: 'script',
      manifest: {
        slots: [
          { id: 'wood', name: 'wood', color: '#8b5a2b' },
          { id: 'metal', name: 'metal', color: '#333333' },
          { id: 'led', name: 'led', emissive: true },
        ],
      },
    },
    slots: {
      wood: PARQUET,
      metal: 'scene:mat_clean_metal',
    },
  }
  nodes[table.id] = table
  level.children = [...(level.children ?? []), col.id, lamp.id, table.id]

  const materials: Record<string, SceneMaterial> = {
    mat_clean_metal: {
      id: 'mat_clean_metal' as any,
      name: 'Brushed Steel',
      material: {
        preset: 'custom',
        properties: {
          color: '#9aa0a6',
          roughness: 0.28,
          metalness: 0.9,
          opacity: 1,
          transparent: false,
        },
      },
    } as any,
  }

  return {
    nodes: Object.assign(nodes, {
      __refs: {
        zoneId: zone.id,
        levelId: level.id,
        buildingId: building.id,
        northWallId: northWall.id,
      },
    }),
    materials,
  }
}

function cleanNodes(scene: RawScene): SceneNodes {
  const { __refs: _refs, ...rest } = scene.nodes
  return rest as SceneNodes
}

const codesOf = (scene: RawScene): PbrCheckCode[] =>
  roomPbrCheckIssues(cleanNodes(scene), { materials: scene.materials }).map((i) => i.type)

describe('room-pbr-checks', () => {
  test('M00: clean reference room produces zero findings', () => {
    expect(codesOf(makeCleanScene())).toEqual([])
  })

  test('M01: flat mapless floor material triggers only room_floor_flat_material', () => {
    const s = makeCleanScene({ floor: 'scene:mat_flat_floor' })
    s.materials.mat_flat_floor = {
      id: 'mat_flat_floor',
      name: 'Flat Grey Floor',
      material: {
        preset: 'custom',
        properties: { color: '#555555', roughness: 0.75, metalness: 0 },
      },
    } as any
    expect(codesOf(s)).toEqual(['room_floor_flat_material'])
  })

  test('M02: Patina community floor (library:mtl_*) produces zero findings', () => {
    const s = makeCleanScene({ floor: 'library:mtl_custom_terrazzo_01' })
    expect(codesOf(s)).toEqual([])
  })

  test('M03: unset column triggers only structure_slots_unset', () => {
    const s = makeCleanScene()
    s.nodes.column_1.slots = {}
    expect(codesOf(s)).toEqual(['structure_slots_unset'])
  })

  test('M04: standalone architectural slab without finish triggers structure_slots_unset', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.nodes.slab_terrace = SlabNode.parse({
      id: 'slab_terrace',
      name: 'Cantilever Terrace',
      parentId: levelId,
      plateRole: 'platform',
      polygon: [
        [0, 5],
        [4, 5],
        [4, 8],
        [0, 8],
      ],
    })
    expect(codesOf(s)).toEqual(['structure_slots_unset'])
  })

  test('M05: base autoFromWalls slab without finish does NOT false-positive', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.nodes.slab_extra_base = {
      id: 'slab_extra_base',
      type: 'slab',
      parentId: levelId,
      plateRole: 'base',
      autoFromWalls: true,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    }
    expect(codesOf(s)).toEqual([])
  })

  test('M06: unbound non-emissive script slot triggers only script_unbound_slots', () => {
    const s = makeCleanScene()
    delete s.nodes.item_table.slots.wood
    expect(codesOf(s)).toEqual(['script_unbound_slots'])
  })

  test('M07: multi-slot script bound exclusively to flat materials triggers script_all_flat_materials', () => {
    const s = makeCleanScene()
    s.materials.mat_flat_wood = {
      id: 'mat_flat_wood',
      name: 'Flat Brown',
      material: {
        preset: 'custom',
        properties: { color: '#7a5230', roughness: 0.72, metalness: 0 },
      },
    } as any
    s.nodes.item_table.slots.wood = 'scene:mat_flat_wood'
    expect(codesOf(s)).toEqual(['script_all_flat_materials'])
  })

  test('a mapped finish in another slot cannot hide missing textile sheen', () => {
    const s = makeCleanScene()
    const table = s.nodes.item_table
    table.source.manifest.slots = [{ id: 'seat', label: 'Velvet upholstery' }, { id: 'frame' }]
    table.slots = { seat: 'scene:mat_seat', frame: PARQUET }
    const props = { sheen: 0.8, sheenRoughness: 0.65, sheenColor: '#c59182' }
    const audit = (properties: Record<string, unknown>) => {
      s.materials.mat_seat = SceneMaterial.parse({
        id: 'mat_seat',
        name: 'Crimson',
        material: { texture: { url: '/weave.jpg' }, properties },
      })
      return roomPbrCheckIssues(cleanNodes(s), { materials: s.materials })
    }
    expect(audit({ ...props, sheenRoughness: undefined })).toMatchObject([
      {
        type: 'script_textile_missing_sheen',
        severity: 'warning',
        nodeIds: [table.id],
        details: { slots: [{ slot: 'seat', missing: ['sheenRoughness'] }] },
      },
    ])
    for (const invalid of [{ sheen: 0 }, { sheenColor: ' ' }, { sheenColor: '#000000' }]) {
      expect(audit({ ...props, ...invalid })[0]?.type).toBe('script_textile_missing_sheen')
    }
    expect(audit(props)).toEqual([])
  })

  test('single-slot rugs and scene textile names count, opaque refs and unrelated words do not', () => {
    const s = makeCleanScene()
    const table = s.nodes.item_table
    table.source.manifest.slots = [{ id: 'field' }]
    table.slots = { field: 'scene:mat_field' }
    s.materials.mat_field = SceneMaterial.parse({
      id: 'mat_field',
      name: 'Silk damask',
      material: { properties: { color: '#b18873', roughness: 0.9 } },
    })
    expect(codesOf(s)).toEqual(['script_textile_missing_sheen'])
    s.materials.mat_field.name = 'Sienna'
    table.name = 'Eight-point carpet'
    expect(codesOf(s)).toEqual(['script_textile_missing_sheen'])
    table.name = 'Corrugated metal curtain wall'
    expect(codesOf(s)).toEqual([])
    table.slots = { field: 'library:mtl_unknown' }
    table.source.manifest.slots[0].label = 'Curtain'
    expect(codesOf(s)).toEqual([])
    table.slots.field = 'scene:mat_field'
    expect(roomPbrCheckIssues(cleanNodes(s))).toEqual([])
    table.visible = false
    expect(codesOf(s)).toEqual([])
  })

  test('paper and leather do not become cloth from a substitute texture or a slot name', () => {
    const s = makeCleanScene()
    s.nodes.item_table.source.manifest.slots = [{ id: 'paper' }, { id: 'upholstery' }]
    s.nodes.item_table.slots = {
      paper: 'library:fabric-fabric008',
      upholstery: 'library:leather-leather005',
    }
    expect(codesOf(s)).toEqual([])
  })

  test('enclosed accommodation zones need a wall finish even without a separate floor plate', () => {
    const s = makeCleanScene()
    const zone = s.nodes[s.nodes.__refs.zoneId]
    Object.assign(zone, {
      name: 'Guest Bedroom',
      hasFloor: false,
      enclosureStatus: 'enclosed',
      wallMaterial: ' ',
    })
    const wallIssue = () =>
      roomPbrCheckIssues(cleanNodes(s), { materials: s.materials }).find(
        (i) => i.type === 'room_wall_material_unset',
      )
    expect(wallIssue()).toMatchObject({ severity: 'warning', nodeIds: [zone.id] })
    zone.wallMaterial = PAINT
    expect(wallIssue()).toBeUndefined()
    delete zone.wallMaterial
    zone.wallOverrides = zone.boundaryWallIds.map((wallId: string) => ({
      wallId,
      face: 'a',
      finish: PAINT,
    }))
    expect(wallIssue()).toBeUndefined()
    zone.wallOverrides.pop()
    expect(wallIssue()?.nodeIds).toEqual([zone.id])
    for (const change of [
      { visible: false },
      { name: 'Suite Bathroom' },
      { name: 'Suite • Reading Alcove' },
      { spaceRole: 'generic' },
      { enclosureStatus: 'open' },
      { roomType: 'porch' },
    ]) {
      s.nodes[zone.id] = { ...zone, ...change }
      expect(wallIssue()).toBeUndefined()
    }
  })

  test('Zone.wallMaterial enters the scalar PBR audit, including wall-only references', () => {
    const s = makeCleanScene()
    const zone = s.nodes[s.nodes.__refs.zoneId]
    zone.wallMaterial = 'scene:mat_wall'
    s.materials.mat_wall = SceneMaterial.parse({
      id: 'mat_wall',
      name: 'White plaster',
      material: { properties: { color: '#ffffff', roughness: 0.8 } },
    })
    expect(roomPbrCheckIssues(cleanNodes(s), { materials: s.materials })).toMatchObject([
      { type: 'material_unphysical_pbr', nodeIds: [zone.id] },
    ])
  })

  test('per-face wall overrides enter the PBR audit even with a physical wall default', () => {
    const s = makeCleanScene()
    const zone = s.nodes[s.nodes.__refs.zoneId]
    zone.wallOverrides = [
      { wallId: s.nodes.__refs.northWallId, face: 'a', finish: 'scene:mat_white' },
    ]
    s.materials.mat_white = SceneMaterial.parse({
      id: 'mat_white',
      name: 'White plaster',
      material: { properties: { color: '#ffffff', roughness: 0.8 } },
    })
    expect(roomPbrCheckIssues(cleanNodes(s), { materials: s.materials })).toMatchObject([
      { type: 'material_unphysical_pbr', nodeIds: [zone.id] },
    ])
  })

  test('M08: interior item with default preset-glass triggers script_interior_glass_hijack', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.nodes.item_vitrine = {
      id: 'item_vitrine',
      type: 'item',
      name: 'Hall of Armor',
      parentId: levelId,
      position: [2, 0, 2],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: { id: 'vitrine', name: 'Vitrine', category: 'decor', dimensions: [1, 2, 0.5] },
      source: { kind: 'script', manifest: { slots: [{ id: 'glass', transparent: true }] } },
      slots: { glass: 'library:preset-glass' },
    }
    expect(codesOf(s)).toEqual(['script_interior_glass_hijack'])
  })

  test('M09: interior item with custom smoked glass passes clean', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.materials.mat_smoked_glass = {
      id: 'mat_smoked_glass',
      name: 'Smoked Vitrine Glass',
      material: {
        preset: 'custom',
        properties: {
          color: '#1a2028',
          roughness: 0.06,
          metalness: 0,
          opacity: 0.25,
          transparent: true,
        },
      },
    } as any
    s.nodes.item_vitrine = {
      id: 'item_vitrine',
      type: 'item',
      name: 'Hall of Armor',
      parentId: levelId,
      position: [2, 0, 2],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: { id: 'vitrine', name: 'Vitrine', category: 'decor', dimensions: [1, 2, 0.5] },
      source: { kind: 'script', manifest: { slots: [{ id: 'glass', transparent: true }] } },
      slots: { glass: 'scene:mat_smoked_glass' },
    }
    expect(codesOf(s)).toEqual([])
  })

  test('M10: exterior glass item outside indoor zones passes clean', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.nodes.item_pool_fence = {
      id: 'item_pool_fence',
      type: 'item',
      name: 'Exterior Pool Balustrade',
      parentId: levelId,
      position: [15, 0, 15],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: { id: 'balustrade', name: 'Balustrade', category: 'decor', dimensions: [2, 1, 0.1] },
      source: { kind: 'script', manifest: { slots: [{ id: 'glass', transparent: true }] } },
      slots: { glass: 'library:preset-glass' },
    }
    expect(codesOf(s)).toEqual([])
  })

  test('checking more unlit rooms does not rescan the node record for openings', () => {
    const { nodes } = house(...Array.from({ length: 10 }, (_, i) => ({ name: `Bedroom ${i}` })))
    const rooms = readRooms(nodes)
    let scans = 0
    const tracked = new Proxy(nodes, {
      ownKeys(record) {
        scans++
        return Reflect.ownKeys(record)
      },
    })
    roomLightingIssues(tracked, rooms.slice(0, 1))
    const oneRoom = scans
    scans = 0
    const issues = roomLightingIssues(tracked, rooms)
    expect(issues[0]?.nodeIds).toHaveLength(10)
    expect(scans).toBe(oneRoom)
  })

  test('M11: daylit habitable room with no light triggers room_no_active_light', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    delete s.nodes.item_lamp
    s.nodes[levelId].children = s.nodes[levelId].children.filter((id: string) => id !== 'item_lamp')
    expect(codesOf(s)).toEqual(['room_no_active_light'])
  })

  test('M12: blind windowless room with no light triggers room_blind_no_light', () => {
    const s = makeCleanScene()
    const { levelId, northWallId } = s.nodes.__refs
    delete s.nodes.item_lamp
    delete s.nodes.window_n
    s.nodes[northWallId].children = s.nodes[northWallId].children.filter(
      (id: string) => id !== 'window_n',
    )
    s.nodes[levelId].children = s.nodes[levelId].children.filter((id: string) => id !== 'item_lamp')
    expect(codesOf(s)).toEqual(['room_blind_no_light'])
  })

  test('M13: blind room WITH active light passes clean', () => {
    const s = makeCleanScene()
    const { northWallId } = s.nodes.__refs
    delete s.nodes.window_n
    s.nodes[northWallId].children = s.nodes[northWallId].children.filter(
      (id: string) => id !== 'window_n',
    )
    expect(codesOf(s)).toEqual([])
  })

  test('procedural fixtures match the recipe name or the item name', () => {
    const s = makeCleanScene()
    const fixture = s.nodes.item_lamp
    fixture.type = 'procedural-item'
    fixture.name = 'Fixture'
    fixture.recipe = { name: 'Sconce' }
    delete fixture.asset
    expect(codesOf(s)).toEqual([])
    fixture.recipe.name = 'Fixture'
    expect(codesOf(s)).toEqual(['room_no_active_light'])
    fixture.name = 'Pendant'
    expect(codesOf(s)).toEqual([])
  })

  test('a wall fixture lights only its mounted side when specified', () => {
    const s = makeCleanScene()
    const fixture = s.nodes.item_lamp
    const wall = s.nodes[s.nodes.__refs.northWallId]
    fixture.parentId = wall.id
    fixture.wallT = 0.5
    fixture.position = [2, 1, 0]
    fixture.side = 'front'
    expect(codesOf(s)).toEqual([])
    fixture.side = 'back'
    expect(codesOf(s)).toEqual(['room_no_active_light'])
    delete fixture.side
    expect(codesOf(s)).toEqual([])
  })

  test.each(['floor', 'ceiling'])('audits a scene material used only by a %s region', (surface) => {
    const s = makeCleanScene()
    delete s.nodes.item_table.slots.metal
    const zone = s.nodes[s.nodes.__refs.zoneId]
    zone[surface] = {
      ...zone[surface],
      regions: [{ finish: 'scene:mat_clean_metal', polygon: zone.polygon }],
    }
    ;(s.materials.mat_clean_metal as any).material.properties.metalness = 0.5
    const issue = roomPbrCheckIssues(cleanNodes(s), { materials: s.materials }).find(
      (finding) => finding.type === 'material_unphysical_pbr',
    )
    expect(issue?.nodeIds).toContain(zone.id)
  })

  test('M14: semi-metallic scalar (metalness 0.5 without map) triggers material_unphysical_pbr', () => {
    const s = makeCleanScene()
    ;(s.materials.mat_clean_metal as any).material.properties.metalness = 0.5
    expect(codesOf(s)).toEqual(['material_unphysical_pbr'])
  })

  test('M15: dielectric albedo > 0.90 linear (#ffffff) triggers material_unphysical_pbr', () => {
    const s = makeCleanScene()
    s.materials.mat_white = {
      id: 'mat_white',
      name: 'Pure White',
      material: {
        preset: 'custom',
        properties: { color: '#ffffff', roughness: 0.85, metalness: 0 },
      },
    } as any
    s.nodes.item_table.slots.metal = 'scene:mat_white'
    expect(codesOf(s)).toEqual(['material_unphysical_pbr'])
  })

  test('M16: dielectric albedo < 0.015 linear (#0a0a0a) triggers material_unphysical_pbr', () => {
    const s = makeCleanScene()
    s.materials.mat_black = {
      id: 'mat_black',
      name: 'Vantablack',
      material: {
        preset: 'custom',
        properties: { color: '#0a0a0a', roughness: 0.8, metalness: 0 },
      },
    } as any
    s.nodes.item_table.slots.metal = 'scene:mat_black'
    expect(codesOf(s)).toEqual(['material_unphysical_pbr'])
  })

  test('M17: flat plastic dielectric roughness (0.40 without maps) triggers material_unphysical_pbr', () => {
    const s = makeCleanScene()
    s.materials.mat_plastic = {
      id: 'mat_plastic',
      name: 'Plastic Paint',
      material: {
        preset: 'custom',
        properties: { color: '#887766', roughness: 0.4, metalness: 0 },
      },
    } as any
    s.nodes.item_table.slots.metal = 'scene:mat_plastic'
    expect(codesOf(s)).toEqual(['material_unphysical_pbr'])
  })

  test('M18: textured material with neutral #ffffff tint does NOT false-positive', () => {
    const s = makeCleanScene()
    s.materials.mat_tex = {
      id: 'mat_tex',
      name: 'Textured Plaster',
      material: {
        preset: 'custom',
        properties: { color: '#ffffff', roughness: 0.45, metalness: 0 },
        texture: { url: 'https://cdn.example/plaster_albedo.jpg' },
      },
    } as any
    s.nodes.item_table.slots.metal = 'scene:mat_tex'
    expect(codesOf(s)).toEqual([])
  })

  test('M19: building-parented transversal item BELOW floor Y span does NOT falsely match upper indoor room', () => {
    const s = makeCleanScene()
    const { buildingId } = s.nodes.__refs
    s.nodes.item_viaduct = {
      id: 'item_viaduct',
      type: 'item',
      name: 'Cliff Viaduct Glass Rail',
      parentId: buildingId,
      transversal: 'structure',
      position: [2, -12, 2],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: { id: 'viaduct', name: 'Viaduct', category: 'structure', dimensions: [4, 5, 2] },
      source: { kind: 'script', manifest: { slots: [{ id: 'glass', transparent: true }] } },
      slots: { glass: 'library:preset-glass' },
    }
    s.nodes[buildingId].children = [...(s.nodes[buildingId].children ?? []), 'item_viaduct']
    expect(codesOf(s)).toEqual([])

    s.nodes.item_atrium = {
      id: 'item_atrium',
      type: 'item',
      name: 'Central Glass Shaft',
      parentId: buildingId,
      transversal: 'shaft',
      position: [2, 0, 2],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: { id: 'shaft', name: 'Shaft', category: 'structure', dimensions: [2, 6, 2] },
      source: { kind: 'script', manifest: { slots: [{ id: 'glass', transparent: true }] } },
      slots: { glass: 'library:preset-glass' },
    }
    s.nodes[buildingId].children = [...s.nodes[buildingId].children, 'item_atrium']
    expect(codesOf(s)).toEqual(['script_interior_glass_hijack'])
  })

  test('registers into verifyScene end-to-end and surfaces PBR issues', () => {
    const base = house({
      name: 'Living Room',
      floor: PARQUET,
      walls: PAINT,
      skirting: true,
      ceiling: PAINT,
    })
    const nodes: Record<string, any> = { ...base.nodes }
    const level = Object.values(nodes).find((n: any) => n.type === 'level') as any
    const bareCol = ColumnNode.parse({
      id: 'column_bare',
      name: 'Bare Column',
      parentId: level.id,
      position: [2, 0, 2],
    })
    nodes[bareCol.id] = bareCol
    level.children = [...(level.children ?? []), bareCol.id]
    const report = verifyScene(nodes as Record<string, AnyNode>, {}, {} as any) as {
      result?: { issues?: Array<{ type: string }> }
      issues?: Array<{ type: string }>
    }
    const issues = report.result?.issues ?? report.issues ?? []
    expect(issues.some((issue) => issue.type === 'structure_slots_unset')).toBe(true)
    expect(issues.some((issue) => issue.type === 'room_blind_no_light')).toBe(true)
  })

  test('M20: inline flat floor finish object triggers room_floor_flat_material', () => {
    const s = makeCleanScene()
    const { zoneId } = s.nodes.__refs
    s.nodes[zoneId].floor = {
      finish: {
        properties: { color: '#222431', roughness: 0.9, metalness: 0.02 },
      },
    }
    expect(codesOf(s)).toEqual(['room_floor_flat_material'])
  })

  test('M21: inline crushed-dark ceiling albedo (< 0.015 linear) triggers material_unphysical_pbr', () => {
    const s = makeCleanScene()
    const { zoneId } = s.nodes.__refs
    s.nodes[zoneId].ceiling = {
      regions: [
        {
          id: 'crushed_ceiling',
          finish: {
            properties: { color: '#1b1827', roughness: 0.9, metalness: 0 },
          },
          polygon: [
            [0, 0],
            [4, 0],
            [4, 4],
            [0, 4],
          ],
        },
      ],
    }
    const issues = roomPbrCheckIssues(cleanNodes(s), { materials: s.materials })
    expect(issues.map((i) => i.type)).toEqual(['material_unphysical_pbr'])
    expect(issues[0]!.details).toMatchObject({ byReason: { albedo_too_dark: 1 } })
  })

  test('M22: flat or unset roof covering triggers roof_material_flat_or_unset; textured or modeled covering passes', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    s.nodes.roof_1 = {
      id: 'roof_1',
      type: 'roof',
      name: 'Main Spire',
      parentId: levelId,
      children: ['rseg_1'],
    }
    s.nodes.rseg_1 = {
      id: 'rseg_1',
      type: 'roof-segment',
      parentId: 'roof_1',
      material: { properties: { color: '#421d35', roughness: 0.65, metalness: 0.25 } },
    }
    s.nodes[levelId].children = [...s.nodes[levelId].children, 'roof_1']
    expect(codesOf(s)).toEqual(['roof_material_flat_or_unset'])

    // Textured library covering passes
    delete s.nodes.rseg_1.material
    s.nodes.rseg_1.topMaterialPreset = 'library:roof-claytiles'
    expect(codesOf(s)).toEqual([])

    // Modeled 3D RoofCovering passes even with plain color
    delete s.nodes.rseg_1.topMaterialPreset
    s.nodes.rseg_1.materialPreset = 'library:preset-beige'
    s.nodes.rseg_1.covering = {
      profile: 'slate',
      width: 0.3,
      course: 0.32,
      relief: 0.008,
      distance: 20,
    }
    expect(codesOf(s)).toEqual([])
  })

  test('M23: multi-slot unbound procedural-item triggers procedural_item_all_flat; textured slot or lightweight fixture passes', () => {
    const s = makeCleanScene()
    const { levelId } = s.nodes.__refs
    // Lightweight recipe fixture without recipe.slots should not false-positive
    s.nodes.proc_simple = {
      id: 'procedural-item_simple',
      type: 'procedural-item',
      name: 'Simple Prop',
      parentId: levelId,
      position: [2, 0, 2],
      rotation: [0, 0, 0],
      recipe: { name: 'Bench' },
      slots: {},
    }
    s.nodes[levelId].children.push('procedural-item_simple')
    expect(codesOf(s)).toEqual([])

    // Multi-slot recipe left unbound triggers warning
    s.nodes.proc_heavy = {
      id: 'procedural-item_heavy',
      type: 'procedural-item',
      name: 'Gothic Canopy Bed',
      parentId: levelId,
      position: [2, 0, 2],
      rotation: [0, 0, 0],
      recipe: {
        name: 'gothic bed',
        slots: [
          { id: 'm0', label: 'frame', color: '#2b1b18' },
          { id: 'm1', label: 'drape', color: '#6b121c' },
          { id: 'm2', label: 'flame', finish: 'emissive' },
        ],
      },
      slots: {},
    }
    s.nodes[levelId].children.push('procedural-item_heavy')
    expect(codesOf(s)).toEqual(['procedural_item_all_flat'])

    // Binding one opaque slot to textured PBR clears it
    s.nodes.proc_heavy.slots.m0 = PARQUET
    expect(codesOf(s)).toEqual([])
  })

  test('M24: 3-room flat envelope triggers scene_envelope_all_flat and bare site emits site_terrain_unshaped (info)', () => {
    const three = house(
      {
        name: 'Hall',
        floor: 'library:preset-greige',
        walls: 'library:preset-charcoal',
        outside: 'library:preset-charcoal',
        skirting: true,
        ceiling: PAINT,
      },
      {
        name: 'Dining',
        floor: 'library:preset-greige',
        walls: 'library:preset-charcoal',
        outside: 'library:preset-charcoal',
        skirting: true,
        ceiling: PAINT,
      },
      {
        name: 'Library',
        floor: 'library:preset-greige',
        walls: 'library:preset-charcoal',
        outside: 'library:preset-charcoal',
        skirting: true,
        ceiling: PAINT,
      },
    )
    const nodes: Record<string, any> = { ...three.nodes }
    const level = Object.values(nodes).find((n: any) => n.type === 'level') as any
    const building = Object.values(nodes).find((n: any) => n.type === 'building') as any
    // Mark exterior faces explicitly so at least 8 exterior wall faces exist
    for (const n of Object.values(nodes) as any[]) {
      if (n.type === 'wall') n.backSide = 'exterior'
    }
    // Add lights in each room so lighting checks stay clean
    for (let i = 0; i < 3; i++) {
      const id = `item_light_${i}`
      nodes[id] = {
        id,
        type: 'item',
        parentId: level.id,
        position: [i * 5 + 2, 2.5, 2],
        rotation: [0, 0, 0],
        asset: {
          id: 'lamp',
          name: 'Lamp',
          category: 'lighting',
          interactive: { effects: [{ kind: 'light', color: '#ffd9b3', intensity: 20 }] },
        },
      }
      level.children.push(id)
    }
    nodes.site_0 = {
      id: 'site_0',
      type: 'site',
      name: 'Site',
      children: [building.id],
    }
    building.parentId = 'site_0'

    const issues = roomPbrCheckIssues(nodes as SceneNodes)
    const codes = issues.map((i) => i.type)
    expect(codes).toContain('room_floor_flat_material')
    expect(codes).toContain('scene_envelope_all_flat')
    expect(codes).toContain('site_terrain_unshaped')
    expect(issues.find((i) => i.type === 'site_terrain_unshaped')?.severity).toBe('info')

    // Adding bare decorative props on a flat site plane does NOT resolve site_terrain_unshaped
    nodes.site_0.children.push('item_prop_0')
    nodes.item_prop_0 = { id: 'item_prop_0', type: 'item', parentId: 'site_0' }
    expect(roomPbrCheckIssues(nodes as SceneNodes).map((i) => i.type)).toContain(
      'site_terrain_unshaped',
    )

    // Adding plain interior slabs or storey stairs on a level does NOT resolve site_terrain_unshaped
    nodes.slab_interior_0 = {
      id: 'slab_interior_0',
      type: 'slab',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    }
    nodes.stair_interior_0 = {
      id: 'stair_interior_0',
      type: 'stair',
      parentId: level.id,
      fromLevelId: level.id,
      toLevelId: 'level_upper',
    }
    level.children.push('slab_interior_0', 'stair_interior_0')
    expect(roomPbrCheckIssues(nodes as SceneNodes).map((i) => i.type)).toContain(
      'site_terrain_unshaped',
    )

    // Level-hosted add_site_surface flatwork resolves site_terrain_unshaped
    nodes.slab_patio_0 = {
      id: 'slab_patio_0',
      type: 'slab',
      parentId: level.id,
      metadata: { flatwork: 'patio' },
    }
    level.children.push('slab_patio_0')
    expect(roomPbrCheckIssues(nodes as SceneNodes).map((i) => i.type)).not.toContain(
      'site_terrain_unshaped',
    )
    level.children.pop()
    delete nodes.slab_patio_0

    // Level-hosted ground-footed add_steps resolves site_terrain_unshaped
    nodes.stair_steps_0 = {
      id: 'stair_steps_0',
      type: 'stair',
      parentId: level.id,
      fromLevelId: level.id,
      toLevelId: null,
      supportSlabId: 'ground',
    }
    level.children.push('stair_steps_0')
    expect(roomPbrCheckIssues(nodes as SceneNodes).map((i) => i.type)).not.toContain(
      'site_terrain_unshaped',
    )
    level.children.pop()
    delete nodes.stair_steps_0

    // Adding structural landscape (terrain/tree/rock/surface) and one textured floor resolves both checks
    nodes.site_0.children.push('tree_0')
    nodes.tree_0 = { id: 'tree_0', type: 'tree', parentId: 'site_0' }
    const firstZone = Object.values(nodes).find((n: any) => n.type === 'zone') as any
    firstZone.floor = { finish: PARQUET }
    const afterCodes = roomPbrCheckIssues(nodes as SceneNodes).map((i) => i.type)
    expect(afterCodes).not.toContain('scene_envelope_all_flat')
    expect(afterCodes).not.toContain('site_terrain_unshaped')
  })
})
