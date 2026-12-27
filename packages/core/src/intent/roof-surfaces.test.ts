import { expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { FAMILY_VERSIONS } from '../ingress/family-versions'
import { normalizeScene } from '../ingress/normalize-scene'
import { BoxVentNode } from '../schema/nodes/box-vent'
import { DormerNode } from '../schema/nodes/dormer'
import { GutterNode } from '../schema/nodes/gutter'
import { RidgeVentNode } from '../schema/nodes/ridge-vent'
import { getRoofSegmentSurfaceY, RoofSegmentNode } from '../schema/nodes/roof-segment'
import { SkylightNode } from '../schema/nodes/skylight'
import { derivedParts } from './derived'
import { roofSurfaceLines } from './roof-lines'
import { evaluateSurface, roofSurfaceFeatureAt } from './surface-charts'
import { resolveNodeSurfacePose } from './surface-placement'

test('roof line identities are unique and ridge/eave followers retain their run after host edits', () => {
  for (const roofType of ['gable', 'hip', 'gambrel', 'mansard', 'dutch', 'shed'] as const) {
    const host = RoofSegmentNode.parse({ roofType, width: 10, depth: 6, pitch: 30 })
    const lines = roofSurfaceLines(host)
    expect(new Set(lines.map((l) => l.feature)).size).toBe(lines.length)
    for (const line of lines) {
      const binding = {
        target: host.id,
        feature: line.feature,
        u: 1.25,
        v: 0,
        offset: 0,
        pose: 'vertical' as const,
      }
      const node = line.feature.startsWith('ridge:')
        ? RidgeVentNode.parse({
            parentId: host.id,
            roofSegmentId: host.id,
            surfaceBinding: binding,
          })
        : GutterNode.parse({ parentId: host.id, roofSegmentId: host.id, surfaceBinding: binding })
      const doc = new SceneDocument()
      doc.transact({ origin: 'local' }, (tx) => tx.createNodes([{ node: host }, { node }]))
      const changed = { ...host, pitch: 45, width: 12, depth: 8 }
      doc.transact({ origin: 'local' }, (tx) =>
        tx.updateNode(host.id, {
          pitch: changed.pitch,
          width: changed.width,
          depth: changed.depth,
        }),
      )
      const after = doc.get(node.id) as typeof node
      expect(after.surfaceBinding).toEqual(binding)
      expect(after.position).toEqual(evaluateSurface(changed, line.feature, 1.25, 0).position)
      expect(after.rotation).toBeCloseTo(
        roofSurfaceLines(changed).find((l) => l.feature === line.feature)!.rotation,
      )
      expect(derivedParts(after).rotation).toEqual(['*'])
    }
  }
})

test('normal scalar roof poses face downhill, vertical poses retain yaw, unavailable roofs reject', () => {
  const host = RoofSegmentNode.parse({ roofType: 'hip', width: 10, depth: 6, pitch: 30 })
  for (const [x, z, yaw] of [
    [0, 2, 0],
    [0, -2, Math.PI],
    [4, 0, Math.PI / 2],
    [-4, 0, -Math.PI / 2],
  ]) {
    const feature = roofSurfaceFeatureAt(host, [x!, 0, z!])!
    const node = BoxVentNode.parse({ rotation: 0.7 })
    const binding = { target: host.id, feature, u: x!, v: z!, pose: 'normal' as const, offset: 0 }
    const pose = resolveNodeSurfacePose(node, binding, host.id, { [host.id]: host })
    expect(Math.cos(pose.rotation as number)).toBeCloseTo(Math.cos(yaw!))
    expect(Math.sin(pose.rotation as number)).toBeCloseTo(Math.sin(yaw!))
    expect(
      resolveNodeSurfacePose(node, { ...binding, pose: 'vertical' }, host.id, { [host.id]: host })
        .rotation,
    ).toBe(0.7)
  }
  expect(roofSurfaceFeatureAt(host, [20, 0, 0])).toBeUndefined()
  expect(roofSurfaceFeatureAt({ ...host, roofSystem: 'glazed' }, [0, 0, 0])).toBeUndefined()
  expect(
    roofSurfaceLines({ ...host, roofType: 'flat' }).some((l) => l.feature.startsWith('ridge:')),
  ).toBe(false)
})

test('legacy roof schemas upgrade without inventing a binding or changing a turned opening', () => {
  const skylight = SkylightNode.parse({ rotation: 0.73, position: [1, 2, 3] })
  const { scene } = normalizeScene(
    { nodes: { [skylight.id]: skylight }, rootNodeIds: [skylight.id] },
    { strict: true },
  )
  expect(scene.nodes[skylight.id]).toMatchObject({ rotation: 0.73, position: [1, 2, 3] })
  expect((scene.nodes[skylight.id] as typeof skylight).surfaceBinding).toBeUndefined()
  expect(scene.familyVersions?.skylight).toBe(FAMILY_VERSIONS.skylight)
})

test('undoing a released eave binding preserves scalar rotation', () => {
  const host = RoofSegmentNode.parse({ roofType: 'gable', width: 10, depth: 6 })
  const line = roofSurfaceLines(host).find((edge) => edge.feature.startsWith('eave:'))!
  const node = GutterNode.parse({
    parentId: host.id,
    roofSegmentId: host.id,
    surfaceBinding: { target: host.id, feature: line.feature, u: 1, v: 0, pose: 'vertical' },
  })
  const doc = new SceneDocument()
  doc.transact({ origin: 'local' }, (tx) => tx.createNodes([{ node: host }, { node }]))
  const bound = doc.get(node.id)
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(node.id, { surfaceBinding: undefined }),
  )
  doc.history.undo()
  expect(doc.get(node.id)).toEqual(bound)
  expect(GutterNode.safeParse(doc.get(node.id)).success).toBe(true)
})

