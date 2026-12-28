import { expect, spyOn, test } from 'bun:test'
import { RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { BoxGeometry, type BufferGeometry } from 'three'
import { Evaluator } from 'three-bvh-csg'
import {
  generateMergedRoofGeometry,
  generateRoofSegmentGeometry,
  type RoofCut,
} from './roof-recipe'

// Built for an export or for a step of a drag, a roof leaves nothing behind but what it returns.
test('a roof cut open and thrown away leaves no geometry', () => {
  const segments = [0, 1].map((i) =>
    RoofSegmentNode.parse({
      id: `rseg_${i}`,
      parentId: 'roof_a',
      width: 9,
      depth: 5,
      position: [i * 4, 0, 0],
      rotation: (i * Math.PI) / 2,
    }),
  )
  const roof = RoofNode.parse({ id: 'roof_a', children: segments.map(({ id }) => id) })
  const nodes = Object.fromEntries([roof, ...segments].map((node) => [node.id, node]))
  const box = new BoxGeometry(1, 6, 0.9).translate(-1, 2, 1.3)
  const cut: RoofCut = {
    positions: Array.from(box.getAttribute('position').array),
    indices: Array.from(box.index!.array),
    scope: 'all',
  }
  const cuts = { rseg_0: [cut, cut], rseg_1: [cut] }
  const alive = new Set<BufferGeometry>()
  const evaluate = Evaluator.prototype.evaluate
  const watched = spyOn(Evaluator.prototype, 'evaluate').mockImplementation(function (
    this: Evaluator,
    ...args: never
  ) {
    const result = (evaluate as (...args: never) => { geometry: BufferGeometry }).apply(this, args)
    alive.add(result.geometry)
    result.geometry.addEventListener('dispose', () => alive.delete(result.geometry))
    return result as never
  } as never)
  try {
    generateMergedRoofGeometry(roof, nodes, false, cuts).dispose()
    expect(watched).toHaveBeenCalled()
    expect(alive.size).toBe(0)
    for (const segment of segments) generateRoofSegmentGeometry(segment, nodes, { cuts }).dispose()
    expect(alive.size).toBe(0)
  } finally {
    watched.mockRestore()
  }
})
