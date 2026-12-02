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
  const target = createTerrainGeometry(field, [
    [
      [2.2, 2.2],
      [3.8, 2.2],
      [3.8, 3.8],
      [2.2, 3.8],
    ],
  ])
  const geometries = [target.geometry, target.skirt.geometry, target.holeBoundary!.geometry]
  const probe = uploadProbe()
  try {
    probe.draw(geometries)
    probe.writes.length = 0
    // Scene and shadow passes of an unrelated drag, including unchanged hole boundaries.
    for (let frame = 0; frame < 76; frame++) probe.draw(geometries)
    expect(probe.writes).toEqual([])

    for (const [x, z] of [
      [2, 2],
      [10, 12],
    ]) {
      const patch = flattenPatch(field, { minX: x!, minZ: z!, maxX: x! + 1, maxZ: z! + 1 }, 2)!
      field = applyHeightPatch(field, patch)
      applyTerrainPatch(target, field, patch)
    }
    probe.draw(geometries)
    expect(probe.writes.length).toBeGreaterThan(0)
    expect(probe.writes.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(
      geometries.reduce(
        (sum, geometry) => sum + geometry.getAttribute('position').array.byteLength * 2,
        0,
      ),
    )
    for (const geometry of geometries)
      for (const name of ['position', 'normal']) {
        const attribute = geometry.getAttribute(name) as BufferAttribute
        expect(probe.uploaded(attribute)).toEqual(
          new Uint8Array(
            attribute.array.buffer,
            attribute.array.byteOffset,
            attribute.array.byteLength,
          ),
        )
      }
    probe.writes.length = 0
    probe.draw(geometries)
    expect(probe.writes).toEqual([])
  } finally {
    probe.dispose()
    disposeTerrainGeometry(target)
  }
})

function siteGeometries(root: Object3D): Set<BufferGeometry> {
  const geometries = new Set<BufferGeometry>()
  root.traverse((object) => {
    if ((object as Mesh).geometry) geometries.add((object as Mesh).geometry)
  })
  return geometries
}

test('site geometry survives unrelated edits and previews; a changed excavation rebuilds only on commit', async () => {
  const previousScene = useScene.getState()
  const previousViewer = useViewer.getState()
  const previousOverrides = useLiveNodeOverrides.getState().overrides
  const site = SiteNode.parse({
    id: 'site_uploads',
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [16, 0],
        [16, 16],
        [0, 16],
      ],
    },
    terrain: encodeTerrainField(createTerrainField({ cols: 33, rows: 33, spacing: 0.5 })),
  })
  const building = BuildingNode.parse({
    id: 'building_uploads',
    parentId: site.id,
    children: ['level_uploads'],
  })
  const level = LevelNode.parse({
    id: 'level_uploads',
    parentId: building.id,
    children: ['slab_uploads', 'wall_uploads', 'item_uploads'],
  })
  const slab = SlabNode.parse({
    id: 'slab_uploads',
    parentId: level.id,
    recessed: true,
    elevation: -0.5,
    polygon: [
      [2, 2],
      [4, 2],
      [4, 4],
      [2, 4],
    ],
  })
  const wall = WallNode.parse({
    id: 'wall_uploads',
    parentId: level.id,
    start: [8, 8],
    end: [10, 8],
  })
  const item = ItemNode.parse({
    id: 'item_uploads',
    parentId: level.id,
    position: [8, 0, 6],
    asset: { id: 'chair', category: 'seating', name: 'Chair', thumbnail: '', src: '/chair.glb' },
  })
  const nodes = Object.fromEntries(
    [site, building, level, slab, wall, item].map((node) => [node.id, node]),
  ) as Record<AnyNodeId, AnyNode>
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
      await act(async () => {
        useLiveNodeOverrides.getState().setMany([
          [wall.id, { start: [8, 8 + frame / 12], end: [10, 8 + frame / 12] }],
          [slab.id, { polygon: slab.polygon.map(([x, z]) => [x + frame / 12, z]) }],
          [item.id, { position: [8 + frame / 12, 0, 6] }],
        ])
      })
      expect(geometries()).toEqual(original)
      probe.draw(geometries())
    }
    // Item commit/undo and finish edits change the scene, but no terrain input.
    for (const changed of [
      { ...nodes, [item.id]: { ...item, position: [9, 0, 6] } },
      nodes,
      { ...nodes, [slab.id]: { ...slab, material: { color: '#ff0000' } } },
      nodes,
    ]) {
      await act(async () => useScene.setState({ nodes: changed as typeof nodes }))
      expect(geometries()).toEqual(original)
      probe.draw(geometries())
    }
    expect(probe.writes).toEqual([])

    await act(async () => {
      useScene.setState({
        nodes: {
          ...nodes,
          [slab.id]: { ...slab, polygon: slab.polygon.map(([x, z]) => [x + 1, z]) },
        },
      })
      useLiveNodeOverrides.getState().clearAll()
    })
    const committed = geometries()
    expect(committed).not.toEqual(original)
    probe.draw(committed)
    expect(probe.writes.length).toBeGreaterThan(0)
    probe.writes.length = 0
    for (let frame = 0; frame < 12; frame++) probe.draw(geometries())
    expect(probe.writes).toEqual([])
  } finally {
    probe.dispose()
    await renderer.unmount()
    useScene.setState(previousScene, true)
    useViewer.setState(previousViewer, true)
    useLiveNodeOverrides.setState({ overrides: previousOverrides })
  }
})
