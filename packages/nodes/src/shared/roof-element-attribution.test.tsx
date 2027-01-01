import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  placementHitHost,
  RoofGlazing,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { generateRoofSegmentGeometry, useViewer } from '@pascal-app/viewer'
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { installMountedScene, LevelScene, mount, SceneSystems, settle } from '../__tests__/harness'
import RoofSystems from '../roof/system'

installMountedScene()

type Variant = 'opaque' | 'custom-gap' | 'trim-gap' | 'glazed-gap' | 'curved-gap'
const query = (variant: Variant): [number, number] =>
  variant === 'trim-gap' ? [3.7, 2.7] : variant === 'curved-gap' ? [3.5, 2.8] : [0, 0]
async function fixture(
  variant: Variant,
  reversed: boolean,
  transformed: boolean,
  extras: {
    host?: Partial<RoofSegmentNode>
    competitor?: Partial<RoofSegmentNode>
  } = {},
) {
  const building = BuildingNode.parse({
    id: 'building_b',
    position: transformed ? [21, 7, -13] : [0, 0, 0],
    rotation: transformed ? [0, 0.43, 0] : [0, 0, 0],
    children: ['level_l'],
  })
  const level = LevelNode.parse({
    id: 'level_l',
    parentId: building.id,
    level: 0,
    children: ['roof_r'],
  })
  const roof = RoofNode.parse({
    id: 'roof_r',
    parentId: level.id,
    position: transformed ? [-2, 3, 1] : [0, 0, 0],
    rotation: transformed ? -0.31 : 0,
    children: reversed ? ['rseg_b', 'rseg_a'] : ['rseg_a', 'rseg_b'],
  })
  const a = RoofSegmentNode.parse({
    id: 'rseg_a',
    parentId: roof.id,
    roofType: 'shed',
    pitch: 0,
    width: 8,
    depth: 6,
    position: transformed ? [1, 0.7, -1] : [0, 0, 0],
    rotation: transformed ? 0.27 : 0,
    wallHeight: 2,
    wallThickness: 0,
    deckThickness: 1,
    shingleThickness: 0.05,
    overhang: 0,
    gableOverhang: 0,
    children: [],
    ...extras.host,
  })
  // In transformed cases B has its OWN distinct frame. Preserve the chosen
  // point's B-local gap membership by rotating B around that physical point.
  const delta = transformed ? 0.41 : 0
  const [qx, qz] = query(variant)
  const [bx, bz]: [number, number] = transformed && variant === 'opaque' ? [0.4, -0.3] : [qx, qz]
  const dx = qx - (Math.cos(delta) * bx + Math.sin(delta) * bz)
  const dz = qz - (-Math.sin(delta) * bx + Math.cos(delta) * bz)
  const b = RoofSegmentNode.parse({
    ...a,
    id: 'rseg_b',
    partOf: undefined,
    wallHeight: 2.9,
    deckThickness: 0.01,
    shingleThickness: 0.01,
    children: [],
    rotation: a.rotation + delta,
    position: [
      a.position[0] + Math.cos(a.rotation) * dx + Math.sin(a.rotation) * dz,
      a.position[1],
      a.position[2] - Math.sin(a.rotation) * dx + Math.cos(a.rotation) * dz,
    ],
    ...(variant === 'custom-gap'
      ? {
          managedByParent: false,
          shedFootprintPieces: [
            [
              [-4, -3],
              [-1, -3],
              [-1, 3],
              [-4, 3],
            ],
            [
              [1, -3],
              [4, -3],
              [4, 3],
              [1, 3],
            ],
          ],
        }
      : {}),
    ...(variant === 'trim-gap' ? { trim: { ...a.trim, frontRightX: 1, frontRightZ: 1 } } : {}),
    ...(variant === 'glazed-gap'
      ? {
          roofSystem: 'glazed',
          glazing: RoofGlazing.parse({
            across: { layout: 'count', count: 1 },
            along: { layout: 'count', count: 1 },
            panelType: 'empty',
            glazedEnds: false,
          }),
        }
      : {}),
    ...(variant === 'curved-gap' ? { arc: { centerX: 0, centerZ: -10, radius: 10 } } : {}),
    ...extras.competitor,
  })
  const entries: AnyNode[] = [building, level, roof, a, b]
  useScene.setState({
    nodes: Object.fromEntries(entries.map((node) => [node.id, node])),
    rootNodeIds: [building.id],
    readOnly: false,
    dirtyNodes: new Set(entries.map((node) => node.id)),
  })
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  const renderer = await mount(
    <>
      <LevelScene building={building} level={level} posed />
      <SceneSystems />
      <RoofSystems />
    </>,
  )
  await settle(renderer, 5)
  clearSceneHistory()
  return { renderer, building, level, roof, a, b }
}
function roofMeshes(roof: RoofNode) {
  const object = sceneRegistry.nodes.get(roof.id)!
  object.updateWorldMatrix(true, true)
  const meshes: Mesh[] = []
  for (const name of ['merged-roof', 'painted-segments'])
    object.getObjectByName(name)?.traverseVisible((child) => {
      if ((child as Mesh).isMesh && (child as Mesh).geometry.getAttribute('position')?.count)
        meshes.push(child as Mesh)
    })
  expect(meshes.length).toBeGreaterThan(0)
  return meshes
}
function covering(f: Awaited<ReturnType<typeof fixture>>, point: [number, number]) {
  const segment = sceneRegistry.nodes.get(f.a.id)!
  segment.updateWorldMatrix(true, false)
  const origin = segment.localToWorld(new Vector3(point[0], 100, point[1]))
  const ray = new Raycaster(origin, new Vector3(0, -1, 0))
  const hit = ray
    .intersectObjects(roofMeshes(f.roof), false)
    .find((entry) => (entry.face?.normal.y ?? 0) > 0.1)
  if (!hit) throw new Error('Expected an actual committed native roof covering triangle')
  return { ray, hit, local: segment.worldToLocal(hit.point.clone()) }
}
function proveCompetitor(segment: RoofSegmentNode, point: [number, number], present: boolean) {
  // Separate native B construction proves that its gap is intrinsic, not
  // merely hidden/clipped by A in the committed merged scene.
  const geometry = generateRoofSegmentGeometry(segment)
  const materials = Array.from({ length: 8 }, () => new MeshBasicMaterial({ side: DoubleSide }))
  const mesh = new Mesh(geometry, materials)
  mesh.updateMatrixWorld(true)
  try {
    const hit = new Raycaster(new Vector3(point[0], 100, point[1]), new Vector3(0, -1, 0))
      .intersectObject(mesh)
      .find((entry) => (entry.face?.normal.y ?? 0) > 0.1)
    expect(Boolean(hit)).toBe(present)
    if (hit) expect(Math.abs(hit.point.y - 2.92)).toBeLessThan(0.00002)
  } finally {
    geometry.dispose()
    for (const material of materials) material.dispose()
  }
}
/** The segment that a thing put down on the roof at `at` is hosted by. */
const hostAt = (roof: RoofNode, at: Vector3) =>
  placementHitHost(roof, at.toArray(), useScene.getState().nodes, false).host.id

for (const variant of ['opaque', 'custom-gap', 'trim-gap', 'glazed-gap', 'curved-gap'] as const) {
  for (const reversed of [false, true]) {
    for (const transformed of [false, true]) {
      test(`a hit on a covering goes to the segment that covers there: ${variant}, reversed=${reversed}, transformed=${transformed}`, async () => {
        const f = await fixture(variant, reversed, transformed)
        proveCompetitor(
          f.b,
          transformed && variant === 'opaque' ? [0.4, -0.3] : query(variant),
          variant === 'opaque',
        )
        const { hit, local } = covering(f, query(variant))
        // A is covered at 2 + 1 + .05 = 3.05, B at 2.9 + .01 + .01 = 2.92: the bare structure of
        // B is the nearer to the hit, though A is what was hit.
        expect(Math.abs(local.y - 3.05)).toBeLessThan(0.00002)
        expect(hostAt(f.roof, hit.point)).toBe(f.a.id)
        await f.renderer.unmount()
      })
    }
  }
}
