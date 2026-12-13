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
