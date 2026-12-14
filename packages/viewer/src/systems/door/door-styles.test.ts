import { describe, expect, test } from 'bun:test'
import { DoorNode, useScene, WallNode } from '@pascal-app/core'
import { DOOR_STYLES, doorStyleLook } from '@pascal-app/core/building'
import * as THREE from 'three'
import { buildDoorPreviewMesh } from './door-system'

/**
 * A front door, style "modern" ("flat slab"), rendered its frame and no leaf, so
 * the porch read as an open passage. A door style is a leaf look: whatever the style, the closed
 * leaf covers its opening.
 */
/** The boxes of a door's leaf meshes (its panels and glass), as the preview builds them. */
function leafBoxes(style: (typeof DOOR_STYLES)[number], slots = ['panel', 'glass']) {
  const wall = WallNode.parse({
    id: 'wall_style_test',
    start: [0, 0],
    end: [4, 0],
    thickness: 0.25,
  })
  const door = DoorNode.parse({
    id: 'door_style_test',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.15, 0],
    width: 1,
    height: 2.3,
    ...doorStyleLook(style),
  })
  const previous = useScene.getState().nodes
  useScene.setState({ nodes: { ...previous, [wall.id]: wall } })
  const mesh = buildDoorPreviewMesh(door)
  useScene.setState({ nodes: previous })
  mesh.updateMatrixWorld(true)
  const leaves: THREE.Box3[] = []
  mesh.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || child === mesh || !child.visible) return
    if (!slots.includes(child.userData.slotId)) return
    leaves.push(new THREE.Box3().setFromObject(child))
  })
  return { door, leaves }
}

function leafCoverage(style: (typeof DOOR_STYLES)[number]) {
  const { door, leaves } = leafBoxes(style)
  const [cx, cy] = [door.position[0], door.position[1]]
  const misses: string[] = []
  for (let i = 1; i < 10; i++)
    for (let j = 1; j < 10; j++) {
      const point = new THREE.Vector3(cx - 0.5 + (i / 10) * 1, cy - 1.15 + (j / 10) * 2.3, 0)
      const covered = leaves.some(
        (box) =>
          point.x >= box.min.x &&
          point.x <= box.max.x &&
          point.y >= box.min.y &&
          point.y <= box.max.y,
      )
      if (!covered) misses.push(`(${point.x.toFixed(2)}, ${point.y.toFixed(2)})`)
    }
  return misses
}

describe('door styles', () => {
  for (const style of DOOR_STYLES)
    test(`a ${style} door's leaf covers its opening`, () => {
      expect(leafCoverage(style)).toEqual([])
    })

  for (const style of DOOR_STYLES)
    test(`${style}: panel segments stay inside both leaf faces with recessed fields`, () => {
      const look = doorStyleLook(style)
      // Preserve every cell's dimensions while excluding the proud beads of glazed segments.
      const node = DoorNode.parse({
        ...look,
        segments: look.segments.map((segment) =>
          segment.type === 'glass' ? { ...segment, type: 'empty' } : segment,
        ),
      })
      const mesh = buildDoorPreviewMesh(node)
      mesh.updateMatrixWorld(true)
      const leafDepth = 0.04
      const recessedYCenters = new Set<string>()
      let hasFrontRecessed = false
      let hasBackRecessed = false
      mesh.traverse((part) => {
        if (!(part instanceof THREE.Mesh) || part.userData.slotId !== 'panel') return
        const leaf = part.parent!
        const positions = part.geometry.getAttribute('position')
        const normals = part.geometry.getAttribute('normal')
        for (let i = 0; i < positions.count; i++) {
          const point = leaf.worldToLocal(
            part.localToWorld(new THREE.Vector3().fromBufferAttribute(positions, i)),
          )
          // Swing leaves pivot at one face; measure z from the leaf's mid-plane.
          point.z += leaf.position.z
          expect(Math.abs(point.z)).toBeLessThanOrEqual(leafDepth / 2 + 1e-6)
          if (Math.abs(point.z) < leafDepth / 2 - 1e-4) {
            if (normals.getZ(i) > 0.999) {
              hasFrontRecessed = true
              recessedYCenters.add(`${Math.round(point.x * 5)}:${Math.round(point.y * 5)}`)
            } else if (normals.getZ(i) < -0.999) {
              hasBackRecessed = true
            }
          }
        }
      })
      const expectedFields = node.segments.reduce(
        (sum, segment) =>
          sum +
          (segment.type === 'panel' && segment.panelDepth !== 0 ? segment.columnRatios.length : 0),
        0,
      )
      expect(hasFrontRecessed).toBe(expectedFields > 0)
      expect(hasBackRecessed).toBe(expectedFields > 0)
      if (expectedFields > 0) expect(recessedYCenters.size).toBeGreaterThanOrEqual(expectedFields)
    })
})

