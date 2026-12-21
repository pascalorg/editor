import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  applyHeightPatch,
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  flattenPatch,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import type { BufferAttribute, BufferGeometry, Mesh, Object3D, TypedArray } from 'three'
import Attributes from 'three/src/renderers/common/Attributes.js'
import Backend from 'three/src/renderers/common/Backend.js'
import { AttributeType } from 'three/src/renderers/common/Constants.js'
import Info from 'three/src/renderers/common/Info.js'
import WebGPUAttributeUtils from 'three/src/renderers/webgpu/utils/WebGPUAttributeUtils.js'
import { SiteRenderer } from './renderer'
import { applyTerrainPatch, createTerrainGeometry, disposeTerrainGeometry } from './terrain-mesh'

const square = (x0: number, z0: number, x1: number, z1: number) =>
  [x0, x1, x1, x0].map((x, i): [number, number] => [x, i < 2 ? z0 : z1])

/** Three's real version checks and range uploads, with CPU memory in place of GPU buffers. */
function uploadProbe() {
  const writes: number[] = []
  const backend = Object.assign(new Backend(), {
    device: {
      queue: {
        writeBuffer(
          buffer: ArrayBuffer,
          offset: number,
          array: TypedArray,
          start = 0,
          count = array.length - start,
        ) {
          const bytes = count * array.BYTES_PER_ELEMENT
          new Uint8Array(buffer).set(
            new Uint8Array(array.buffer, array.byteOffset + start * array.BYTES_PER_ELEMENT, bytes),
            offset,
          )
          writes.push(bytes)
        },
      },
    },
    createAttribute(attribute: BufferAttribute) {
      this.get(attribute).buffer = attribute.array.slice().buffer
      writes.push(attribute.array.byteLength)
    },
    createIndexAttribute(attribute: BufferAttribute) {
      this.createAttribute(attribute)
    },
    updateAttribute(attribute: BufferAttribute) {
      utils.updateAttribute(attribute)
    },
    destroyAttribute() {},
  })
  const utils = new WebGPUAttributeUtils(backend as any)
  const attributes = new Attributes(backend, new Info())
  return {
    writes,
    draw(geometries: Iterable<BufferGeometry>) {
      for (const geometry of geometries) {
        for (const attribute of Object.values(geometry.attributes))
          attributes.update(attribute, AttributeType.VERTEX)
        if (geometry.index) attributes.update(geometry.index, AttributeType.INDEX)
      }
    },
    uploaded(attribute: BufferAttribute) {
      return new Uint8Array(backend.get(attribute).buffer)
    },
    dispose: () => attributes.dispose(),
  }
}

test('unchanged terrain stays on the GPU across passes; sculpt dabs upload only changed data', () => {
  let field = createTerrainField({ cols: 33, rows: 33, spacing: 0.5 })
  const target = createTerrainGeometry(field, [square(2.2, 2.2, 3.8, 3.8)])
  const geometries = [target.geometry, target.skirt.geometry, target.holeBoundary!.geometry]
  const probe = uploadProbe()
  try {
    probe.draw(geometries)
    probe.writes.length = 0
    // Scene and shadow passes of an unrelated drag, including unchanged hole boundaries.
    for (let frame = 0; frame < 76; frame++) probe.draw(geometries)
    expect(probe.writes).toEqual([])

    for (const x of [2, 10]) {
      const patch = flattenPatch(field, { minX: x, minZ: x, maxX: x + 1, maxZ: x + 1 }, 2)!
      field = applyHeightPatch(field, patch)
      applyTerrainPatch(target, field, patch)
    }
    probe.draw(geometries)
    expect(probe.writes.length).toBeGreaterThan(0)
    // Interior dabs upload a range, never the whole position + normal buffers.
    const fullBytes = target.geometry.getAttribute('position').array.byteLength * 2
    expect(sum(probe.writes)).toBeLessThan(fullBytes)
    for (const geometry of geometries)
      for (const name of ['position', 'normal']) {
        const { array } = geometry.getAttribute(name) as BufferAttribute
        const cpu = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
        expect(probe.uploaded(geometry.getAttribute(name) as BufferAttribute)).toEqual(cpu)
      }
  } finally {
    probe.dispose()
    disposeTerrainGeometry(target)
  }
})

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

