import { describe, expect, test } from 'bun:test'
import {
  LeanToExtensionNode,
  LevelNode,
  type RoofNode,
  type RoofSegmentNode,
  SlabNode,
  spatialGridManager,
  WallNode,
} from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import {
  createLeanToAssembly,
  managedLeanToPostIndex,
  managedLeanToPostSide,
  managedLeanToRoofPlane,
  resolveLeanToPostBaseYAtLocalPosition,
} from './assembly'
import {
  buildPlainLeanToExtensionGeometry,
  resolveLeanToGeometryDependenciesForNodes,
} from './plain-geometry'
import { synthesizeMissingLeanToChildren } from './reconcile'

describe('buildPlainLeanToExtensionGeometry', () => {
  test('synthesizes framing, roof, columns, gutter, and downspout from a bare canopy node alone', () => {
    const canopy = LeanToExtensionNode.parse({
      span: 4,
      projection: 2.5,
      highEdgeHeight: 2.8,
      pitch: 10,
      gutterEnabled: true,
      downspoutEnabled: true,
    })

    const result = buildPlainLeanToExtensionGeometry({
      node: canopy,
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })

    validateGeometryResult(result)
    expect(result.parts.some((p) => p.partId.startsWith('frame:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('roof:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('post-'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('gutter-'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('downspout-'))).toBe(true)
    expect(result.bounds[3] - result.bounds[0]).toBeGreaterThan(3.8)
    expect(result.bounds[4]).toBeGreaterThan(2.6)

    const clone = cloneGeometryResult(result)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(
      result,
    )
  })

  test('supports freestanding gable and butterfly canopies and respects disabled drainage', () => {
    const gable = LeanToExtensionNode.parse({
      hostKind: 'freestanding',
      canopyForm: 'gable',
      span: 5,
      projection: 2.2,
      gutterEnabled: true,
      downspoutEnabled: true,
    })
    const gableResult = buildPlainLeanToExtensionGeometry({
      node: gable,
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(gableResult)
    expect(gableResult.parts.some((p) => p.partId.startsWith('gutter-0:'))).toBe(true)
    expect(gableResult.parts.some((p) => p.partId.startsWith('gutter-1:'))).toBe(true)
    expect(gableResult.parts.some((p) => p.partId.startsWith('downspout-1:'))).toBe(true)

    const butterflyNoDrainage = LeanToExtensionNode.parse({
      hostKind: 'freestanding',
      canopyForm: 'butterfly',
      span: 4,
      projection: 2.0,
      gutterEnabled: false,
      downspoutEnabled: false,
    })
    const butterflyResult = buildPlainLeanToExtensionGeometry({
      node: butterflyNoDrainage,
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(butterflyResult)
    expect(butterflyResult.parts.some((p) => p.partId.startsWith('roof:'))).toBe(true)
    expect(butterflyResult.parts.some((p) => p.partId.startsWith('gutter-'))).toBe(false)
    expect(butterflyResult.parts.some((p) => p.partId.startsWith('downspout-'))).toBe(false)
  })

  test('avoids duplicating persisted managed roof and columns while still emitting canopy framing', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [6, 0], height: 3.0 })
    const bare = LeanToExtensionNode.parse({
      parentId: wall.id,
      span: 4,
      projection: 2.5,
      highEdgeHeight: 2.7,
    })
    const assembled = createLeanToAssembly(bare)
    const nodes = Object.fromEntries(
      [level, wall, assembled.extension, ...assembled.children].map((n) => [n.id, n]),
    )
    const deps = resolveLeanToGeometryDependenciesForNodes(assembled.extension, nodes)
    const result = buildPlainLeanToExtensionGeometry({
      node: assembled.extension,
      deps,
      detail: 'high',
      depsVersion: 'test',
    })

    validateGeometryResult(result)
    expect(result.parts.some((p) => p.partId.startsWith('frame:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('roof:'))).toBe(false)
    expect(result.parts.some((p) => p.partId.startsWith('post-'))).toBe(false)
    expect(result.parts.some((p) => p.partId.startsWith('gutter-'))).toBe(false)
  })

  test('synthesizes only missing managed children on a partially persisted gable canopy', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const canopy = LeanToExtensionNode.parse({
      parentId: level.id,
      hostKind: 'freestanding',
      canopyForm: 'gable',
      highSideMode: 'independent-high-beam',
      span: 5,
      projection: 2.2,
      highEdgeHeight: 2.9,
      pitch: 15,
      gutterEnabled: true,
      downspoutEnabled: true,
    })
    const assembled = createLeanToAssembly(canopy, undefined, {
      [level.id]: level,
      [canopy.id]: canopy,
    })
    const persistedPost = assembled.posts.find(
      (post) => managedLeanToPostSide(post) === 'low' && managedLeanToPostIndex(post) === 0,
    )!
    expect(assembled.posts).toHaveLength(6)

    // Keep only the roof shell, primary segment (with its drainage), and 1 of 6 posts.
    // Missing: opposite segment, opposite gutter & downspout, and the other 5 posts.
    const partialRoof: RoofNode = {
      ...assembled.roof,
      children: [assembled.segment.id],
    }
    const partialCanopy: LeanToExtensionNode = {
      ...assembled.extension,
      children: [partialRoof.id, persistedPost.id],
    }
    const nodes = Object.fromEntries(
      [
        { ...level, children: [partialCanopy.id] },
        partialCanopy,
        partialRoof,
        assembled.segment,
        assembled.gutter,
        assembled.downspout,
        persistedPost,
      ].map((n) => [n.id, n]),
    )

    const synth = synthesizeMissingLeanToChildren(partialCanopy, nodes)
    expect(synth.roof).toBeUndefined()
    expect(synth.segments).toHaveLength(1)
    expect(managedLeanToRoofPlane(synth.segments[0]!)).toBe('opposite')
    expect(synth.gutters).toHaveLength(1)
    expect(synth.downspouts).toHaveLength(1)
    expect(synth.posts).toHaveLength(5)
    expect(
      synth.posts.some(
        (post) => managedLeanToPostSide(post) === 'low' && managedLeanToPostIndex(post) === 0,
      ),
    ).toBe(false)

    const deps = resolveLeanToGeometryDependenciesForNodes(partialCanopy, nodes)
    const result = buildPlainLeanToExtensionGeometry({
      node: partialCanopy,
      deps,
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(result)
    expect(result.parts.some((p) => p.partId.startsWith('frame:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('roof:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('gutter-0:'))).toBe(true)
    expect(result.parts.some((p) => p.partId.startsWith('downspout-0:'))).toBe(true)
    const synthesizedPostIndices = new Set(
      result.parts
        .map((p) => p.partId.match(/^post-(\d+):/)?.[1])
        .filter((index): index is string => index !== undefined),
    )
    expect(synthesizedPostIndices.size).toBe(5)

    // Also verify missing drainage alone when both roof segments are already persisted
    const oppositeWithoutDrainage: RoofSegmentNode = {
      ...assembled.oppositeSegment!,
      children: [],
    }
    const bothSegmentsRoof: RoofNode = {
      ...assembled.roof,
      children: [assembled.segment.id, oppositeWithoutDrainage.id],
    }
    const drainageOnlyMissingNodes = Object.fromEntries(
      [
        { ...level, children: [partialCanopy.id] },
        { ...partialCanopy, children: [bothSegmentsRoof.id, ...assembled.posts.map((p) => p.id)] },
        bothSegmentsRoof,
        assembled.segment,
        assembled.gutter,
        assembled.downspout,
        oppositeWithoutDrainage,
        ...assembled.posts,
      ].map((n) => [n.id, n]),
    )
    const drainageOnlyCanopy = drainageOnlyMissingNodes[partialCanopy.id] as LeanToExtensionNode
    const drainageDeps = resolveLeanToGeometryDependenciesForNodes(
      drainageOnlyCanopy,
      drainageOnlyMissingNodes,
    )
    const drainageResult = buildPlainLeanToExtensionGeometry({
      node: drainageOnlyCanopy,
      deps: drainageDeps,
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(drainageResult)
    expect(drainageResult.parts.some((p) => p.partId.startsWith('roof:'))).toBe(false)
    expect(drainageResult.parts.some((p) => p.partId.startsWith('post-'))).toBe(false)
    expect(drainageResult.parts.some((p) => p.partId.startsWith('gutter-0:'))).toBe(true)
    expect(drainageResult.parts.some((p) => p.partId.startsWith('downspout-0:'))).toBe(true)
  })

  test('headless post support matches live footprint-based slab support when post overhangs slab edge', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const slab = SlabNode.parse({
      parentId: level.id,
      elevation: 1.0,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    // Position a 20 cm × 20 cm post centered 4 cm outside the x=0 slab edge (footprint overlaps 6 cm)
    const canopy = LeanToExtensionNode.parse({
      parentId: level.id,
      hostKind: 'freestanding',
      canopyForm: 'mono',
      position: [1.96, 0, 1.0],
      span: 4.0,
      projection: 2.0,
      postWidth: 0.2,
      postDepth: 0.2,
      postInset: 0,
      postCount: 2,
      postLayoutMode: 'count',
    })
    const nodes = Object.fromEntries(
      [{ ...level, children: [slab.id, canopy.id] }, slab, canopy].map((n) => [n.id, n]),
    )

    spatialGridManager.handleNodeCreated(slab, level.id)
    let liveBaseY: number
    try {
      // Local post at x = -2.0 -> world x = 1.96 - 2.0 = -0.04 (4 cm outside x=0 slab edge)
      liveBaseY = resolveLeanToPostBaseYAtLocalPosition(
        canopy,
        undefined,
        nodes,
        [-2.0, 0, 1.0],
        false,
      )
    } finally {
      spatialGridManager.handleNodeDeleted(slab.id, 'slab', level.id)
    }

    const headlessBaseY = resolveLeanToPostBaseYAtLocalPosition(
      canopy,
      undefined,
      nodes,
      [-2.0, 0, 1.0],
      true,
    )
    expect(liveBaseY).toBeCloseTo(0.98, 4)
    expect(headlessBaseY).toBeCloseTo(liveBaseY, 4)

    // Synthesized posts in headless reconciliation must also land on the elevated slab
    const synth = synthesizeMissingLeanToChildren(canopy, nodes)
    expect(synth.posts.length).toBeGreaterThan(0)
    for (const post of synth.posts) {
      expect(post.position[1]).toBeCloseTo(0.98, 4)
    }
  })

  test('geometryHash is deterministic across repeated calls and excludes id, placement, and depsVersion', () => {
    const aNode = LeanToExtensionNode.parse({
      span: 4,
      projection: 2.4,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
    })
    const bNode = LeanToExtensionNode.parse({
      span: 4,
      projection: 2.4,
      position: [3, 0, -2],
      rotation: [0, 1.2, 0],
    })
    const a = buildPlainLeanToExtensionGeometry({
      node: aNode,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const b = buildPlainLeanToExtensionGeometry({
      node: bNode,
      deps: {},
      detail: 'high',
      depsVersion: 'v2',
    })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
