import { expect, test } from 'bun:test'
import { TREE_FORMS } from '@pascal-app/core'
import { buildTree } from './build'

// The bark tile repeats by mirroring inside the atlas. A fold that lands inside a face
// gives that face one texture coordinate along an edge, and its bark smears into a streak.
test('bark folds land on vertices at both levels', () => {
  for (const form of TREE_FORMS)
    for (const seed of [1, 2, 3]) {
      const built = buildTree({ form, heightM: 8, foliage: '#609343', density: 0.85, seed, gen: 1 })
      for (const mesh of [built.near, built.far]) {
        const wood = mesh.barkUV.length / 2
        let area = 0
        let smeared = 0
        for (let i = 0; i < mesh.index.length; i += 3) {
          const [a, b, c] = [mesh.index[i]!, mesh.index[i + 1]!, mesh.index[i + 2]!]
          if (a >= wood || b >= wood || c >= wood) continue
          const p = (k: number, j: number) => mesh.position[3 * k + j]!
          const e1 = [0, 1, 2].map((j) => p(b, j) - p(a, j))
          const e2 = [0, 1, 2].map((j) => p(c, j) - p(a, j))
          const size =
            Math.hypot(
              e1[1]! * e2[2]! - e1[2]! * e2[1]!,
              e1[2]! * e2[0]! - e1[0]! * e2[2]!,
              e1[0]! * e2[1]! - e1[1]! * e2[0]!,
            ) / 2
          const uv = (k: number, j: number) => mesh.barkUV[2 * k + j]!
          const span =
            (uv(b, 0) - uv(a, 0)) * (uv(c, 1) - uv(a, 1)) -
            (uv(c, 0) - uv(a, 0)) * (uv(b, 1) - uv(a, 1))
          area += size
          if (Math.abs(span) < 1e-4) smeared += size
        }
        expect(smeared / area).toBeLessThan(0.03)
      }
    }
})