/**
 * The raised inner panels of a panelled leaf are on both of its faces: seen from the street or
 * from the hall, a six-panel door shows its six panels (the user, 2026-10-06, on :3102).
 */
function panelFaces(style: (typeof DOOR_STYLES)[number]) {
  const mesh = buildDoorPreviewMesh(DoorNode.parse(doorStyleLook(style)))
  mesh.updateMatrixWorld(true)
  let front = false
  let back = false
  mesh.traverse((part) => {
    if (!(part instanceof THREE.Mesh) || part.userData.slotId !== 'panel') return
    const leaf = part.parent!
    const positions = part.geometry.getAttribute('position')
    const normals = part.geometry.getAttribute('normal')
    for (let i = 0; i < positions.count; i++) {
      const point = leaf.worldToLocal(
        part.localToWorld(new THREE.Vector3().fromBufferAttribute(positions, i)),
      )
      point.z += leaf.position.z
      if (Math.abs(Math.abs(point.z) - 0.02) < 1e-5) continue
      if (normals.getZ(i) > 0.999) front = true
      if (normals.getZ(i) < -0.999) back = true
    }
  })
  return { front, back }
}

describe('panelled door styles', () => {
  for (const style of ['six-panel', 'shaker', 'half-louvered'] as const)
    test(`a ${style} door shows its panels on both faces`, () => {
      expect(panelFaces(style)).toEqual({ front: true, back: true })
    })
})

test('barn braces cross diagonally in the leaf plane', () => {
  const mesh = buildDoorPreviewMesh(DoorNode.parse({ doorType: 'barn' }))
  const leaf = mesh.getObjectByName('door-barn-leaf')!
  const braceMeshes = leaf.children.filter(
    (part): part is THREE.Mesh => part instanceof THREE.Mesh && !part.userData.slotId,
  )
  expect(braceMeshes).toHaveLength(1)
  const brace = braceMeshes[0]!
  const bounds = new THREE.Box3().setFromObject(brace)
  expect(bounds.getSize(new THREE.Vector3()).z).toBeCloseTo(0.012)
  // Two crossing diagonal boxes merged into one mesh (2 × 12 triangles = 24 triangles)
  const triCount =
    (brace.geometry.index?.count ?? brace.geometry.getAttribute('position').count) / 3
  expect(triCount).toBe(24)
  const normals = brace.geometry.getAttribute('normal')
  let hasPosDiag = false
  let hasNegDiag = false
  for (let i = 0; i < normals.count; i++) {
    const nx = normals.getX(i)
    const ny = normals.getY(i)
    if (Math.abs(nx) > 0.3 && Math.abs(ny) > 0.3) {
      if (nx * ny > 0) hasPosDiag = true
      if (nx * ny < 0) hasNegDiag = true
    }
  }
  expect(hasPosDiag).toBe(true)
  expect(hasNegDiag).toBe(true)
})

function panelBounds(node: DoorNode) {
  const mesh = buildDoorPreviewMesh(node)
  mesh.updateMatrixWorld(true)
  const bounds = new THREE.Box3()
  mesh.traverse((part) => {
    if (part instanceof THREE.Mesh && part.userData.slotId === 'panel')
      bounds.union(new THREE.Box3().setFromObject(part))
  })
  return bounds
}

test('the leaf has 3 mm clearance at every edge while the frame and cutout retain their size', () => {
  const node = DoorNode.parse({ ...doorStyleLook('modern'), threshold: false })
  const bounds = panelBounds(node)
  expect(bounds.min.x).toBeCloseTo(-node.width / 2 + node.frameThickness + 0.003)
  expect(bounds.max.x).toBeCloseTo(node.width / 2 - node.frameThickness - 0.003)
  expect(bounds.min.y).toBeCloseTo(-node.height / 2 + 0.003)
  expect(bounds.max.y).toBeCloseTo(node.height / 2 - node.frameThickness - 0.003)
  const mesh = buildDoorPreviewMesh(node)
  expect((mesh.geometry as THREE.BoxGeometry).parameters.width).toBe(node.width)
  expect((mesh.geometry as THREE.BoxGeometry).parameters.height).toBe(node.height)
})

test('the exact saved default Panel leaf heals without mutating the node; a custom margin stays stored', () => {
  const legacy = DoorNode.parse({ ...doorStyleLook('panel'), contentPadding: [0.04, 0.04] })
  const saved = structuredClone(legacy)
  const panels = (node: DoorNode) => {
    const positions: number[][] = []
    buildDoorPreviewMesh(node).traverse((part) => {
      if (part instanceof THREE.Mesh && part.userData.slotId === 'panel')
        positions.push([...part.geometry.getAttribute('position').array])
    })
    return positions
  }
  expect(panels(legacy)).toEqual(panels(DoorNode.parse(doorStyleLook('panel'))))
  expect(legacy).toEqual(saved)
  expect(panels({ ...legacy, contentPadding: [0.04000001, 0.04] })).not.toEqual(panels(legacy))
})

