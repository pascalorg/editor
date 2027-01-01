import { expect, test } from 'bun:test'
import { WallNode } from '@pascal-app/core'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { createSurfaceRoleMaterial } from '../../lib/materials'
import { getMaterialsForWall } from './wall-materials'

// Slot 0 is the wall's own body: its ends, its top and the reveals of its openings. A daylight scene
// has no ambient light, and Lambert takes none from the sky, so a Lambert reveal there is black.
test('opening reveals take the light of the sky, in the wall role colour, in every look', () => {
  for (const preset of ['clay', 'blueprint'] as const) {
    const role = createSurfaceRoleMaterial('wall', preset)
    expect(role).toBeInstanceOf(MeshStandardNodeMaterial)
    expect((role as MeshStandardNodeMaterial).metalness).toBe(0)
    for (const shading of ['rendered', 'solid'] as const)
      for (const textures of [true, false]) {
        const wall = WallNode.parse({
          id: `wall_reveal_${shading}_${textures}_${preset}`,
          start: [0, 0],
          end: [4, 0],
        })
        // The same material for every wall, so walls still batch.
        expect(getMaterialsForWall(wall, shading, textures, preset).visible[0]).toBe(role)
      }
  }
})
