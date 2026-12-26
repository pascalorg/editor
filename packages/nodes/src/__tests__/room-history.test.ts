import { expect, test } from 'bun:test'
import {
  type AnyNode,
  area,
  BuildingNode,
  cloneNodesInto,
  computeRoomVolume,
  deriveZoneQuantityReport,
  difference,
  formatLinearMeasurement,
  formatVolumeLabel,
  initSpaceDetectionSync,
  LevelNode,
  type Ring,
  RoofNode,
  RoofSegmentNode,
  SceneDocument,
  SiteNode,
  SlabNode,
  union,
  ZoneNode,
} from '@pascal-app/core'
import { createSceneEnvironment, createSceneStore } from '@pascal-app/core/runtime'
import { roomSchedule } from '@pascal-app/editor'
import { buildIfcExport } from '@pascal-app/ifc-converter/export'
import { roomLabelEntries } from '@pascal-app/viewer/ui'
import { formatConstructionLength } from '../shared/construction-length'
import { zoneRenderDefinition } from '../zone/definition.render'
import { buildZoneFloorplan } from '../zone/floorplan'
import { zoneTopIntent } from '../zone/intent'
import { zoneParametrics } from '../zone/parametrics'
import { buildRoomFloorplanSchedule } from '../zone/room-documentation'

const square = (half: number, x = 0): Ring => [
  [x - half, -half],
  [x + half, -half],
  [x + half, half],
  [x - half, half],
]
const level = (id: string, order: number, height: number) =>
  LevelNode.parse({ id, parentId: 'building_1', level: order, height, children: ['slab_' + id] })
const plate = (l: LevelNode) =>
  SlabNode.parse({ id: 'slab_' + l.id, parentId: l.id, polygon: square(10) })
function fixture() {
  const levels = [level('level_base', 0, 3), level('level_upper', 2, 3.5)]
  const room = ZoneNode.parse({
    id: 'zone_hall',
    name: 'Hall',
    spaceRole: 'room',
    parentId: levels[0]!.id,
    polygon: square(2),
    top: { value: 2.6 },
  })
  levels[0]!.children.push(room.id)
  const upper = ZoneNode.parse({
    ...room,
    id: 'zone_upper',
    name: 'Study',
    parentId: levels[1]!.id,
    polygon: square(2, 2),
  })
  levels[1]!.children.push(upper.id)
  const site = SiteNode.parse({ id: 'site_1', children: ['building_1'] })
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: site.id,
    children: levels.map((l) => l.id),
  })
  const all = [site, building, ...levels, ...levels.map(plate), room, upper]
  return {
    ...new SceneDocument().snapshot(),
    nodes: Object.fromEntries(all.map((n) => [n.id, n])),
    rootNodeIds: [site.id],
  }
}