function siteGeometries(root: Object3D): Set<BufferGeometry> {
  const geometries = new Set<BufferGeometry>()
  root.traverse((object) => {
    if ((object as Mesh).geometry) geometries.add((object as Mesh).geometry)
  })
  return geometries
}

test('site geometry survives unrelated edits and previews; a changed excavation rebuilds only on commit', async () => {
  const previous = [useScene.getState(), useViewer.getState()] as const
  const previousOverrides = useLiveNodeOverrides.getState().overrides
  const terrain = encodeTerrainField(createTerrainField({ cols: 33, rows: 33, spacing: 0.5 }))
  const points = square(0, 0, 16, 16)
  const site = SiteNode.parse({ id: 'site_u', polygon: { type: 'polygon', points }, terrain })
  const building = BuildingNode.parse({ id: 'building_u', parentId: site.id })
  const parentId = LevelNode.parse({ id: 'level_u', parentId: building.id }).id
  const polygon = square(2, 2, 4, 4)
  const slab = SlabNode.parse({ id: 'slab_u', parentId, recessed: true, elevation: -0.5, polygon })
  const wall = WallNode.parse({ id: 'wall_u', parentId, start: [8, 8], end: [10, 8] })
  const asset = { id: 'chair', category: 'seating', name: 'Chair', thumbnail: '', src: '/c.glb' }
  const item = ItemNode.parse({ id: 'item_u', parentId, position: [8, 0, 6], asset })
  const level = LevelNode.parse({
    id: parentId,
    parentId: building.id,
    children: [slab.id, wall.id, item.id],
  })
  building.children = [level.id]
  const all = [site, building, level, slab, wall, item]
  const nodes = Object.fromEntries(all.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>
  const shifted = (dx: number) => slab.polygon.map(([x, z]) => [x + dx, z] as [number, number])
  useScene.setState({ nodes })
  useViewer.setState({ belowGrade: false, groundMode: 'auto' })
  const renderer = await create(<SiteRenderer node={site} />)
  const probe = uploadProbe()
  const geometries = () => siteGeometries(renderer.scene.instance)
  try {
    const original = geometries()
    probe.draw(original)
    probe.writes.length = 0
    for (let frame = 0; frame < 12; frame++) {
      const d = frame / 12
      await act(async () => {
        useLiveNodeOverrides.getState().setMany([
          [wall.id, { start: [8, 8 + d], end: [10, 8 + d] }],
          [slab.id, { polygon: shifted(d) }],
          [item.id, { position: [8 + d, 0, 6] }],
        ])
      })
      expect(geometries()).toEqual(original)
      probe.draw(geometries())
    }
    // Item commit/undo and finish edits change the scene, but no terrain input.
    const moved = { ...nodes, [item.id]: { ...item, position: [9, 0, 6] } }
    const painted = { ...nodes, [slab.id]: { ...slab, material: { color: '#ff0000' } } }
    for (const changed of [moved, nodes, painted, nodes]) {
      await act(async () => useScene.setState({ nodes: changed as typeof nodes }))
      expect(geometries()).toEqual(original)
      probe.draw(geometries())
    }
    expect(probe.writes).toEqual([])
    await act(async () => {
      useScene.setState({ nodes: { ...nodes, [slab.id]: { ...slab, polygon: shifted(1) } } })
      useLiveNodeOverrides.getState().clearAll()
    })
    expect(geometries()).not.toEqual(original)
    probe.draw(geometries())
    expect(probe.writes.length).toBeGreaterThan(0)
    probe.writes.length = 0
    for (let frame = 0; frame < 12; frame++) probe.draw(geometries())
    expect(probe.writes).toEqual([])
  } finally {
    probe.dispose()
    await renderer.unmount()
    useScene.setState(previous[0], true)
    useViewer.setState(previous[1], true)
    useLiveNodeOverrides.setState({ overrides: previousOverrides })
  }
})
