import { expect, test } from 'bun:test'
import { BoxGeometry, BufferGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { mergePlainTree } from './merge-plain-parts'

test('ranges count only emitted indices and change identity without changing buffers', () => {
  const merge = (subId: string) => {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const indexed = new BoxGeometry()
    const last = new Mesh(indexed.toNonIndexed(), material)
    last.scale.x = -1
    root.add(new Mesh(indexed, material), new Mesh(new BufferGeometry(), material), last)
    try {
      return mergePlainTree(root, {
        builderId: 'frame',
        detail: 'high',
        depsVersion: '1',
        materialSlots: new Map([['frame', { slotId: 'frame' }]]),
        classifyMesh: (mesh) => ({ slotId: 'frame', pickSubId: mesh === last ? subId : undefined }),
      })
    } finally {
      material.dispose()
    }
  }
  const left = merge('left')
  const right = merge('right')
  expect(left.parts).toHaveLength(1)
  expect(left.parts[0]!.pickRanges).toEqual([{ start: 36, count: 36, subId: 'left' }])
  expect(left.parts[0]!.bufferHash).toBe(right.parts[0]!.bufferHash)
  expect(left.geometryHash).not.toBe(right.geometryHash)
})
