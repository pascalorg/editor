import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  elementBaseKind,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  sceneRegistry,
} from '@pascal-app/core'
import { XMLParser } from 'fast-xml-parser'
import { strFromU8, unzipSync } from 'fflate'
import * as THREE from 'three'
import { prepareSceneForExport } from './glb-export'
import { exportSceneLevelsForPrint } from './level-print-export'
import { filterPreparedSceneForPrintContent } from './print-content-scope'
import {
  createPrintGoldenHouseFixture,
  PRINT_GOLDEN_HOUSE_IDS,
} from './print-golden-house.test-fixture'
import { compileManifoldMeshData } from './print-shell-compiler-manifold-core'
import { compileSemanticPrintShellWithManifold } from './print-shell-compiler-manifold-worker'

function identityIds(root: THREE.Object3D): string[] {
  const ids: string[] = []
  root.traverse((object) => {
    if (typeof object.userData.pascalId === 'string') ids.push(object.userData.pascalId)
  })
  return ids.sort()
}

function objectByIdentity(root: THREE.Object3D, id: string): THREE.Object3D {
  let match: THREE.Object3D | null = null
  root.traverse((object) => {
    if (object.userData.pascalId === id) match = object
  })
  if (!match) throw new Error(`Missing prepared object ${id}`)
  return match
}

function rayIntersectionCount(
  root: THREE.Object3D,
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  far: number,
): number {
  root.updateMatrixWorld(true)
  const raycaster = new THREE.Raycaster(origin, direction.normalize(), 0, far)
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
  let count = 0
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh) return
    const originalMaterial = mesh.material
    mesh.material = material
    count += raycaster.intersectObject(mesh, false).length
    mesh.material = originalMaterial
  })
  material.dispose()
  return count
}

function asArray<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value]
}

function packageObjectSizes(data: Uint8Array): Array<{ name: string; size: THREE.Vector3 }> {
  const files = unzipSync(data)
  const xml = strFromU8(files['3D/3dmodel.model']!)
  const model = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml).model
  const object = asArray<Record<string, unknown>>(model.resources.object)[0]!
  const mesh = object.mesh as { vertices: { vertex: Record<string, string>[] } }
  const vertices = asArray(mesh.vertices.vertex)
  const metadata = asArray<Record<string, string>>(model.metadata)
  const partManifest = JSON.parse(
    metadata.find((entry) => entry.name === 'Pascal.PartManifest')!['#text']!,
  ) as Array<{ name: string; vertexStart: number; vertexCount: number }>
  return partManifest.map((part) => {
    const bounds = new THREE.Box3()
    for (const vertex of vertices.slice(part.vertexStart, part.vertexStart + part.vertexCount)) {
      bounds.expandByPoint(new THREE.Vector3(Number(vertex.x), Number(vertex.y), Number(vertex.z)))
    }
    return { name: part.name, size: bounds.getSize(new THREE.Vector3()) }
  })
}

const compileGoldenShell = (
  source: THREE.Object3D,
  nodes: Parameters<typeof exportSceneLevelsForPrint>[1],
) => compileSemanticPrintShellWithManifold(source, nodes, { runner: compileManifoldMeshData })

