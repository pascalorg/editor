import { describe, expect, test } from 'bun:test'
import { float, normalize, vec3 } from 'three/tsl'
import { MeshPhysicalNodeMaterial, type NodeBuilder } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import { brushedLobe, lampHighlight } from './lamp-anisotropy'
import { lampLobe } from './lamp-near-field'

const NARROW = 0.1
const N = vec3(0, 0, 1)
const T = vec3(1, 0, 0)
const B = vec3(0, 1, 0)

/** The highlight of a lamp straight ahead, seen from a view tilted by (x, y). */
const at = cpuNode({ tilt: 'vec3', wide: 'float' }, ({ tilt, wide }) => {
  const view = normalize(tilt.add(N))
  const lobe = brushedLobe([N, T, B], view, N, wide, float(NARROW))
  return vec3(lobe, lampLobe(N, view, N, float(NARROW)), 0)
})

describe('the highlight of a lamp on brushed metal', () => {
  test('is the round one where the roughnesses are equal', () => {
    for (const tilt of [
      [0, 0, 0],
      [0.1, 0, 0],
      [0.2, -0.3, 0],
      [-0.6, 0.5, 0],
    ]) {
      const [brushed, round] = at({ tilt, wide: NARROW })
      expect(brushed!).toBeCloseTo(round!, 8)
    }
  })

  test('is a gleam along the rough axis, no wider across it, with no light added', () => {
    const share = (tilt: number[]) =>
      at({ tilt, wide: 0.6 })[0]! / at({ tilt: [0, 0, 0], wide: 0.6 })[0]!
    const round = at({ tilt: [0, 0.4, 0], wide: 0.6 })[1]! / at({ tilt: [0, 0, 0], wide: 0.6 })[1]!
    expect(share([0.4, 0, 0])).toBeGreaterThan(5 * round)
    expect(share([0, 0.4, 0])).toBeCloseTo(round, 2)
    // Drawn out, the same light peaks lower.
    const [brushed, whole] = at({ tilt: [0, 0, 0], wide: 0.6 })
    expect(brushed!).toBeLessThan(whole!)
  })
})

describe('the brushed highlight is compiled', () => {
  const nodes = (material: MeshPhysicalNodeMaterial, ultra: boolean) => {
    const renderer = { getMRT: () => (ultra ? { has: () => true } : null) }
    const highlight = lampHighlight(
      { material, renderer } as unknown as NodeBuilder,
      N,
      N,
      float(NARROW),
    )
    let axes = 0
    highlight(N).traverse((node) => {
      if ((node as { name?: string }).name?.startsWith('Anisotropy')) axes++
    })
    return axes
  }
  const brushed = new MeshPhysicalNodeMaterial({ anisotropy: 0.8 })

  test('on Ultra for brushed metal, and nowhere else', () => {
    expect(nodes(brushed, true)).toBeGreaterThan(0)
    expect(nodes(brushed, false)).toBe(0)
    expect(nodes(new MeshPhysicalNodeMaterial(), true)).toBe(0)
  })
})
