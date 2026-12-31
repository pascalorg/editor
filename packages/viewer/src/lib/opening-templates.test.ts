import { expect, test } from 'bun:test'
import { DoorNode, WindowNode } from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { buildPlainDoorGeometry, doorMaterialSlots } from '../systems/door/door-recipe'
import { buildPlainWindowGeometry, windowMaterialSlots } from '../systems/window/window-recipe'
import { OpeningTemplates } from './opening-templates'

const input = {
  detail: 'high',
  depsVersion: 'test',
  deps: { wallThickness: 0.15, casingHost: { thickness: 0.15 } },
} as const
const door = DoorNode.parse({
  id: 'door_test',
  position: [2, 1, 0],
  casingFaceA: true,
  casingFaceB: true,
})
const build = () => buildPlainDoorGeometry({ ...input, node: door })
test('translated, repainted openings match independent builds including their own slots', async () => {
  const templates = new OpeningTemplates()
  for (const node of [
    door,
    WindowNode.parse({ id: 'window_test', position: [2, 1, 0], sill: true }),
  ]) {
    const next = {
      ...node,
      id: node.type === 'door' ? 'door_other' : 'window_other',
      position: [4, 1.5, 0],
      parentId: 'wall_other',
      name: 'Other',
      slots: { frame: 'scene:blue' },
    } as typeof node
    const make = (n: typeof node) =>
      n.type === 'door'
        ? buildPlainDoorGeometry({ ...input, node: n })
        : buildPlainWindowGeometry({ ...input, node: n })
    const original = await templates.get(make, node, input.deps, () => make(node))
    const reused = await templates.get(make, next, input.deps, () => make(next))
    expect(reused).toBe(original)
    const slots = next.type === 'door' ? doorMaterialSlots(next) : windowMaterialSlots(next)
    expect({
      ...reused,
      materialSlots: reused.materialSlots.map((s) => slots.get(s.slotId)),
    }).toEqual(make(next))
  }
})
test('only identical local geometry and resolved host inputs share a build', () => {
  const templates = new OpeningTemplates()
  const deps = { wallThickness: 0.1 }
  const shape = templates.get(build, door, deps, build)
  for (const change of [
    { position: [2, 1, 0.03] as [number, number, number] },
    { rotation: [0, Math.PI, 0] as [number, number, number] },
    { width: 1.6 },
    { hingesSide: 'right' as const },
  ]) {
    expect(templates.get(build, { ...door, ...change }, deps, build)).not.toBe(shape)
  }
  deps.wallThickness = 0.2
  expect(templates.get(build, door, deps, build)).not.toBe(shape)
  expect(templates.get(build, door, { wallThickness: 0.1 }, build)).toBe(shape)
  expect(templates.get(build, door, { wallThickness: 0.1, swingAngle: 1 }, build)).not.toBe(shape)
})
test('a shared job can fail, retry or finish after a document reset', async () => {
  const templates = new OpeningTemplates()
  const job = Promise.withResolvers<PlainGeometryResult>()
  const first = templates.get(build, door, {}, () => job.promise)
  expect(templates.get(build, door, {}, build)).toBe(first)
  job.reject(new Error('stale'))
  await expect(first).rejects.toThrow('stale')
  const late = Promise.withResolvers<PlainGeometryResult>()
  const old = templates.get(build, door, {}, () => late.promise)
  templates.clear()
  const current = templates.get(build, door, {}, build)
  late.resolve(build())
  await old
  expect(templates.get(build, door, {}, build)).toBe(current)
})

test('a one-off oversized mesh is served without evicting normal shapes', () => {
  const templates = new OpeningTemplates()
  const initial = templates.get(build, door, {}, build)
  const result = build()
  const big = {
    ...result,
    parts: [{ ...result.parts[0]!, positions: new Float32Array(1_100_000) }],
  }
  expect(templates.get(build, door, { large: true }, () => big)).toBe(big)
  expect(templates.get(build, door, {}, build)).toBe(initial)
  expect(templates.get(build, door, { large: true }, build)).not.toBe(big)
})