for (const [panelDepth, fieldDepth, centreDepth] of [
  [0.001, 0.006, 0.002],
  [0.01, 0.01, 0.002],
  [0.035, 0.012, 0.002],
  [-0.005, 0.005, 0.005],
  [-0.01, 0.01, 0.01],
  [-0.02, 0.012, 0.012],
] as const) {
  test(`${panelDepth}: sticking, field and centre are carved into both leaf faces`, () => {
    const node = DoorNode.parse({ segments: [{ type: 'panel', heightRatio: 1, panelDepth }] })
    const mesh = buildDoorPreviewMesh(node)
    mesh.updateMatrixWorld(true)
    const fields: THREE.Mesh[] = []
    const panels: THREE.Mesh[] = []
    mesh.traverse((part) => {
      if (part instanceof THREE.Mesh && part.userData.slotId === 'panel') panels.push(part)
      if (
        part instanceof THREE.Mesh &&
        part.userData.slotId === 'panel' &&
        part.geometry.type === 'BufferGeometry'
      )
        fields.push(part)
    })
    expect(panels).toHaveLength(1)
    const panel = panels[0]!
    const leaf = panel.parent!
    const geometry = panel.geometry
    const normals = geometry.getAttribute('normal')
    const position = geometry.getAttribute('position')
    const uv = geometry.getAttribute('uv')
    // Locate the carved panel field's outer left edge directly from the recessed vertices.
    // `panelProfile` starts its first recessed ring at `stickingWidth / 2 = 0.01` m inside the outer contour.
    let minFieldX = Number.POSITIVE_INFINITY
    for (let i = 0; i < position.count; i++) {
      const worldZ = position.getZ(i) + leaf.position.z
      if (Math.abs(worldZ) < 0.02 - 1e-5) {
        const worldX = position.getX(i) + leaf.position.x
        if (worldX < minFieldX) minFieldX = worldX
      }
    }
    const left = minFieldX - 0.01
    for (const face of [-1, 1]) {
      for (const [x, depth] of [
        [left + 0.005, fieldDepth * 0.175],
        [left + 0.015, fieldDepth * 0.675],
        [left + 0.02, fieldDepth],
        [0, centreDepth],
      ]) {
        const ray = new THREE.Raycaster(
          new THREE.Vector3(x, -0.025, face),
          new THREE.Vector3(0, 0, -face),
        )
        // Include the merged stile/rail + field mesh so a backing slab cannot hide a correctly shaped field.
        const hit = ray.intersectObjects(panels)[0]!
        expect(hit.point.z).toBeCloseTo(face * (0.02 - depth!), 6)
      }
    }
    const index = geometry.getIndex()
    const triCount = (index ? index.count : position.count) / 3
    for (let t = 0; t < triCount; t++) {
      const a = index ? index.getX(t * 3) : t * 3
      const b = index ? index.getX(t * 3 + 1) : t * 3 + 1
      const edge = new THREE.Vector3()
        .fromBufferAttribute(position, a)
        .distanceTo(new THREE.Vector3().fromBufferAttribute(position, b))
      const uvEdge = Math.hypot(uv.getX(a) - uv.getX(b), uv.getY(a) - uv.getY(b))
      expect(uvEdge).toBeCloseTo(edge, 6)
    }
    for (let i = 0; i < position.count; i++) {
      const worldZ = position.getZ(i) + leaf.position.z
      expect(Math.abs(worldZ)).toBeLessThanOrEqual(0.02 + 1e-6)
      if (Math.abs(normals.getZ(i)) > 0)
        expect(2 * Math.abs(worldZ)).toBeGreaterThanOrEqual(0.002 - 1e-6)
    }
    for (const attribute of Object.values(geometry.attributes))
      expect([...attribute.array].every(Number.isFinite)).toBe(true)
  })
}