test('undo and redo glazing a roof with a bound gutter preserve its rotation shape', () => {
  const host = RoofSegmentNode.parse({ roofType: 'gable', width: 10, depth: 6 })
  const line = roofSurfaceLines(host).find((edge) => edge.feature.startsWith('eave:'))!
  const gutter = GutterNode.parse({
    parentId: host.id,
    roofSegmentId: host.id,
    surfaceBinding: { target: host.id, feature: line.feature, u: 1, v: 0, pose: 'vertical' },
  })
  const doc = new SceneDocument()
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: host }, { node: gutter }]),
  )
  const before = doc.get(gutter.id)
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(host.id, { roofSystem: 'glazed' }),
  )
  const glazed = doc.get(gutter.id)
  doc.history.undo()
  expect(doc.get(gutter.id)).toEqual(before)
  expect(GutterNode.safeParse(doc.get(gutter.id)).success).toBe(true)
  doc.history.redo()
  expect(doc.get(host.id)).toMatchObject({ roofSystem: 'glazed' })
  expect(doc.get(gutter.id)).toEqual(glazed)
  doc.history.undo()
  doc.history.undo()
  expect(doc.get(gutter.id)).toBeUndefined()
})

test('what stands on a roof stays on it through every form, there and back', () => {
  const host = RoofSegmentNode.parse({ roofType: 'gable', width: 10, depth: 6, pitch: 30 })
  const surfaceBinding = { target: host.id, feature: 'slope:front', u: 1, v: 2, offset: 0 }
  const dormer = DormerNode.parse({
    parentId: host.id,
    surfaceBinding: { ...surfaceBinding, pose: 'vertical' },
  })
  const skylight = SkylightNode.parse({
    parentId: host.id,
    surfaceBinding: { ...surfaceBinding, pose: 'normal' },
  })
  const doc = new SceneDocument()
  doc.transact({ origin: 'local' }, (tx) =>
    tx.createNodes([{ node: host }, { node: dormer }, { node: skylight }]),
  )
  const start = [dormer, skylight].map(({ id }) => doc.get(id))
  for (const roofType of [
    'gambrel',
    'mansard',
    'conical',
    'shed',
    'barrel',
    'hip',
    'gable',
  ] as const) {
    doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(host.id, { roofType }),
    )
    const roof = doc.get(host.id) as RoofSegmentNode
    for (const { id } of [dormer, skylight]) {
      const node = doc.get(id) as DormerNode | SkylightNode
      expect([roofType, node.surfaceBinding?.feature]).toEqual([
        roofType,
        roofSurfaceFeatureAt(roof, node.position),
      ])
      expect(node.position[0]).toBeCloseTo(1)
      expect(node.position[1]).toBeCloseTo(getRoofSegmentSurfaceY(roof, 1, 2))
      expect(node.position[2]).toBeCloseTo(2)
      if (node.hostedBy) expect(node.hostedBy.surfaceId).toBe(node.surfaceBinding!.feature)
    }
  }
  for (let i = 0; i < 7; i++) doc.history.undo()
  expect([dormer, skylight].map(({ id }) => doc.get(id))).toEqual(start)
})
