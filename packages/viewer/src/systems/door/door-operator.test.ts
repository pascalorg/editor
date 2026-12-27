// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { DoorNode, doorSlots, OPENING_CASING_PROUD } from '@pascal-app/core'
import { doorStyleLook } from '@pascal-app/core/building'
import * as THREE from 'three'
import { buildDoorPreviewMesh, poseDoorMovingParts } from '../../index'
import { buildDoorDraft } from './door-recipe'

// No host wall: the frame is as deep as the default 0.1 m wall.
const automatic = (over: Partial<DoorNode> = {}) =>
  DoorNode.parse({
    id: 'door_automatic',
    doorType: 'sliding',
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.1,
    height: 2.1,
    frameThickness: 0.02,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
    handle: false,
    operator: 'exposed',
    ...over,
  })

const bounds = (object: THREE.Object3D) => {
  object.updateMatrixWorld(true)
  return new THREE.Box3().setFromObject(object)
}
const bottom = -2.1 / 2

describe('operator box', () => {
  test('in the reveal it fills the head of the cutout, across the side panels', () => {
    const mesh = buildDoorPreviewMesh(automatic())
    const box = bounds(mesh.getObjectByName('door-operator-box')!)
    expect(box.min.x).toBeCloseTo(-0.55 - 0.6, 6)
    expect(box.max.x).toBeCloseTo(0.55 + 0.6, 6)
    expect(box.min.y).toBeCloseTo(bottom + 2.1, 6)
    expect(box.max.y).toBeCloseTo(bottom + 2.1 + 0.15, 6)
    // Through the wall, proud of the front face over the track.
    expect(box.min.z).toBeCloseTo(-0.05, 6)
    expect(box.max.z).toBeGreaterThan(0.05)
    // The hit box (and so the wall cutout) takes the head.
    expect(bounds(mesh).max.y).toBeCloseTo(bottom + 2.25, 6)
  })

  test('on the wall face it sits over the leaves, which lap the head', () => {
    const mesh = buildDoorPreviewMesh(
      automatic({ mounting: 'face', operatorHeight: 0.2, sidelightLeft: 0, sidelightRight: 0 }),
    )
    const box = bounds(mesh.getObjectByName('door-operator-box')!)
    expect(box.min.y).toBeCloseTo(bottom + 2.1 + 0.05, 6)
    expect(box.max.y).toBeCloseTo(bottom + 2.1 + 0.05 + 0.2, 6)
    // Off the wall face by a casing's projection, clear of the casing there.
    expect(box.min.z).toBeCloseTo(0.05 + OPENING_CASING_PROUD, 6)
    // As long as the rail: the leaves parked open on the wall beside the opening.
    expect(box.max.x - box.min.x).toBeGreaterThan(2 * 1.1)
    const leaf = bounds(mesh.getObjectByName('door-sliding-leaf-left-1')!)
    // Past the head by the 5 cm lap (less the leaf's own rounding), under the box.
    expect(leaf.max.y).toBeGreaterThan(bottom + 2.1 + 0.04)
    expect(leaf.max.y).toBeLessThanOrEqual(box.min.y + 1e-6)
    expect(leaf.min.z).toBeGreaterThan(0.05)
  })

  test('a flush operator shows its cover strip; a hidden one and a manual door nothing', () => {
    const flush = buildDoorPreviewMesh(automatic({ operator: 'flush' }))
    expect(flush.getObjectByName('door-operator-cover')).toBeDefined()
    expect(flush.getObjectByName('door-operator-box')).toBeUndefined()
    for (const operator of ['hidden', undefined] as const) {
      const mesh = buildDoorPreviewMesh(automatic({ operator }))
      expect(mesh.getObjectByName('door-operator-box')).toBeUndefined()
      expect(mesh.getObjectByName('door-operator-cover')).toBeUndefined()
    }
  })

  test('the box stays put while the leaves open', () => {
    const door = automatic({ operationState: 0 })
    const mesh = buildDoorPreviewMesh(door)
    const box = mesh.getObjectByName('door-operator-box')!
    const closed = bounds(box)
    poseDoorMovingParts(door, mesh, 1)
    expect(bounds(box).equals(closed)).toBe(true)
  })
})

describe('transom over the operator', () => {
  test('the transom stands on the head, never drawn across the box', () => {
    // The builder's draft: the rendered door merges each group's glass into one part.
    const mesh = buildDoorDraft(automatic({ transomHeight: 0.4, ...doorStyleLook('all-glass') }))
    const fixed = mesh.getObjectByName('door-fixed-lights')!
    const head = { min: bottom + 2.1, max: bottom + 2.1 + 0.15 }
    let glass = 0
    fixed.traverse((part) => {
      if (!(part instanceof THREE.Mesh) || part.userData.slotId !== 'glass') return
      const box = bounds(part)
      // Side panel glass stays under the head, transom glass over it.
      expect(box.max.y <= head.min + 1e-6 || box.min.y >= head.max - 1e-6).toBe(true)
      if (box.min.y >= head.max - 1e-6) glass++
    })
    // One bay over each side panel and one over the leaves.
    expect(glass).toBe(3)
    expect(bounds(fixed).max.y).toBeCloseTo(bottom + 2.1 + 0.15 + 0.4, 6)
  })
})

describe('floor guide', () => {
  const guides = (door: DoorNode) => {
    const found: THREE.Object3D[] = []
    // The builder's draft: the rendered door merges the pins into one part.
    buildDoorDraft(door).traverse((part) => {
      if (part.name === 'door-floor-guide') found.push(part)
    })
    return found
  }

  test('guide pins by default, a floor track or none on request', () => {
    expect(guides(automatic())).toHaveLength(2)
    expect(
      guides(automatic({ slidingStyle: 'single', leafCount: 1, sidelightRight: 0 })),
    ).toHaveLength(1)
    const [track] = guides(automatic({ floorGuide: 'track' }))
    expect(bounds(track!).min.y).toBeCloseTo(bottom, 6)
    expect(guides(automatic({ floorGuide: 'none' }))).toHaveLength(0)
  })
})

describe('operator paint slot', () => {
  test('the box is painted on its own slot, in the frame finish until then', () => {
    const door = automatic({ slots: { frame: '#336699' } })
    const box = buildDoorPreviewMesh(door).getObjectByName('door-operator-box') as THREE.Mesh
    expect(box.userData.slotId).toBe('operator')
    const frameColour = (box.material as THREE.MeshStandardMaterial).color?.getHexString()
    expect(frameColour).toBe('336699')
    const painted = buildDoorPreviewMesh({
      ...door,
      slots: { frame: '#336699', operator: '#aa0000' },
    })
    const own = painted.getObjectByName('door-operator-box') as THREE.Mesh
    expect((own.material as THREE.MeshStandardMaterial).color?.getHexString()).toBe('aa0000')
  })

  test('only a door with a visible operator declares the slot', () => {
    const ids = (door: DoorNode) => doorSlots(door).map((slot) => slot.slotId)
    expect(ids(automatic())).toContain('operator')
    expect(ids(automatic({ operator: 'flush' }))).toContain('operator')
    expect(ids(automatic({ operator: 'hidden' }))).not.toContain('operator')
    expect(ids(DoorNode.parse({}))).not.toContain('operator')
  })
})
