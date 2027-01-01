import { describe, expect, test } from 'bun:test'
import { vec3 } from 'three/tsl'
import { cpuNode } from './__tests__/node-cpu'
import { mirrorRadianceNode, roomStandInNode, roomToneNode } from './facade-glass'

const tone = cpuNode({ V: 'vec3', N: 'vec3' }, ({ V, N }) => roomToneNode(V, N))
const mirror = cpuNode({ rgb: 'vec3' }, ({ rgb }) => mirrorRadianceNode(rgb))
const standIn = cpuNode(
  { night: 'float', near: 'float', opacity: 'float' },
  ({ night, near, opacity }) => roomStandInNode(vec3(1), night, near, opacity),
)
const N = [0, 0, 1]
/** Towards an eye 30 m out, `up` metres above the point it looks at. */
const eyeAt = (up: number) => {
  const length = Math.hypot(30, up)
  return [0, up / length, 30 / length]
}

describe('the room behind far curtain-wall glass', () => {
  test('changes smoothly up a whole tower, with no line at any storey', () => {
    // A wall 60 m high, seen from its foot and from half way up, every 5 cm.
    for (const eye of [2, 30]) {
      let last = tone({ V: eyeAt(eye), N })
      for (let y = 0.05; y < 60; y += 0.05) {
        const next = tone({ V: eyeAt(eye - y), N })
        for (const [i, v] of next.entries()) expect(Math.abs(v - last[i]!)).toBeLessThan(0.002)
        last = next
      }
    }
  })

  test('shows a light ceiling from below, the back wall level, a dark floor from above', () => {
    const [below, level, above] = [-30, 0, 30].map((up) => tone({ V: eyeAt(up), N })[1]!)
    expect(below).toBeGreaterThan(level!)
    expect(above).toBeLessThan(level!)
  })

  test('replaces exactly the light the closing pane takes away', () => {
    const near = 0.3
    const night = 0.25
    const room = standIn({ night, near: 0, opacity: 1 })
    // Alpha blending: the pane times its opacity, plus what is behind times the rest.
    for (const opacity of [0.3, 0.4, 0.6, 0.85, 0.992]) {
      const pane = standIn({ night, near, opacity })
      for (const [i, lamp] of room.entries())
        expect(pane[i]! * opacity + lamp * (1 - opacity)).toBeCloseTo(lamp * (1 - near), 6)
    }
    // The real room shows alone while the pane is clear. By day nothing is added at all.
    expect(standIn({ night, near, opacity: near })).toEqual([0, 0, 0])
    expect(standIn({ night: 0, near, opacity: 0.992 })).toEqual([0, 0, 0])
  })

  test('leaves the mirrored sky untouched and tames a glint in its own hue', () => {
    for (const sky of [
      [0.02, 0.034, 0.114],
      [0.4, 0.62, 1],
      [0.95, 0.5, 0.2],
    ])
      for (const [i, v] of mirror({ rgb: sky }).entries()) expect(v).toBeCloseTo(sky[i]!, 6)
    let last = 1
    for (const peak of [1.01, 1.5, 3, 40, 5000]) {
      const [r, g, b] = mirror({ rgb: [peak, peak * 0.8, peak * 0.5] })
      expect(r).toBeGreaterThan(last)
      expect(r).toBeLessThan(2)
      expect(g! / r!).toBeCloseTo(0.8, 6)
      expect(b! / r!).toBeCloseTo(0.5, 6)
      last = r!
    }
  })
})