describe('print golden house', () => {
  test('consolidates hidden-ancestor visibility and structure-only scope', () => {
    const fixture = createPrintGoldenHouseFixture()
    try {
      const prepared = prepareSceneForExport(fixture.root, fixture.nodes, { onlyVisible: true })
      const preparedIds = identityIds(prepared.scene)
      expect(preparedIds).toContain(PRINT_GOLDEN_HOUSE_IDS.visibleFurniture)
      expect(preparedIds).not.toContain(PRINT_GOLDEN_HOUSE_IDS.hiddenFurnitureParent)
      expect(preparedIds).not.toContain(PRINT_GOLDEN_HOUSE_IDS.hiddenFurnitureChild)

      const structure = filterPreparedSceneForPrintContent(
        prepared.scene,
        fixture.nodes,
        'structure',
      )
      const structureIds = identityIds(structure)
      expect(structureIds).not.toContain(PRINT_GOLDEN_HOUSE_IDS.visibleFurniture)
      expect(structureIds).toEqual(
        expect.arrayContaining([
          PRINT_GOLDEN_HOUSE_IDS.groundLevel,
          PRINT_GOLDEN_HOUSE_IDS.upperLevel,
          ...fixture.structuralNodeIds,
        ]),
      )
    } finally {
      fixture.dispose()
    }
  })

  test('preserves door and window voids in the final Manifold level shells', async () => {
    const fixture = createPrintGoldenHouseFixture()
    try {
      const prepared = prepareSceneForExport(fixture.root, fixture.nodes, { onlyVisible: true })
      const structure = filterPreparedSceneForPrintContent(
        prepared.scene,
        fixture.nodes,
        'structure',
      )
      const ground = await compileGoldenShell(
        objectByIdentity(structure, PRINT_GOLDEN_HOUSE_IDS.groundLevel),
        fixture.nodes,
      )
      const upper = await compileGoldenShell(
        objectByIdentity(structure, PRINT_GOLDEN_HOUSE_IDS.upperLevel),
        fixture.nodes,
      )

      expect(ground.status).toBe('compiled')
      expect(upper.status).toBe('compiled')
      expect(ground.sourceNodeIds).toEqual(fixture.groundStructuralNodeIds)
      expect(upper.sourceNodeIds).toEqual(fixture.upperStructuralNodeIds)
      expect(
        rayIntersectionCount(
          ground.scene!,
          new THREE.Vector3(0, 1.05, -2),
          new THREE.Vector3(0, 0, 1),
          0.8,
        ),
      ).toBe(0)
      expect(
        rayIntersectionCount(
          ground.scene!,
          new THREE.Vector3(1.5, 1.05, -2),
          new THREE.Vector3(0, 0, 1),
          0.8,
        ),
      ).toBeGreaterThanOrEqual(2)
      expect(
        rayIntersectionCount(
          upper.scene!,
          new THREE.Vector3(0, 3.9, 1),
          new THREE.Vector3(0, 0, 1),
          1,
        ),
      ).toBe(0)
      expect(
        rayIntersectionCount(
          upper.scene!,
          new THREE.Vector3(1.5, 3.9, 1),
          new THREE.Vector3(0, 0, 1),
          1,
        ),
      ).toBeGreaterThanOrEqual(2)
    } finally {
      fixture.dispose()
    }
  }, 15_000)

  test('emits deterministic two-level 3MF parts and plinth from the same semantic house', async () => {
    const fixture = createPrintGoldenHouseFixture()
    try {
      const prepared = prepareSceneForExport(fixture.root, fixture.nodes, { onlyVisible: true })
      const structure = filterPreparedSceneForPrintContent(
        prepared.scene,
        fixture.nodes,
        'structure',
      )
      const options = {
        scale: 100,
        format: '3mf' as const,
        plinth: { marginMm: 2, thicknessMm: 3 },
        compileShells: true,
        compileShell: compileGoldenShell,
      }
      const first = await exportSceneLevelsForPrint(structure, fixture.nodes, options)
      const second = await exportSceneLevelsForPrint(structure, fixture.nodes, {
        ...options,
        minimumFeatureMm: 1.8,
      })

      expect(first.report.status).toBe('pass')
      expect(first.report.parts.map((part) => part.objectName)).toEqual([
        '00 Plinth',
        '01 Ground',
        '02 Upper',
      ])
      expect(first.report.parts.map((part) => part.sourceBaseMeters)).toEqual([null, 0, 2.5])
      expect(first.report.parts.map((part) => part.report.minimumFeatureThicknessMm)).toEqual([
        3, 2, 1.5,
      ])
      for (const part of first.report.parts) {
        expect(part.report.status).toBe('pass')
        expect(part.report.degenerateTriangleCount).toBe(0)
        expect(part.report.boundaryEdgeCount).toBe(0)
        expect(part.report.nonManifoldEdgeCount).toBe(0)
        expect(part.report.connectedComponentCount).toBe(1)
        expect(part.report.solidComponentCount).toBe(1)
        expect(part.report.invertedWinding).toBe(false)
        expect(part.report.volumeMm3).toBeGreaterThan(0)
        expect(part.report.bounds?.min.z).toBeCloseTo(0, 5)
      }
      expect(first.report.parts[1]?.report.diagnostics).toContainEqual(
        expect.objectContaining({ nodeIds: fixture.groundStructuralNodeIds }),
      )
      expect(first.report.parts[2]?.report.diagnostics).toContainEqual(
        expect.objectContaining({ nodeIds: fixture.upperStructuralNodeIds }),
      )
      expect(second.report.status).toBe('blocked')
      expect(second.report.parts.map((part) => part.report.status)).toEqual([
        'pass',
        'pass',
        'blocked',
      ])
      expect(second.report.parts[2]?.report.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'feature_below_target',
          nodeIds: [PRINT_GOLDEN_HOUSE_IDS.roof],
        }),
      )

      const objects = packageObjectSizes(first.data)
      expect(objects.map((object) => object.name)).toEqual(['00 Plinth', '01 Ground', '02 Upper'])
      expect(objects[0]?.size.x).toBeCloseTo(46, 4)
      expect(objects[0]?.size.y).toBeCloseTo(36, 4)
      expect(objects[0]?.size.z).toBeCloseTo(3, 4)
      expect(objects[1]?.size.x).toBeCloseTo(42, 4)
      expect(objects[1]?.size.y).toBeCloseTo(32, 4)
      expect(objects[1]?.size.z).toBeCloseTo(25, 4)
      expect(objects[2]?.size.x).toBeCloseTo(46.6962, 3)
      expect(objects[2]?.size.y).toBeCloseTo(37.1962, 3)
      expect(objects[2]?.size.z).toBeCloseTo(40.3923, 3)
      expect(first.data).toEqual(second.data)
    } finally {
      fixture.dispose()
    }
  }, 30_000)

  test('exports a closed room with flat ceiling, split-surface slab, and roof container with merged-roof mesh (#1472)', async () => {
    const fixture = createPrintGoldenHouseFixture()
    try {
      for (const [kind, surfaceRole] of [
        ['ceiling', 'ceiling'],
        ['roof', 'roof'],
      ] as const) {
        if (nodeRegistry.has(kind)) continue
        registerNode({
          kind,
          schemaVersion: elementBaseKind(kind)?.version ?? 1,
          elementBase: !!elementBaseKind(kind),
          category: 'structure',
          surfaceRole,
          defaults: () => ({}),
          capabilities: {},
        } as never)
      }

      const groundLevelObject = sceneRegistry.nodes.get(PRINT_GOLDEN_HOUSE_IDS.groundLevel)!
      const upperLevelObject = sceneRegistry.nodes.get(PRINT_GOLDEN_HOUSE_IDS.upperLevel)!

      // 1. Automatic flat 0-thickness ceiling mesh on the ground room
      const ceilingId = 'ceiling_print-golden-ground'
      const ceilingGroup = new THREE.Group()
      ceilingGroup.userData = { pascalId: ceilingId }
      const ceilingShape = new THREE.Shape([
        new THREE.Vector2(-2, -1.5),
        new THREE.Vector2(2, -1.5),
        new THREE.Vector2(2, 1.5),
        new THREE.Vector2(-2, 1.5),
      ])
      const ceilingMesh = new THREE.Mesh(new THREE.ShapeGeometry(ceilingShape))
      ceilingMesh.rotation.x = Math.PI / 2
      ceilingMesh.position.y = 2.5
      ceilingGroup.add(ceilingMesh)
      groundLevelObject.add(ceilingGroup)
      sceneRegistry.nodes.set(ceilingId, ceilingGroup)
      fixture.nodes[ceilingId] = {
        object: 'node',
        id: ceilingId,
        type: 'ceiling',
        parentId: PRINT_GOLDEN_HOUSE_IDS.groundLevel,
        visible: true,
        children: [],
      } as unknown as AnyNode
      ;(fixture.nodes[PRINT_GOLDEN_HOUSE_IDS.groundLevel] as { children: string[] }).children.push(
        ceilingId,
      )

      // 2. Replace closed slab meshes with split open surface meshes (top, edge, underside)
      for (const slabId of [PRINT_GOLDEN_HOUSE_IDS.groundSlab, PRINT_GOLDEN_HOUSE_IDS.upperSlab]) {
        const slabGroup = sceneRegistry.nodes.get(slabId)!
        while (slabGroup.children.length > 0) slabGroup.remove(slabGroup.children[0]!)
        const top = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 3.2))
        top.name = 'top:room_1'
        top.rotation.x = -Math.PI / 2
        top.position.y = 0.2
        const underside = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 3.2))
        underside.name = 'underside'
        underside.rotation.x = Math.PI / 2
        underside.position.y = 0
        const edge = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 0.2))
        edge.name = 'edge'
        edge.position.set(0, 0.1, 1.6)
        slabGroup.add(top, underside, edge)
      }

      // 3. Wrap the upper roof-segment inside a parent RoofNode with an open merged-roof mesh
      //    and a hidden segments-wrapper group (matching RoofRenderer).
      const roofContainerId = 'roof_print-golden-upper'
      const oldRoofSeg = fixture.nodes[PRINT_GOLDEN_HOUSE_IDS.roof] as RoofSegmentNode
      const oldRoofSegObj = sceneRegistry.nodes.get(oldRoofSeg.id)!
      oldRoofSegObj.removeFromParent()

      const roofContainer = RoofNode.parse({
        id: roofContainerId,
        parentId: PRINT_GOLDEN_HOUSE_IDS.upperLevel,
        position: oldRoofSeg.position,
        rotation: 0,
        children: [oldRoofSeg.id],
      })
      const reparentedSegment = RoofSegmentNode.parse({
        ...oldRoofSeg,
        parentId: roofContainer.id,
        position: [0, 0, 0],
      })
      fixture.nodes[roofContainer.id] = roofContainer
      fixture.nodes[reparentedSegment.id] = reparentedSegment
      const upperChildren = (
        fixture.nodes[PRINT_GOLDEN_HOUSE_IDS.upperLevel] as { children: string[] }
      ).children
      upperChildren.splice(upperChildren.indexOf(oldRoofSeg.id), 1, roofContainer.id)

      const roofGroup = new THREE.Group()
      roofGroup.userData = { pascalId: roofContainer.id }
      roofGroup.position.set(...roofContainer.position)
      const mergedRoofOpenMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 3.6))
      mergedRoofOpenMesh.name = 'merged-roof'
      mergedRoofOpenMesh.rotation.x = -Math.PI / 2
      roofGroup.add(mergedRoofOpenMesh)

      const segmentsWrapper = new THREE.Group()
      segmentsWrapper.name = 'segments-wrapper'
      segmentsWrapper.visible = false
      oldRoofSegObj.position.set(0, 0, 0)
      segmentsWrapper.add(oldRoofSegObj)
      roofGroup.add(segmentsWrapper)
      upperLevelObject.add(roofGroup)
      sceneRegistry.nodes.set(roofContainer.id, roofGroup)

      const prepared = prepareSceneForExport(fixture.root, fixture.nodes, { onlyVisible: true })
      const structure = filterPreparedSceneForPrintContent(
        prepared.scene,
        fixture.nodes,
        'structure',
      )
      const bundle = await exportSceneLevelsForPrint(structure, fixture.nodes, {
        scale: 100,
        format: '3mf',
        compileShells: true,
        compileShell: compileGoldenShell,
      })

      expect(bundle.report.status).toBe('pass')
      expect(bundle.report.parts).toHaveLength(2)
      for (const part of bundle.report.parts) {
        expect(part.report.status).toBe('pass')
        expect(part.report.boundaryEdgeCount).toBe(0)
        expect(part.report.nonManifoldEdgeCount).toBe(0)
        expect(part.report.invertedWinding).toBe(false)
        expect(part.report.volumeMm3).toBeGreaterThan(0)
        expect(part.report.bounds?.min.z).toBeCloseTo(0, 5)
      }
    } finally {
      fixture.dispose()
    }
  }, 30_000)
})