function verify(nodes: Record<string, AnyNode>) {
  const rooms = Object.values(nodes).filter((n): n is ZoneNode => n.type === 'zone')
  const shapes = rooms.map((room) => computeRoomVolume(room, nodes)!)
  expect(rooms.length).toBeGreaterThan(0)
  for (const slab of Object.values(nodes)) {
    if (slab.type !== 'slab' || slab.support === 'open') continue
    const rings = shapes.flatMap((v) => v.section(slab.parentId!))
    const cuts = rings.length ? union(rings) : []
    const holes = slab.holes.length ? union(slab.holes) : []
    expect(area(difference(cuts, holes))).toBeLessThan(0.001)
    expect(area(difference(holes, cuts))).toBeLessThan(0.001)
    expect(area([{ outer: slab.polygon, holes: slab.holes }])).toBeCloseTo(400 - area(cuts), 3)
  }
  const rows = roomSchedule(nodes).rows
  const { ifc } = buildIfcExport({ nodes, collections: {}, projectName: 'Room history' })
  const quantities = ifc.split('IFCSPACE(').slice(1)
  expect(quantities).toHaveLength(rooms.length)
  for (const [i, room] of rooms.entries()) {
    const v = shapes[i]!
    const input = { siblings: [room], nodes, levelId: room.parentId!, unit: 'metric' as const }
    const levelData = zoneRenderDefinition.computeFloorplanLevelData!(input)
    const drawing = buildZoneFloorplan(room, {
      levelData,
      resolve: (id: string) => nodes[id],
    } as never)
    const report = deriveZoneQuantityReport(room, nodes)
    const strokes =
      drawing?.kind === 'group'
        ? drawing.children.filter((c) => c.kind === 'polygon' || c.kind === 'path')
        : []
    if (v.cut) {
      expect(strokes).toHaveLength(v.footprint.length)
      for (const [index, part] of v.footprint.entries()) {
        const outline = strokes[index]!
        if (part.holes.length) expect(outline.kind).toBe('path')
        else expect(outline.kind === 'polygon' && outline.points).toEqual(part.outer)
      }
    }
    if (v.cut) {
      expect(report.footprint).toEqual(v.footprint)
      const edges = report.footprint.flatMap(({ outer, holes }) => [outer, ...holes]).flat()
      expect(report.edgeLengths).toHaveLength(edges.length)
    }
    expect(report.footprintArea).toBeCloseTo(v.floorArea, 5)
    expect(rows.find((r) => r.id === room.id)?.area).toBeCloseTo(v.floorArea, 5)
    expect(buildRoomFloorplanSchedule(input)?.rows[0]?.cells.area).toBe(
      v.floorArea.toFixed(2) + ' m²',
    )
    const [pill] = roomLabelEntries([], [room], undefined, nodes)
    expect(pill?.area).toBeCloseTo(v.floorArea, 5)
    if (v.cut) {
      expect(pill?.polygon).toEqual(v.footprint[0]!.outer)
      expect(pill?.islands ?? []).toEqual(v.footprint.slice(1))
    }
    expect(JSON.stringify(drawing)).toContain(
      'CH: ' + formatConstructionLength(v.meanClearHeight, 'metric', 'editor'),
    )
    expect(buildRoomFloorplanSchedule(input)?.rows[0]?.cells.ceilingHeight).toBe(
      formatConstructionLength(v.meanClearHeight, 'metric', 'document'),
    )
    expect(rows.find((r) => r.id === room.id)?.ceilingHeight).toBeCloseTo(v.meanClearHeight, 5)
    const panel = (key: string) =>
      zoneParametrics.target!.value(room, key, { sceneApi: { nodes: () => nodes } } as never)
    const fmt = (y: number) => formatLinearMeasurement(y, 'metric', 'meters')
    expect(zoneTopIntent.heightText!(room, nodes, fmt)?.values).toEqual(
      v.sloped
        ? { average: fmt(v.meanClearHeight), highest: fmt(v.maxClearHeight) }
        : (undefined as never),
    )
    expect(panel('volume')).toBe(formatVolumeLabel(v.volume, 'metric', 2))
    const space = quantities.find((q) => q.split(';')[0]!.includes("'" + room.name + "'"))!
    for (const [key, expected] of [
      ['Height', v.meanClearHeight],
      ['NetVolume', v.volume],
      ['NetFloorArea', v.floorArea],
    ] as const) {
      const value = space.match(
        new RegExp("IFCQUANTITY[A-Z]+\\('" + key + "',\\$,\\$,([^,]+),"),
      )?.[1]
      expect(Number(value), key).toBeCloseTo(expected, 4)
    }
  }
}

