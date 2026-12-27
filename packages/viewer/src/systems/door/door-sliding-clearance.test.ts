// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import * as THREE from 'three'
import { buildDoorDraft, poseDoorMovingParts } from './door-recipe'

// Each automatic variant with the side panels its leaves park behind.
const VARIANTS: Record<string, Partial<DoorNode>> = {
  single: { slidingStyle: 'single', leafCount: 1, width: 1, sidelightLeft: 1.1 },
  'bi-parting': {
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.6,
    sidelightLeft: 0.9,
    sidelightRight: 0.9,
  },
  'telescopic 2': { slidingStyle: 'telescopic', leafCount: 2, width: 1.2, sidelightLeft: 0.7 },
  'telescopic 3': { slidingStyle: 'telescopic', leafCount: 3, width: 1.5, sidelightLeft: 0.6 },
  'centre 2+2': {
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 4,
    width: 2,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
  },
  'centre 3+3': {
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 6,
    width: 2.4,
    sidelightLeft: 0.5,
    sidelightRight: 0.5,
  },
}
const FRAME_DEPTHS = [0.05, 0.1, 0.2, 0.3]
const STATES = [0, 0.25, 0.5, 0.75, 1]
// Overlaps thinner than this are faces touching, not solids crossing.
const EPS = 1e-6

const boxOf = (object: THREE.Object3D) => {
  object.updateMatrixWorld(true)
  return new THREE.Box3().setFromObject(object)
}
const crosses = (a: THREE.Box3, b: THREE.Box3) =>
  a.min.x < b.max.x - EPS &&
  b.min.x < a.max.x - EPS &&
  a.min.y < b.max.y - EPS &&
  b.min.y < a.max.y - EPS &&
  a.min.z < b.max.z - EPS &&
  b.min.z < a.max.z - EPS

/** Every solid that stays put: jambs, head, side panel members, rails and lights. */
const fixedSolids = (root: THREE.Object3D, leaves: THREE.Object3D[]) => {
  const solids: { name: string; mesh: THREE.Mesh }[] = []
  root.traverse((part) => {
    if (!(part instanceof THREE.Mesh)) return
    const slot = part.userData.slotId
    if (slot !== 'frame' && slot !== 'panel' && slot !== 'glass') return
    for (let up: THREE.Object3D | null = part; up; up = up.parent) if (leaves.includes(up)) return
    solids.push({ name: `${part.parent?.name || 'door'}/${slot}`, mesh: part })
  })
  return solids
}

describe('automatic sliding leaves clear the frame', () => {
  for (const mounting of ['reveal', 'face'] as const)
    for (const [variant, over] of Object.entries(VARIANTS))
      test(`${mounting}, ${variant}: no leaf crosses a jamb or a side panel`, () => {
        const crossings: string[] = []
        for (const frameDepth of FRAME_DEPTHS) {
          const door = DoorNode.parse({
            doorType: 'sliding',
            height: 2.1,
            frameThickness: 0.05,
            frameDepth,
            mounting,
            operator: 'exposed',
            handle: false,
            ...over,
          })
          const root = buildDoorDraft(door)
          const leaves: THREE.Object3D[] = []
          root.traverse((part) => {
            if (part.name.startsWith('door-sliding-leaf-')) leaves.push(part)
          })
          expect(leaves.length).toBe(door.leafCount)
          const solids = fixedSolids(root, leaves)
          for (const t of STATES) {
            poseDoorMovingParts(door, root, t)
            for (const leaf of leaves) {
              const box = boxOf(leaf)
              for (const solid of solids)
                if (crosses(box, boxOf(solid.mesh)))
                  crossings.push(`depth ${frameDepth}, t ${t}: ${leaf.name} × ${solid.name}`)
            }
          }
        }
        expect([...new Set(crossings)]).toEqual([])
      })
})

