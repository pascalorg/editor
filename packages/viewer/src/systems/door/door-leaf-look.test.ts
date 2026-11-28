// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { DoorNode, getSlidingLeaves } from '@pascal-app/core'
import {
  DOOR_STYLES,
  type DoorStyle,
  doorStyleLook,
  doorTypeFields,
  slidingStyleChange,
} from '@pascal-app/core/building'
import * as THREE from 'three'
import { buildDoorPreviewMesh } from './door-system'

/**
 * A leaf's look (its style or segments, and the door's paint) on every sliding layout: each moving
 * leaf is built from the same segments, an automatic door's leaves alike whatever their track, and
 * every part carries a slot the paint tool can pick.
 */

const AUTOMATIC = [
  ['single left', 'single', undefined, { slideDirection: 'left' }],
  ['single right', 'single', undefined, { slideDirection: 'right' }],
  ['bi-parting', 'bi-parting', undefined, {}],
  ['telescopic 2', 'telescopic', 2, {}],
  ['telescopic 3', 'telescopic', 3, { slideDirection: 'right' }],
  ['telescopic 2+2', 'telescopic-bi-parting', 4, {}],
  ['telescopic 3+3', 'telescopic-bi-parting', 6, {}],
] as const

/** An automatic door as the Layout row writes it, then `fields` over it. */
function automatic(index: number, fields: Partial<DoorNode> = {}) {
  const [, style, count, over] = AUTOMATIC[index]!
  const sliding = DoorNode.parse({ ...doorTypeFields('sliding'), frameThickness: 0.02, ...over })
  return DoorNode.parse({
    ...sliding,
    ...slidingStyleChange(sliding, style, count),
    transomHeight: 0.3,
    ...fields,
  })
}

const IN_OPENING = [
  ['patio 2', { slidingStyle: 'patio', leafCount: 2 }],
  ['patio 3', { slidingStyle: 'patio', leafCount: 3 }],
  ['bypass 2', { slidingStyle: 'bypass', leafCount: 2 }],
  ['bypass 4', { slidingStyle: 'bypass', leafCount: 4 }],
] as const

const leafGroups = (mesh: THREE.Object3D) =>
  mesh.children.filter((child) => child.name.startsWith('door-sliding'))

/** The meshes of a part, by slot. */
function slotCounts(part: THREE.Object3D) {
  const counts: Record<string, number> = {}
  part.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return
    const slot = String(child.userData.slotId)
    counts[slot] = (counts[slot] ?? 0) + 1
  })
  return counts
}

const hasGlass = (style: DoorStyle) =>
  doorStyleLook(style).segments.some((segment) => segment.type === 'glass')

describe('a leaf style on every sliding layout', () => {
  for (const [index, [name]] of AUTOMATIC.entries())
    test(`${name}: every leaf, on every track, takes each style`, () => {
      for (const style of DOOR_STYLES) {
        const door = automatic(index, doorStyleLook(style))
        const groups = leafGroups(buildDoorPreviewMesh(door))
        expect(groups).toHaveLength(getSlidingLeaves(door).length)
        const [first, ...others] = groups.map(slotCounts)
        // No pull: the leaves differ in width and track only, never in what they are made of.
        for (const counts of others) expect([style, counts]).toEqual([style, first])
        expect([style, (first!.glass ?? 0) > 0]).toEqual([style, hasGlass(style)])
        expect([style, first!.panel ?? 0]).not.toEqual([style, 0])
      }
    })

  for (const [name, fields] of IN_OPENING)
    test(`${name}: every panel takes each style`, () => {
      for (const style of DOOR_STYLES) {
        const door = DoorNode.parse({
          ...doorTypeFields('sliding'),
          ...fields,
          ...doorStyleLook(style),
        })
        const groups = leafGroups(buildDoorPreviewMesh(door))
        expect(groups).toHaveLength(fields.leafCount)
        for (const counts of groups.map(slotCounts))
          expect([style, (counts.glass ?? 0) > 0]).toEqual([style, hasGlass(style)])
      }
    })
})

