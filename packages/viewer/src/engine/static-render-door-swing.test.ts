import { afterEach, expect, test } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import { Matrix4 } from 'three'
import { readShadowCacheStats } from '../lib/shadow-cache'
import { buildPlainDoorGeometry } from '../systems/door/door-recipe'
import { applySwingLeafPose } from '../systems/door/door-system'
import { poseOpening, settleOpening } from '../systems/door/opening-motion'
import { compiledWorld } from './__tests__/compiled-world'
import { closeWorlds } from './__tests__/transversal-world'

// Every frame of a compiled world throws when a part is drawn or cast twice, not at all, or where
// it does not stand, so the frames of these swings check the leaf's picture and its shadow.

afterEach(closeWorlds)

const ID = 'door_1_0'
const SOLID = 'face'

/** A world at rest whose first storey has one door of the real recipe. */
function world(openingShape: DoorNode['openingShape']) {
  const t = compiledWorld()
  const door = (swingAngle: number) => DoorNode.parse({ id: ID, openingShape, swingAngle })
  const hang = (swingAngle: number) => {
    const node = door(swingAngle)
    const { groups, parts } = buildPlainDoorGeometry({
      node,
      deps: {},
      detail: 'high',
      depsVersion: String(swingAngle),
    } as never)
    const frame = t
      .place(1, 0, false)
      .multiply(new Matrix4().makeTranslation(1.0002, 1.0502, 0.0002))
    // The world compares corners by the millimetre they round to: whole ones, clear of the halves,
    // and without the turned metal of a handle, which is finer.
    const drawn = parts
      .filter(({ materialSlot }) => materialSlot !== 'hardware')
      .map((part) => ({
        ...part,
        positions: part.positions.map((value) => Math.round(value * 1000) / 1000),
      }))
    const upsert = drawn.map((part) => ({
      key: `${ID}/${part.partId}`,
      address: ID,
      nodeId: ID,
      nodeType: 'door',
      storeyId: t.ids[1]!,
      part,
      groups,
      geometryHash: part.bufferHash!,
      frame,
      matrix: part.localMatrix
        ? frame.clone().multiply(new Matrix4().fromArray(part.localMatrix))
        : frame.clone(),
      material: part.materialSlot === 'glass' ? t.look.pane : t.look[SOLID],
    }))
    const kept = new Set(upsert.map(({ key }) => key))
    const gone = [...t.compiler.identity.nodes.get(ID)!].filter((key) => !kept.has(key))
    t.publish(upsert, gone)
    settleOpening(t.compiler.standIns.get(ID))
  }
  const swing = (angle: number) =>
    poseOpening(t.compiler.standIns.get(ID), (root) => {
      applySwingLeafPose(door(0), root, angle)
      return true
    })
  const bakes = () => {
    const { bakes, levelRebakes } = t.baked.getStats()
    return { bakes, levelRebakes }
  }
  /** Where the leaf is drawn now. */
  const leaf = () => {
    let at: Matrix4 | undefined
    t.compiler.forEachGeometry(ID, (_, matrix, { materialSlot, parentId }) => {
      if (materialSlot === 'panel' && parentId !== 'root') at ??= matrix.clone()
    })
    return at!
  }
  hang(0)
  t.settle()
  return { ...t, hang, swing, bakes, leaf }
}

for (const shape of ['rectangle', 'circle'] as const)
  test(`a ${shape} door casts closed, swinging and at rest, and never costs a bake`, () => {
    const t = world(shape)
    const before = t.bakes()
    const closed = t.leaf()
    expect(t.frame({ shadows: true }).casters.length).toBeGreaterThan(0)

    const places = new Set<string>()
    const { requests } = readShadowCacheStats()
    const steps = 40
    for (let step = 1; step <= steps; step++) {
      expect(t.swing((1.4 * step) / steps)).toBe(true)
      t.frame({ shadows: true })
      places.add(
        t
          .leaf()
          .elements.map((value) => value.toFixed(4))
          .join(),
      )
    }
    expect(places.size).toBe(steps)
    // 40 ms frames and one map each 50 ms: every other frame asks.
    expect(readShadowCacheStats().requests - requests).toBe(steps / 2)

    const swung = t.leaf()
    t.hang(1.4)
    // The new publication stands where the swing ended.
    expect(t.leaf().elements.every((value, i) => Math.abs(value - swung.elements[i]!) < 1e-4)).toBe(
      true,
    )
    expect(t.leaf().equals(closed)).toBe(false)
    const rest = t.settle()
    expect(rest.opaque).toEqual([])
    t.frame({ shadows: true })
    expect(t.bakes()).toEqual(before)
  })

test('a door swung back to the pose it is published at lets all maps be drawn once', () => {
  const t = world('rectangle')
  t.swing(0.5)
  t.frame()
  const { requests } = readShadowCacheStats()
  t.swing(0)
  expect(readShadowCacheStats().requests - requests).toBe(1)
  t.swing(0)
  expect(readShadowCacheStats().requests - requests).toBe(1)
  expect(t.settle().opaque).toEqual([])
})
