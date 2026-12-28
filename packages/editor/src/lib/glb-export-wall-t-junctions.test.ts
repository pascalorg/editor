import { afterEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  SiteNode,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { prepareSceneForExport } from './glb-export'

function triangles(geometry: THREE.BufferGeometry): THREE.Vector3[][] {
  const position = geometry.getAttribute('position')
  const index = geometry.index
  const count = index?.count ?? position.count
  const out: THREE.Vector3[][] = []
  for (let offset = 0; offset < count; offset += 3) {
    out.push(
      [0, 1, 2].map((corner) =>
        new THREE.Vector3().fromBufferAttribute(
          position,
          index ? index.getX(offset + corner) : offset + corner,
        ),
      ),
    )
  }
  return out
}

function countTJunctions(geometry: THREE.BufferGeometry): number {
  const tris = triangles(geometry)
  const vertices = tris.flat()
  const line = new THREE.Line3()
  const closest = new THREE.Vector3()
  let count = 0
  for (const tri of tris) {
    for (let k = 0; k < 3; k += 1) {
      line.set(tri[k]!, tri[(k + 1) % 3]!)
      const length = line.distance()
      if (length < 1e-4) continue
      for (const vertex of vertices) {
        const t = line.closestPointToPointParameter(vertex, false)
        if (t * length < 1e-4 || (1 - t) * length < 1e-4) continue
        line.at(t, closest)
        if (closest.distanceTo(vertex) < 1e-6) count += 1
      }
    }
  }
  return count
}

function area(geometry: THREE.BufferGeometry): number {
  return triangles(geometry).reduce(
    (sum, [a, b, c]) => sum + new THREE.Triangle(a, b, c).getArea(),
    0,
  )
}

async function exportGlb(scene: THREE.Object3D): Promise<ArrayBuffer> {
  const originalFileReader = globalThis.FileReader
  class ExportFileReader {
    result: ArrayBuffer | null = null
    onloadend: (() => void) | null = null
    readAsArrayBuffer(blob: Blob) {
      void blob.arrayBuffer().then((buffer) => {
        this.result = buffer
        this.onloadend?.()
      })
    }
  }
  globalThis.FileReader = ExportFileReader as unknown as typeof FileReader
  try {
    return (await new GLTFExporter().parseAsync(scene, { binary: true })) as ArrayBuffer
  } finally {
    globalThis.FileReader = originalFileReader
  }
}

async function parseGlb(buffer: ArrayBuffer): Promise<THREE.Group> {
  const gltf = await new GLTFLoader().parseAsync(buffer, '')
  return gltf.scene
}

afterEach(() => {
  sceneRegistry.clear()
})

describe('deferred wall T-junction repair on export (#1273)', () => {
  test('live walls stay deferred while exported GLB repairs T-junctions without touching the live mesh', async () => {
    const previousScene = useScene.getState()
    const level = LevelNode.parse({ id: 'level_tj', level: 0, parentId: 'building_tj' })
    const windowNode = WindowNode.parse({
      id: 'window_tj',
      wallId: 'wall_tj_main',
      parentId: 'wall_tj_main',
      position: [2.5, 1.4, 0],
      width: 1.2,
      height: 1.2,
    })
    const mainWall = WallNode.parse({
      id: 'wall_tj_main',
      parentId: level.id,
      children: [windowNode.id],
      start: [0, 0],
      end: [6, 0],
      height: 2.6,
      thickness: 0.2,
    })
    const crossWall = WallNode.parse({
      id: 'wall_tj_cross',
      parentId: level.id,
      start: [3, 0],
      end: [3, 4],
      height: 2.6,
      thickness: 0.2,
    })
    const building = BuildingNode.parse({
      id: 'building_tj',
      parentId: 'site_tj',
      children: [level.id],
    })
    const site = SiteNode.parse({
      id: 'site_tj',
      children: [building.id],
    })
    const nodes: Record<string, AnyNode> = {
      [site.id]: site,
      [building.id]: building,
      [level.id]: { ...level, children: [mainWall.id, crossWall.id] },
      [mainWall.id]: mainWall,
      [crossWall.id]: crossWall,
      [windowNode.id]: windowNode,
    }

    const root = new THREE.Group()
    const { mountWalls } = await import(
      resolve(import.meta.dir, '../../../nodes/src/__tests__/compiled-scene.tsx')
    )
    useScene.setState({
      nodes: nodes as never,
      dirtyNodes: new Set([mainWall.id, crossWall.id] as never),
    })

    let prepared: ReturnType<typeof prepareSceneForExport> | null = null
    const view = await mountWalls([mainWall.id, crossWall.id])
    try {
      await view.settle()
      view.engine.compiledRoot.parent.add(root)
      const live = sceneRegistry.nodes.get(mainWall.id)!
      // Include seams between different materials in the T-junction census.
      const body = (wall: THREE.Object3D, deferred: boolean) => {
        const parts: THREE.BufferGeometry[] = []
        wall.traverse((object) => {
          if (!(object instanceof THREE.Mesh)) return
          const geometry = object.geometry
          expect(geometry.userData.wallTJunctions).toBe(deferred ? 'deferred' : undefined)
          for (const name of ['normal', 'uv', 'uv2'])
            expect(geometry.getAttribute(name)).toBeDefined()
          parts.push(geometry)
        })
        expect(parts.length).toBeGreaterThan(0)
        const merged = mergeGeometries(parts)
        try {
          return { count: countTJunctions(merged), area: area(merged) }
        } finally {
          merged.dispose()
        }
      }
      const before = body(live, true)
      expect(before.count).toBeGreaterThan(0)
      // Export the same two wall bodies as the fixture. The window supplies the cut.
      prepared = prepareSceneForExport(root, nodes, {
        onlyVisible: false,
        excludedNodeTypes: ['window'],
      })
      expect(body(live, true)).toEqual(before)
      const exportedMain = prepared.scene.getObjectByName(mainWall.id)!
      expect(exportedMain).toBeDefined()
      const repaired = body(exportedMain, false)
      expect(repaired.count).toBe(0)
      expect(repaired.area).toBeCloseTo(before.area, 5)

      // Round-trip through GLTFExporter and GLTFLoader: exported GLB has 0 T-junctions.
      const glb = await exportGlb(prepared.scene)
      const loaded = await parseGlb(glb)
      for (const id of [mainWall.id, crossWall.id]) expect(loaded.getObjectByName(id)).toBeDefined()
      let loadedMeshCount = 0
      loaded.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.geometry) {
          loadedMeshCount += 1
          expect(countTJunctions(obj.geometry)).toBe(0)
        }
      })
      expect(loadedMeshCount).toBeGreaterThanOrEqual(2)
    } finally {
      prepared?.dispose()
      root.removeFromParent()
      await view.dispose()
      useScene.setState(previousScene)
    }
  })
})