describe('a leaf in several parts', () => {
  // Three rows: three lites over a panel over two lites, as the Segments section builds them.
  const segments: DoorNode['segments'] = [
    {
      type: 'glass',
      heightRatio: 0.5,
      columnRatios: [1, 1, 1],
      dividerThickness: 0.02,
      panelDepth: 0.01,
      panelInset: 0.04,
    },
    {
      type: 'panel',
      heightRatio: 0.2,
      columnRatios: [1],
      dividerThickness: 0.03,
      panelDepth: 0.01,
      panelInset: 0.04,
    },
    {
      type: 'glass',
      heightRatio: 0.3,
      columnRatios: [1, 1],
      dividerThickness: 0.02,
      panelDepth: 0.01,
      panelInset: 0.04,
    },
  ]

  for (const [index, [name]] of AUTOMATIC.entries())
    test(`${name}: each leaf shows every lite and stays within its own width`, () => {
      const door = automatic(index, { segments, contentPadding: [0.04, 0.05] })
      const mesh = buildDoorPreviewMesh(door)
      mesh.updateMatrixWorld(true)
      const leaves = getSlidingLeaves(door)
      for (const leaf of leaves) {
        const group = mesh.getObjectByName(`door-sliding-leaf-${leaf.side}-${leaf.track}`)!
        expect(slotCounts(group).glass).toBe(5)
        const bounds = new THREE.Box3().setFromObject(group)
        expect(bounds.min.x).toBeGreaterThanOrEqual(leaf.x - leaf.width / 2 - 1e-6)
        expect(bounds.max.x).toBeLessThanOrEqual(leaf.x + leaf.width / 2 + 1e-6)
      }
    })

  for (const [name, fields] of IN_OPENING)
    test(`${name}: each panel shows every lite`, () => {
      const door = DoorNode.parse({
        ...doorTypeFields('sliding'),
        ...fields,
        segments,
        handle: false,
      })
      // A pull cuts the lite it sits in: a panel with one shows more pieces of glass.
      for (const counts of leafGroups(buildDoorPreviewMesh(door)).map(slotCounts))
        if (counts.hardware) expect(counts.glass).toBeGreaterThan(5)
        else expect(counts.glass).toBe(5)
    })
})

describe('paint on an automatic door', () => {
  const slots = {
    panel: '#aa3300',
    frame: '#223344',
    glass: '#88ccee',
    hardware: '#111111',
    operator: '#ffcc00',
  }
  const colour = (mesh: THREE.Mesh) =>
    (mesh.material as THREE.MeshStandardMaterial).color?.getHexString()

  test('side panels and transom wear the frame and glass paint', () => {
    const door = automatic(2, { slots })
    const fixed = buildDoorPreviewMesh(door).getObjectByName('door-fixed-lights')!
    const counts = slotCounts(fixed)
    expect(counts.frame).toBeGreaterThan(0)
    expect(counts.glass).toBeGreaterThan(0)
    fixed.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return
      const slot = child.userData.slotId as keyof typeof slots
      expect(colour(child)).toBe(slots[slot].slice(1))
    })
  })
})

describe('fixed side panels', () => {
  for (const [index, [name]] of AUTOMATIC.entries())
    test(`${name}: a paneled-glass door's side panels take its bottom panel`, () => {
      const door = automatic(index, doorStyleLook('paneled-glass'))
      const fixed = buildDoorPreviewMesh(door).getObjectByName('door-fixed-lights')!
      const sides = [door.sidelightLeft, door.sidelightRight].filter(Boolean).length
      expect(slotCounts(fixed).panel).toBe(sides)
    })
})

describe('the optional pull', () => {
  for (const [index, [name]] of AUTOMATIC.entries())
    test(`${name}: a pull on each side's leading leaf with the handle on, none with it off`, () => {
      const pulls = (handle: boolean) => {
        const door = automatic(index, { handle })
        const mesh = buildDoorPreviewMesh(door)
        return getSlidingLeaves(door).map((leaf) => {
          const group = mesh.getObjectByName(`door-sliding-leaf-${leaf.side}-${leaf.track}`)!
          return slotCounts(group).hardware ?? 0
        })
      }
      const door = automatic(index)
      const tracks = Math.max(...getSlidingLeaves(door).map((leaf) => leaf.track))
      const leading = getSlidingLeaves(door).map((leaf) => leaf.track === tracks)
      expect(pulls(false).every((count) => count === 0)).toBe(true)
      expect(pulls(true).map((count) => count > 0)).toEqual(leading)
    })
})
