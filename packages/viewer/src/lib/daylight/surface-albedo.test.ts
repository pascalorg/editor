import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  resolveWallExteriorSide,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  BoxGeometry,
  Color,
  DataTexture,
  Mesh,
  MeshStandardMaterial,
  Scene,
  SRGBColorSpace,
  Texture,
} from 'three'
import { onlyKinds } from '../__tests__/viewer-kinds'
import * as materials from '../materials'
import { meanAlbedo, meshAlbedo } from './surface-albedo'
import { extractBoxes } from './ultra-sdf-scene'
import { createPresentationTopology } from './ultra-sdf-volume'

const terracotta = [168, 84, 58, 255]
const grout = [92, 80, 70, 255]

function tiles(...texels: number[][]) {
  const map = new DataTexture(new Uint8Array(texels.flat()), texels.length, 1)
  map.colorSpace = SRGBColorSpace
  return map
}

function rgb(color: Color | null | undefined) {
  return color!.toArray().map((v) => Number(v.toFixed(4)))
}

const spies: { mockRestore(): void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

test('a map is averaged in linear light, by coverage, and read again only when it changes', () => {
  const map = tiles(terracotta, grout)
  const linear = [terracotta, grout].map(([r, g, b]) =>
    new Color().setRGB(r! / 255, g! / 255, b! / 255, SRGBColorSpace),
  )
  const mean = linear[0]!.clone().add(linear[1]!).multiplyScalar(0.5)
  expect(rgb(meanAlbedo(map))).toEqual(rgb(mean))
  expect(meanAlbedo(map)).toBe(meanAlbedo(map))
  map.image.data!.set([...grout, ...grout])
  map.needsUpdate = true
  expect(rgb(meanAlbedo(map))).toEqual(rgb(linear[1]))
  expect(rgb(meanAlbedo(tiles(terracotta, [0, 0, 0, 0])))).toEqual(rgb(linear[0]))
})

test('a map that is loading, compressed or cross-origin leaves the authored colour', () => {
  const pending = new Texture()
  expect(meanAlbedo(pending)).toBeNull()
  const unreadable = new Texture({ width: 8, height: 8 } as unknown as HTMLImageElement)
  const material = new MeshStandardMaterial({ color: '#a0522d', map: unreadable })
  const mesh = new Mesh(new BoxGeometry(), material)
  expect(rgb(meshAlbedo(mesh))).toEqual(rgb(material.color))
  material.map = pending
  expect(rgb(meshAlbedo(mesh))).toEqual(rgb(material.color))
})

test('a wall gives the voxels its tiled room face, not its core or its facade', () => {
  const id = 'wall_albedo' as AnyNodeId
  const building = BuildingNode.parse({ id: 'building_albedo', children: ['level_albedo'] })
  const level = LevelNode.parse({
    id: 'level_albedo',
    parentId: building.id,
    level: 0,
    children: [id],
  })
  const core = new MeshStandardMaterial({ color: '#e9e7e3' })
  const tiled = new MeshStandardMaterial({ map: tiles(terracotta) })
  const render = new MeshStandardMaterial({ color: '#eee6d9' })
  const geometry = new BoxGeometry(4, 2.6, 0.2)
  // BoxGeometry orders its faces +x, -x, +y, -y, +z, -z. Local +z is wall face `a`.
  for (const [i, group] of geometry.groups.entries()) group.materialIndex = [0, 0, 0, 0, 1, 2][i]!
  const mesh = new Mesh(geometry, [core, tiled, render])
  const room = meanAlbedo(tiled.map!)!
  const box = (sides: object) => {
    const wall = WallNode.parse({
      id,
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      thickness: 0.2,
      ...sides,
    })
    return extractBoxes({ [building.id]: building, [level.id]: level, [id]: wall })[0]!.color
  }
  const restoreKinds = onlyKinds({
    wall: {
      albedoSide: (node) => {
        const side = resolveWallExteriorSide(node as WallNode)
        return side ? -side : 0
      },
    },
  })
  sceneRegistry.nodes.set(id, mesh)
  try {
    const inside = box({ frontSide: 'interior', backSide: 'exterior' })
    expect(rgb(inside)).toEqual(rgb(room.clone().multiplyScalar(0.8)))
    const outside = box({ frontSide: 'exterior', backSide: 'interior' })
    expect(rgb(outside)).toEqual(rgb(render.color.clone().multiplyScalar(0.8)))
    // Between two rooms one box stands for both faces.
    const shared = box({ frontSide: 'interior', backSide: 'interior' })
    expect(shared.g).toBeGreaterThan(inside.g * 1.5)
    expect(shared.g).toBeLessThan(outside.g)
  } finally {
    sceneRegistry.nodes.delete(id)
    restoreKinds()
  }
})

test('the snapshot waits for material maps, and a map later than the limit earns one more', () => {
  const { dirtyNodes } = useScene.getState()
  useScene.setState({ dirtyNodes: new Set() })
  let pending = 1
  spies.push(
    spyOn(materials, 'materialTextureLoadState').mockImplementation(() => ({ pending, failed: 0 })),
  )
  try {
    const topology = createPresentationTopology(new Scene())
    for (let i = 0; i < 20; i++) expect(topology()).toBeNull()
    pending = 0
    expect(topology()).toBeNull()
    expect(topology()).toBe(1)
    pending = 1
    expect(topology()).toBe(1)
    pending = 0
    expect(topology()).toBe(1)

    pending = 1
    const late = createPresentationTopology(new Scene())
    for (let i = 0; i < 179; i++) expect(late()).toBeNull()
    expect(late()).toBe(1)
    expect(late()).toBe(1)
    pending = 0
    expect(late()).toBe(2)
    pending = 1
    expect(late()).toBe(2)
    pending = 0
    expect(late()).toBe(2)
  } finally {
    useScene.setState({ dirtyNodes })
  }
})