for (const swingDirection of ['inward', 'outward'] as const) {
  test(`${swingDirection}: rectangular swing doors have only head and leg stops on the closing side`, () => {
    const node = DoorNode.parse({ swingDirection, swingAngle: 0.7 })
    const mesh = buildDoorPreviewMesh(node)
    mesh.updateMatrixWorld(true)
    const frameMeshes = mesh.children.filter(
      (part): part is THREE.Mesh => part instanceof THREE.Mesh && part.userData.slotId === 'frame',
    )
    expect(frameMeshes).toHaveLength(1)
    const stopSign = swingDirection === 'inward' ? -1 : 1
    const insideHalfW = node.width / 2 - node.frameThickness
    // Raycast on the closing side vs opening side at the left leg, right leg, and head stop positions
    for (const [x, y] of [
      [-insideHalfW + 0.006, 0],
      [insideHalfW - 0.006, 0],
      [0, node.height / 2 - node.frameThickness - 0.006],
    ] as const) {
      const closingHit = new THREE.Raycaster(
        new THREE.Vector3(x, y, stopSign * 0.5),
        new THREE.Vector3(0, 0, -stopSign),
      ).intersectObjects(frameMeshes)[0]
      expect(closingHit).toBeDefined()
      expect(closingHit!.point.z).toBeCloseTo(stopSign * 0.052, 5)
      // Opening side has no stop strip inside the rebate
      const openingHit = new THREE.Raycaster(
        new THREE.Vector3(x, y, -stopSign * 0.5),
        new THREE.Vector3(0, 0, stopSign),
      ).intersectObjects(frameMeshes)[0]
      expect(openingHit).toBeDefined()
      expect(openingHit!.point.z).toBeCloseTo(stopSign * 0.02, 5)
    }
    // Bottom sill (above threshold) has no stop strip
    const bottomHit = new THREE.Raycaster(
      new THREE.Vector3(0, -node.height / 2 + node.thresholdHeight + 0.006, stopSign * 0.5),
      new THREE.Vector3(0, 0, -stopSign),
    ).intersectObjects(frameMeshes)
    expect(bottomHit).toHaveLength(0)
  })
}
for (const patch of [
  { openingShape: 'arch' },
  { openingShape: 'rounded' },
  ...[
    'folding',
    'pocket',
    'sliding',
    'barn',
    'garage-sectional',
    'garage-tiltup',
    'garage-rollup',
  ].map((doorType) => ({ doorType })),
]) {
  test(`no jamb stop on ${JSON.stringify(patch)}`, () => {
    const node = DoorNode.parse(patch)
    const mesh = buildDoorPreviewMesh(node)
    mesh.updateMatrixWorld(true)
    const frameMeshes = mesh.children.filter(
      (part): part is THREE.Mesh => part instanceof THREE.Mesh && part.userData.slotId === 'frame',
    )
    const insideHalfW = node.width / 2 - node.frameThickness
    // No stop strip protruding inside the frame jambs at mid-height
    const leftStopHit = new THREE.Raycaster(
      new THREE.Vector3(-insideHalfW + 0.006, 0, -0.5),
      new THREE.Vector3(0, 0, 1),
    ).intersectObjects(frameMeshes)
    expect(leftStopHit).toHaveLength(0)
  })
}

test('glass keeps a 12 mm bead standing 6 mm proud on each face', () => {
  const node = DoorNode.parse(doorStyleLook('glass'))
  const bounds = panelBounds(node)
  expect(bounds.min.z).toBeCloseTo(-0.026)
  expect(bounds.max.z).toBeCloseTo(0.026)
  const mesh = buildDoorPreviewMesh(node)
  mesh.updateMatrixWorld(true)
  const ray = new THREE.Raycaster(
    new THREE.Vector3(-0.4 + 0.003 + 0.07 + 0.006, -0.025, 1),
    new THREE.Vector3(0, 0, -1),
  )
  const panels: THREE.Mesh[] = []
  mesh.traverse((part) => {
    if (part instanceof THREE.Mesh && part.userData.slotId === 'panel') panels.push(part)
  })
  expect(ray.intersectObjects(panels)[0]!.point.z).toBeCloseTo(0.026)
})

test('paneled-glass sidelight has a 0.3 m bottom panel and glass above its mid rail', () => {
  const node = DoorNode.parse({
    width: 1,
    height: 2.1,
    sidelightLeft: 0.4,
    ...doorStyleLook('paneled-glass'),
  })
  const mesh = buildDoorPreviewMesh(node)
  const fixed = mesh.getObjectByName('door-fixed-lights')!
  const panels: THREE.Box3[] = []
  let glassTriangles = 0
  fixed.traverse((part) => {
    if (!(part instanceof THREE.Mesh)) return
    if (part.userData.slotId === 'glass') {
      glassTriangles +=
        (part.geometry.index?.count ?? part.geometry.getAttribute('position').count) / 3
    }
    if (part.userData.slotId === 'panel') {
      part.geometry.computeBoundingBox()
      panels.push(part.geometry.boundingBox!.clone().translate(part.position))
    }
  })
  expect(panels).toHaveLength(1)
  expect(panels[0]!.max.y - panels[0]!.min.y).toBeCloseTo(0.3)
  expect(panels[0]!.min.y).toBeCloseTo(-1.05)
  // Two rectangular glass panes (above and below the mid rail) merged into 1 glass mesh
  expect(glassTriangles).toBe(24)
})
