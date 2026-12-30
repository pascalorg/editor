import { expect, test } from 'bun:test'
import { poolPlugin } from '@pascal-app/plugin-pool'
import type { ViewerContribution } from '@pascal-app/viewer'
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry } from 'three'
import { withPoolWaterBodies } from './pool-water'

test('withPoolWaterBodies exposes pool water sheet and shell floor depth via viewer contribution', () => {
  const augmented = withPoolWaterBodies(poolPlugin)
  const poolDef = augmented.nodes?.find((node) => node.kind === 'pool:pool')
  expect(poolDef).toBeDefined()

  const viewer = poolDef?.extensions?.['pascal:viewer'] as ViewerContribution | undefined
  expect(typeof viewer?.waterBodies).toBe('function')

  const sheet = new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial())
  sheet.name = 'pool-water'
  sheet.rotation.x = -Math.PI / 2
  sheet.position.set(0, -0.1, 0)

  const floor = new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial())
  floor.name = 'pool-shell-floor'
  floor.rotation.x = -Math.PI / 2
  floor.position.set(0, -1.6, 0)

  const group = new Group().add(sheet, floor)
  group.updateMatrixWorld(true)

  const bodies = viewer!.waterBodies!({ id: 'pool_1', type: 'pool:pool' } as never, group)
  expect(bodies).toHaveLength(1)
  expect(bodies[0]!.mesh).toBe(sheet)
  expect(bodies[0]!.open).toBe(false)
  expect(bodies[0]!.bedY!(-0.1)).toBeCloseTo(-1.6)
})