/** Every part of a face-mounted door that stands on the wall face: leaves, operator, floor guides. */
const faceParts = (root: THREE.Object3D) => {
  const parts: THREE.Object3D[] = []
  root.traverse((part) => {
    if (
      part.name.startsWith('door-sliding-leaf-') ||
      part.name === 'door-operator-box' ||
      part.name === 'door-operator-cover' ||
      part.name === 'door-floor-guide'
    )
      parts.push(part)
  })
  return parts
}

describe('face-mounted leaves stand in front of the wall face', () => {
  for (const [variant, over] of Object.entries(VARIANTS))
    test(`${variant}: nothing on the face is inside the wall, whatever its frame depth`, () => {
      const inside: string[] = []
      for (const wallThickness of [0.1, 0.2, 0.3])
        for (const frameDepth of [0.05, 0.07, 0.1, 0.2, 0.3, 0.4])
          for (const mountingOffset of [0, 0.02])
            for (const operator of ['exposed', 'flush', 'hidden'] as const) {
              const door = DoorNode.parse({
                doorType: 'sliding',
                height: 2.1,
                frameThickness: 0.05,
                frameDepth,
                mounting: 'face',
                mountingOffset,
                operator,
                floorGuide: 'pins',
                handle: false,
                ...over,
              })
              const root = buildDoorDraft(door, { wallThickness })
              // The wall's front face, or a frame standing proud of it.
              const face = Math.max(wallThickness, frameDepth) / 2
              for (const t of [0, 1]) {
                poseDoorMovingParts(door, root, t)
                for (const part of faceParts(root)) {
                  const back = boxOf(part).min.z
                  if (back < face - EPS)
                    inside.push(
                      `wall ${wallThickness}, frame ${frameDepth}, offset ${mountingOffset}, ${operator}, t ${t}: ${part.name} back at ${back.toFixed(3)} < ${face}`,
                    )
                }
              }
            }
      expect(inside).toEqual([])
    })

  test('a 70 mm frame in a 300 mm wall: track 1 clears the face by the offset', () => {
    const door = DoorNode.parse({
      doorType: 'sliding',
      height: 2.1,
      frameThickness: 0.05,
      frameDepth: 0.07,
      mounting: 'face',
      mountingOffset: 0.02,
      handle: false,
      ...VARIANTS.single,
    })
    const root = buildDoorDraft(door, { wallThickness: 0.3 })
    const leaf = faceParts(root).find((part) => part.name.startsWith('door-sliding-leaf-'))!
    // The leaf used to park at 85–125 mm, inside the wall whose face is at 150 mm.
    expect(boxOf(leaf).min.z).toBeGreaterThanOrEqual(0.15 + 0.02 - EPS)
  })
})

describe('a face-mounted operator box clears the casing on its face', () => {
  for (const [variant, over] of Object.entries(VARIANTS))
    test(`${variant}: the box does not cut the casing head or legs`, () => {
      const crossings: string[] = []
      for (const mountingOverlap of [0, 0.05, 0.15])
        for (const transomHeight of [0, 0.3]) {
          const door = DoorNode.parse({
            doorType: 'sliding',
            height: 2.1,
            frameThickness: 0.05,
            mounting: 'face',
            mountingOverlap,
            transomHeight,
            operator: 'exposed',
            casingFaceA: true,
            casingFaceB: true,
            handle: false,
            ...over,
          })
          const root = buildDoorDraft(door, { wallThickness: 0.2, casingHost: { thickness: 0.2 } })
          const box = faceParts(root).find((part) => part.name === 'door-operator-box')!
          const casings: THREE.Mesh[] = []
          root.traverse((part) => {
            if (part instanceof THREE.Mesh && String(part.userData.slotId).startsWith('casing-'))
              casings.push(part)
          })
          expect(casings.length).toBeGreaterThan(0)
          for (const casing of casings)
            if (crosses(boxOf(box), boxOf(casing)))
              crossings.push(
                `overlap ${mountingOverlap}, transom ${transomHeight}: ${casing.userData.slotId}`,
              )
        }
      expect([...new Set(crossings)]).toEqual([])
    })
})