test('two editors keep cuts, labels, panel, schedules and IfcSpace in step through replay and reload', () => {
  let seed = 8271
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const start = fixture()
  const people = ['A', 'B'].map((label) => {
    const env = createSceneEnvironment(label)
    const store = createSceneStore(env)
    store.setState({ ...start, dirtyNodes: new Set(), readOnly: false })
    const stop = initSpaceDetectionSync(store, {
      getState: () => ({ spaces: {}, setSpaces: () => {} }),
    })
    return { store, stop, env }
  })
  const [a, b] = people.map((p) => p.store) as [
    (typeof people)[number]['store'],
    (typeof people)[number]['store'],
  ]
  const read = () => a.document.snapshot()
  function check() {
    const saved = JSON.parse(JSON.stringify(read()))
    expect(b.document.snapshot()).toEqual(read())
    const reloaded = new SceneDocument(saved)
    expect(JSON.parse(JSON.stringify(reloaded.snapshot()))).toEqual(saved)
    verify(read().nodes)
  }
  function step(who: typeof a, edit: () => void) {
    const peer = who === a ? b : a
    const patches: Parameters<typeof peer.document.apply>[0][] = []
    const unsubscribe = who.document.subscribe((c) => patches.push(c.patch))
    try {
      edit()
    } finally {
      unsubscribe()
    }
    const mirror = new SceneDocument(peer.document.snapshot())
    for (const patch of patches)
      mirror.apply(patch, mirror.revision(), { origin: 'host', history: 'ignore' })
    peer.transaction(() => peer.setState(mirror.snapshot()), { origin: 'host', history: 'ignore' })
    check()
  }
  const change = (who: typeof a, top: ZoneNode['top']) =>
    step(who, () => who.getState().updateNode('zone_hall', { top }))
  const replay = (who: typeof a) => {
    for (const action of ['undo', 'redo'] as const)
      step(who, () => who.temporal.getState()[action]())
  }
  try {
    check()
    change(a, { value: 4 + random() })
    // A hole, two disjoint pieces, then the original edge notch.
    const width = 3 + random()
    for (const polygon of [
      square(width),
      square(width).map(([x, y]): [number, number] => [x + 0.25, y / 2]),
      square(2, 2),
    ])
      step(b, () => b.getState().updateNode('zone_upper', { polygon }))
    const mezz = ZoneNode.parse({
      id: 'zone_gallery',
      name: 'Gallery',
      parentId: 'level_base',
      spaceRole: 'room',
      hostZoneId: 'zone_hall',
      polygon: square(1),
      floor: { support: 'open', elevation: 1.4 },
    })
    step(b, () => b.getState().createNode(mezz, mezz.parentId))
    step(b, () => b.getState().updateNode(mezz.id, { top: { value: 4 + random() } }))
    replay(b)
    step(a, () => a.getState().updateNode('level_base', { height: 7 }))
    change(b, { value: 2.5 })
    step(b, () => b.getState().updateNode(mezz.id, { top: { value: 2.6 } }))
    replay(a)
    step(a, () => a.getState().updateNode('level_base', { height: 3 }))
    const mid = level('level_mid', 1, 2 + random())
    step(a, () =>
      a
        .getState()
        .createNodes([mid, plate(mid)].map((node) => ({ node, parentId: node.parentId }))),
    )
    replay(a)
    step(b, () =>
      b.getState().updateNodes([
        { id: mid.id, data: { level: 2 } },
        { id: 'level_upper', data: { level: 1 } },
      ]),
    )
    replay(b)
    const roof = RoofNode.parse({ id: 'roof_1', parentId: 'level_base', position: [0, 1.1, 0] })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: roof.id,
      width: 6,
      depth: 6,
      pitch: 42 + random() * 4,
      roofType: 'gable',
      wallHeight: 0,
      overhang: 0,
    })
    step(a, () =>
      a.getState().createNodes([roof, segment].map((node) => ({ node, parentId: node.parentId }))),
    )
    const link = { target: roof.id, feature: 'underside' as const, offset: 0 }
    change(b, link)
    replay(a)
    change(b, link)
    const source = read().nodes
    const original = source.zone_hall as ZoneNode
    const landed = { ...original, polygon: square(2, -(6 + random())) }
    const clone = cloneNodesInto(
      [landed],
      { rootId: original.id, parentId: original.parentId },
      (id) => source[id],
    ).nodes[0] as ZoneNode
    expect(clone.top).toEqual({ value: computeRoomVolume(original, source)!.meanTopY })
    step(b, () => b.getState().createNode({ ...clone, name: 'Loft' }, original.parentId))
    replay(b)
    step(a, () => a.getState().updateNode(roof.id, { position: [0, 2 + random(), 0.25] }))
    replay(a)
    step(b, () => b.getState().deleteNode(roof.id))
    replay(b)
    change(a, { target: 'level_base', feature: 'top', offset: -0.3 })
    const nodes = read().nodes
    const [copy] = cloneNodesInto(
      [nodes.zone_hall!],
      { rootId: 'zone_hall', parentId: mid.id },
      (id) => nodes[id],
    ).nodes
    step(b, () =>
      b
        .getState()
        .createNode({ ...copy!, name: 'Library', polygon: square(1, 6) } as ZoneNode, mid.id),
    )
    replay(b)
    for (let i = 0; i < 10; i++) {
      const who = random() < 0.5 ? a : b
      change(
        who,
        random() < 0.5
          ? { value: 2 + random() * 6 }
          : { target: 'level_base', feature: 'top', offset: random() * 4 },
      )
      if (random() < 0.6) replay(who)
    }
  } finally {
    for (const p of people) {
      p.stop()
      p.env.dispose()
    }
  }
}, 120_000)
