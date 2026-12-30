import { expect, test } from 'bun:test'
import {
  TREE_FAR_MAX_TRIANGLES,
  TREE_FORMS,
  TREE_MAX_TRIANGLES,
  type TreeForm,
  type TreeInput,
  type TreeMesh,
  TreeNode,
} from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import { Mesh, type MeshStandardMaterial } from 'three'
import { treeBranching } from './branching'
import { buildTree, estimateTree } from './build'
import { buildTreeFarGeometry, buildTreeGeometry } from './geometry'
import { seasonFoliage } from './season'

const input = (extra: Partial<TreeInput> = {}): TreeInput => ({
  form: 'round',
  heightM: 9,
  foliage: '#609343',
  density: 0.85,
  seed: 5,
  gen: 1,
  ...extra,
})

/** Widest reach from the trunk axis between two shares of the height. */
function reach(mesh: TreeMesh, heightM: number, low: number, high: number) {
  let radius = 0
  for (let i = 0; i < mesh.position.length; i += 3) {
    const y = mesh.position[i + 1]! / heightM
    if (y >= low && y <= high)
      radius = Math.max(radius, Math.hypot(mesh.position[i]!, mesh.position[i + 2]!))
  }
  return radius
}

const leafCards = ({ position, barkUV, sprigCorners }: TreeMesh) =>
  (position.length / 3 - barkUV.length / 2) / sprigCorners

test.each([...TREE_FORMS])('a %s spends exactly its estimate at every density', (form) => {
  for (const extra of [
    {},
    { density: 1, branchDensity: 1 },
    { density: 0.1, branchDensity: 0 },
    { density: 0 },
    { heightM: 0.2 },
    { heightM: 60, spreadM: 3 },
  ]) {
    const tree = input({ form, ...extra })
    const { near, far } = buildTree(tree)
    const estimate = estimateTree(tree)
    expect(near.index.length).toBe(estimate.triangles * 3)
    expect(far.index.length).toBe(estimate.farTriangles * 3)
    expect(estimate.triangles).toBeLessThanOrEqual(TREE_MAX_TRIANGLES)
    expect(estimate.farTriangles).toBeLessThanOrEqual(TREE_FAR_MAX_TRIANGLES)
    for (const mesh of [near, far]) {
      expect(mesh.position.every(Number.isFinite)).toBe(true)
      expect(mesh.normal.every(Number.isFinite)).toBe(true)
      expect(Math.max(...mesh.index)).toBeLessThan(mesh.position.length / 3)
    }
  }
})

test('each Mediterranean form keeps its silhouette', () => {
  const near = (form: TreeForm) => buildTree(input({ form })).near
  const palm = near('palm')
  // A bare trunk under a head of fronds.
  expect(reach(palm, 9, 0.1, 0.5)).toBeLessThan(0.5)
  expect(reach(palm, 9, 0.7, 1)).toBeGreaterThan(1.5)
  const cypress = near('cypress')
  // A column clothed from near the ground, drawn in at the tip.
  expect(reach(cypress, 9, 0, 1)).toBeLessThan(1)
  expect(reach(cypress, 9, 0.15, 0.3)).toBeGreaterThan(0.5)
  expect(reach(cypress, 9, 0.97, 1)).toBeLessThan(0.4)
  const umbrella = near('umbrella')
  // Clear below, then a parasol as wide as the crown.
  expect(reach(umbrella, 9, 0.05, 0.45)).toBeLessThan(0.8)
  expect(reach(umbrella, 9, 0.75, 1)).toBeGreaterThan(4)
  const olive = near('olive')
  // A crown nearly as wide as it is tall, over several leaning trunks.
  expect(reach(olive, 9, 0.4, 0.9)).toBeGreaterThan(3.5)
  expect(treeBranching(input({ form: 'olive' }) as never).stems).toBeGreaterThan(1)
})

test('a form this version does not know grows as a round tree', () => {
  const unknown = input({ form: 'baobab' as TreeForm })
  expect(treeBranching({ ...unknown, spreadM: 7, branchDensity: 0.5 })).toEqual(
    treeBranching({ ...input(), spreadM: 7, branchDensity: 0.5 }),
  )
  expect(buildTree(unknown)).toEqual(buildTree(input()))
  const node = { ...TreeNode.parse({ heightM: 6 }), form: 'baobab' } as unknown as TreeNode
  const group = buildTreeGeometry(node)
  expect(group.children[0]).toBeInstanceOf(Mesh)
  disposeObject3DResources(group)
})

test('evergreens keep their leaves in winter and never turn in autumn', () => {
  for (const form of ['palm', 'cypress', 'umbrella', 'olive'] as const) {
    const summer = leafCards(buildTree(input({ form })).near)
    expect(leafCards(buildTree(input({ form, season: 'winter' })).near)).toBe(summer)
    expect(seasonFoliage(form, 'autumn')).toBe(seasonFoliage('conifer', 'autumn'))
  }
})

test('only palms draw from the frond atlas', () => {
  const palm = buildTreeGeometry(TreeNode.parse({ form: 'palm' }))
  const far = buildTreeFarGeometry(TreeNode.parse({ form: 'palm', bark: 'pine' }))
  const olive = buildTreeGeometry(TreeNode.parse({ form: 'olive' }))
  const map = (group: typeof palm) => {
    const mesh = group.children[0] as Mesh
    const uv = [...mesh.geometry.attributes.uv!.array]
    expect(uv.every((value) => value >= 0 && value <= 1)).toBe(true)
    return (mesh.material as MeshStandardMaterial).map!
  }
  expect(map(palm).name).toBe('Palm fronds and bark')
  expect(map(far).name).toBe('Palm fronds and pine bark')
  expect(map(olive).name).toBe('Tree sprigs and bark')
  for (const group of [palm, far, olive]) disposeObject3DResources(group)
})
