import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  FenceGateNode,
  FenceNode,
  FenceOpeningNode,
  fenceFeatureData,
  fenceWithFeatures,
  type GeometryContext,
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  projectPointToFence,
} from '@pascal-app/core'
import { plainGeometryToObject3D } from '@pascal-app/viewer'
import { AnimationMixer, type Mesh, type Object3D, Vector3 } from 'three'
import { buildPlainFenceGeometry } from '../../fence/plain-geometry'
import { fenceGateRenderDefinition } from '../definition.render'
import {
  buildFenceFeatureFloorplan,
  buildFenceFeatureSymbol,
  fenceFeatureFloorplanDependencies,
} from '../floorplan'
import {
  buildPlainFenceFeatureGeometry,
  resolveFenceFeatureGeometryDependenciesForNodes,
} from '../plain-geometry'

// Each check builds the gate at 41 openings and plays its clip at 41 times.
setDefaultTimeout(60_000)

type Point = { x: number; y: number }

function scene(fence: FenceNode, features: (FenceGateNode | FenceOpeningNode)[]) {
  const host = { ...fence, children: features.map((feature) => feature.id) } as FenceNode
  const nodes: Record<string, AnyNode> = { [host.id]: host }
  for (const feature of features) nodes[feature.id] = { ...feature, parentId: host.id } as AnyNode
  return { host, nodes }
}

function gateNode(fence: FenceNode, patch: Partial<FenceGateNode>) {
  return FenceGateNode.parse({ parentId: fence.id, operation: 'slide', ...patch })
}

/** The gate as the viewer builds it: the production feature geometry, as an Object3D. */
function buildGate(gate: FenceGateNode, nodes: Record<string, AnyNode>) {
  const node = nodes[gate.id] as FenceGateNode
  const deps = resolveFenceFeatureGeometryDependenciesForNodes(node, nodes)
  const result = buildPlainFenceFeatureGeometry({ node, detail: 'high', deps, depsVersion: 't' })
  const object = plainGeometryToObject3D(result, node.id, { textures: false })
  object.updateMatrixWorld(true)
  return object
}

/** The fence body (its posts, rails, infill and base, cut at its openings) as built. */
function buildBody(host: FenceNode, nodes: Record<string, AnyNode>) {
  const children = (host.children ?? []).map((id) => nodes[id])
  const result = buildPlainFenceGeometry({
    node: fenceWithFeatures(host, children),
    detail: 'high',
    depsVersion: 't',
  })
  const object = plainGeometryToObject3D(result, host.id, { textures: false })
  object.updateMatrixWorld(true)
  return object
}

function isLeafPart(part: Object3D) {
  for (let parent = part.parent; parent; parent = parent.parent)
    if (parent.userData.pascalFenceGateLeaf) return true
  return false
}

/** World-space plan points (x, z) of every rendered mesh vertex `include` accepts. */
function planPoints(object: Object3D, include: (mesh: Mesh) => boolean): Point[] {
  object.updateMatrixWorld(true)
  const points: Point[] = []
  const vertex = new Vector3()
  object.traverse((part) => {
    const mesh = part as Mesh
    if (!mesh.isMesh || !mesh.visible || !include(mesh)) return
    if ((mesh.material as { visible?: boolean }).visible === false) return
    const positions = mesh.geometry.getAttribute('position')
    for (let index = 0; index < positions.count; index += 1) {
      vertex.fromBufferAttribute(positions, index).applyMatrix4(mesh.matrixWorld)
      points.push({ x: vertex.x, y: vertex.z })
    }
  })
  return points
}

/**
 * Checks that no leaf vertex is inside the fence: past the jamb posts' inner faces (over the
 * opening itself the fence is cut away) every leaf vertex must stand further off the fence's
 * centerline than any vertex of the fence body or the gate's own posts.
 */
function clearanceChecker(host: FenceNode, body: Object3D, gate: Object3D, center: number) {
  const fixed = [
    ...planPoints(body, () => true),
    ...planPoints(gate, (mesh) => !isLeafPart(mesh)),
  ].map((point) => projectPointToFence(host, [point.x, point.y]))
  const reach = Math.max(...fixed.map((point) => point.distance))
  const jambs = planPoints(gate, (mesh) => !isLeafPart(mesh)).map(
    (point) => projectPointToFence(host, [point.x, point.y]).center,
  )
  const inner = {
    from: Math.max(...jambs.filter((at) => at < center)),
    to: Math.min(...jambs.filter((at) => at > center)),
  }
  return (leafPoints: Point[]) => {
    let nearest = Infinity
    for (const point of leafPoints) {
      const projected = projectPointToFence(host, [point.x, point.y])
      if (projected.center > inner.from && projected.center < inner.to) continue
      nearest = Math.min(nearest, projected.distance)
    }
    return { reach, nearest }
  }
}

/** The exported clip, played on the built gate at `time`, as plan points of its leaves. */
function clipPoses(gate: FenceGateNode, object: Object3D, times: number[]) {
  const clip = fenceGateRenderDefinition.exportAnimation!({ node: gate, object } as never)
  expect(clip).not.toBeNull()
  const mixer = new AnimationMixer(object)
  const action = mixer.clipAction(clip!)
  action.play()
  return times.map((time) => {
    action.time = time
    mixer.update(0)
    return planPoints(object, isLeafPart)
  })
}

const TIMES = Array.from({ length: 41 }, (_, index) => index / 40)

/**
 * Whether `posed` is `closed` moved straight off the fence and nowhere along it: one translation
 * for every vertex, square to the opening's chord. A closed leaf may touch its jamb posts (its
 * latch reaches them); stepping straight off cannot drag it through them.
 */
function steppedStraightOff(closed: Point[], posed: Point[], chord: Point) {
  const dx = posed[0]!.x - closed[0]!.x
  const dy = posed[0]!.y - closed[0]!.y
  if (Math.abs(dx * chord.x + dy * chord.y) > 1e-4) return false
  return posed.every(
    (point, index) =>
      Math.abs(point.x - closed[index]!.x - dx) < 1e-4 &&
      Math.abs(point.y - closed[index]!.y - dy) < 1e-4,
  )
}

/**
 * At every in-between opening, as built for the editor and as the exported clip plays, the leaf
 * is either still stepping straight off the fence, or stands clear of every fence and jamb post
 * vertex: it never runs along the fence while overlapping it.
 */
function expectClearThroughout(
  host: FenceNode,
  nodes: Record<string, AnyNode>,
  gate: FenceGateNode,
) {
  const posedNodes = (openAngle: number) => {
    const posed = { ...gate, openAngle }
    return { posed, nodes: { ...nodes, [gate.id]: posed as AnyNode } }
  }
  const body = buildBody(host, nodes)
  const closedGate = posedNodes(0)
  const closedObject = buildGate(closedGate.posed, closedGate.nodes)
  const closed = planPoints(closedObject, isLeafPart)
  const check = clearanceChecker(host, body, closedObject, gate.center)
  const length = getFenceCenterlineLength(host)
  const a = getFenceCenterlineFrameAt(host, (gate.center - gate.width / 2) / length).point
  const b = getFenceCenterlineFrameAt(host, (gate.center + gate.width / 2) / length).point
  const chordLength = Math.hypot(b.x - a.x, b.y - a.y)
  const chord = { x: (b.x - a.x) / chordLength, y: (b.y - a.y) / chordLength }
  let stepped = 0
  let ran = 0
  const expectPose = (points: Point[]) => {
    expect(points).toHaveLength(closed.length)
    if (steppedStraightOff(closed, points, chord)) {
      stepped += 1
      return
    }
    ran += 1
    const { reach, nearest } = check(points)
    expect(nearest).toBeGreaterThan(reach)
  }
  for (const time of TIMES) {
    const { posed, nodes: next } = posedNodes(time * 90)
    expectPose(planPoints(buildGate(posed, next), isLeafPart))
  }
  for (const points of clipPoses(gate, closedObject, TIMES)) expectPose(points)
  // Both phases were exercised, in the build and in the clip (closed counts as a zero step).
  expect(stepped).toBeGreaterThanOrEqual(4)
  expect(ran).toBeGreaterThan(40)
}

describe('sliding fence gates', () => {
  test('a leaf clears jamb posts deeper than the fence, using its own style', () => {
    // A gate that does not match a rail fence stands on square posts as deep as the fence's post
    // size, deeper than the fence's own rails and posts.
    const fence = FenceNode.parse({ start: [0, 0], end: [10, 0], style: 'rail', postSize: 0.25 })
    const gate = gateNode(fence, { center: 5, width: 2, matchFenceStyle: false, thickness: 0.06 })
    const { host, nodes } = scene(fence, [gate])
    expectClearThroughout(host, nodes, nodes[gate.id] as FenceGateNode)
  })

  test('a thick braced leaf clears thick posts while it steps off and runs, live and exported', () => {
    for (const swing of ['inward', 'outward'] as const) {
      const fence = FenceNode.parse({
        start: [0, 0],
        end: [10, 0],
        style: 'privacy',
        postSize: 0.2,
        thickness: 0.12,
      })
      const gate = gateNode(fence, {
        center: 5,
        width: 2,
        swing,
        hinge: 'right',
        style: 'privacy',
        thickness: 0.3,
        brace: 'cross',
        showHardware: true,
      })
      const { host, nodes } = scene(fence, [gate])
      expectClearThroughout(host, nodes, nodes[gate.id] as FenceGateNode)
    }
  })

  test('on a path that turns, the leaf follows the fence and stays clear of it', () => {
    for (const spanModes of [undefined, ['straight', 'straight'] as const]) {
      const fence = FenceNode.parse({
        start: [0, 0],
        end: [5, 5],
        path: [
          [0, 0],
          [5, 0],
          [5, 5],
        ],
        ...(spanModes && { spanModes: [...spanModes] }),
      })
      const gate = gateNode(fence, { center: 3.5, width: 2, hinge: 'left' })
      const { host, nodes } = scene(fence, [gate])
      expectClearThroughout(host, nodes, nodes[gate.id] as FenceGateNode)
    }
  })

  test('on an arc the leaf, and the exported clip, follow the curve on either side', () => {
    // Outside the curve, a clip that ran straight from the step-off to the parked pose would cut
    // across the arc into the fence; it is keyed along the run instead.
    for (const swing of ['inward', 'outward'] as const) {
      const fence = FenceNode.parse({ start: [0, 0], end: [10, 0], curveOffset: 3 })
      const gate = gateNode(fence, { center: 6, width: 2, swing, hinge: 'left' })
      const { host, nodes } = scene(fence, [gate])
      expectClearThroughout(host, nodes, nodes[gate.id] as FenceGateNode)
    }
  })

  test('on a straight run of a turning path the leaf stays parallel to the fence', () => {
    const fence = FenceNode.parse({
      start: [0, 0],
      end: [5, 5],
      path: [
        [0, 0],
        [5, 0],
        [5, 5],
      ],
      spanModes: ['straight', 'straight'],
    })
    const gate = gateNode(fence, { center: 3.5, width: 2, hinge: 'left' })
    const { nodes } = scene(fence, [gate])
    for (const time of TIMES) {
      const posed = { ...gate, openAngle: time * 90 }
      const object = buildGate(posed, { ...nodes, [gate.id]: posed as AnyNode })
      const points = planPoints(object, isLeafPart)
      // Every leaf vertex is off the first span by one of a few fixed depths: it has not turned.
      const ys = points.map((point) => point.y)
      expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(0.3 + 1e-6)
      const xs = points.map((point) => point.x)
      expect(Math.max(...xs)).toBeLessThan(5)
    }
  })

  test('two gates facing one free run do not park their leaves in the same place', () => {
    const fence = FenceNode.parse({ start: [0, 0], end: [10.5, 0] })
    // Gates at 2–4 and 6–8: each hinged toward the 2 m run between them.
    const first = gateNode(fence, { center: 3, width: 2, hinge: 'right', openAngle: 90 })
    const second = gateNode(fence, { center: 7, width: 2, hinge: 'left', openAngle: 90 })
    const { nodes } = scene(fence, [first, second])
    const spans = [first, second].map((gate) => {
      const xs = planPoints(buildGate(gate, nodes), isLeafPart).map((point) => point.x)
      return { from: Math.min(...xs), to: Math.max(...xs) }
    })
    // The first claims the run between them; the second runs across its own opening instead.
    expect(spans[0]!.from).toBeGreaterThan(3.9)
    expect(spans[0]!.to).toBeLessThan(6.1)
    expect(spans[1]!.from).toBeGreaterThan(spans[0]!.to)
    expect(spans[1]!.from).toBeGreaterThan(7.9)

    // Alone, the second gate would have parked in that run.
    const alone = scene(fence, [second])
    const xs = planPoints(buildGate(second, alone.nodes), isLeafPart).map((point) => point.x)
    expect(Math.max(...xs)).toBeLessThan(6.1)
  })

  test('a gate does not park its leaf across a neighbouring opening', () => {
    const fence = FenceNode.parse({ start: [0, 0], end: [10, 0] })
    const gate = gateNode(fence, { center: 5, width: 2, hinge: 'left', openAngle: 90 })
    // An opening just past the hinge jamb leaves too little fence on that side.
    const opening = FenceOpeningNode.parse({ parentId: fence.id, center: 3, width: 1.6 })
    const { nodes } = scene(fence, [gate, opening])
    const xs = planPoints(buildGate(gate, nodes), isLeafPart).map((point) => point.x)
    expect(Math.min(...xs)).toBeGreaterThan(3.8)
  })

  test('the plan draws a sliding leaf’s run, not a swing arc', () => {
    const fence = FenceNode.parse({ start: [0, 0], end: [10, 0], curveOffset: 2 })
    const gate = gateNode(fence, { center: 5, width: 2, openAngle: 60 })
    const { host, nodes } = scene(fence, [gate])
    const ctx = {
      resolve: (id: AnyNodeId) => nodes[id],
      children: [],
      siblings: [],
      parent: host,
    } as unknown as GeometryContext
    const symbol = buildFenceFeatureSymbol(
      fenceFeatureData(gate),
      fenceWithFeatures(host, [gate]),
      ctx,
    )
    const paths =
      symbol.kind === 'group'
        ? symbol.children
            .filter((child) => child.kind === 'path')
            .map((child) => (child as { d: string }).d)
        : []
    expect(paths.some((d) => d.includes(' A '))).toBe(false)
    expect(paths.some((d) => (d.match(/L /g) ?? []).length > 8)).toBe(true)

    const swinging = buildFenceFeatureSymbol(
      fenceFeatureData({ ...gate, operation: 'swing' }),
      fenceWithFeatures(host, [{ ...gate, operation: 'swing' }]),
      ctx,
    )
    const arcs =
      swinging.kind === 'group'
        ? swinging.children.filter(
            (child) => child.kind === 'path' && (child as { d: string }).d.includes(' A '),
          )
        : []
    expect(arcs).toHaveLength(1)
  })
  test('a sliding leaf’s recorded path is part of the gate’s geometry hash', () => {
    // Closed, the leaf is drawn in the same place either way; only its path past the far jamb
    // (forced by a neighbour taking the run beside its hinge) differs.
    const fence = FenceNode.parse({ start: [0, 0], end: [10, 0] })
    const gate = gateNode(fence, { center: 7, width: 2, hinge: 'left', openAngle: 0 })
    const neighbour = gateNode(fence, { center: 3, width: 2, hinge: 'right' })
    const hash = (features: FenceGateNode[]) => {
      const { nodes } = scene(fence, features)
      const node = nodes[gate.id] as FenceGateNode
      const deps = resolveFenceFeatureGeometryDependenciesForNodes(node, nodes)
      return buildPlainFenceFeatureGeometry({ node, detail: 'high', deps, depsVersion: 't' })
        .geometryHash
    }
    expect(hash([gate])).not.toBe(hash([gate, neighbour]))
  })

  test('the plan parks a sliding leaf clear of the fence’s other gates', () => {
    const fence = FenceNode.parse({ start: [0, 0], end: [10.5, 0] })
    const first = gateNode(fence, { center: 3, width: 2, hinge: 'right', openAngle: 90 })
    const second = gateNode(fence, { center: 7, width: 2, hinge: 'left', openAngle: 90 })
    const { host, nodes } = scene(fence, [first, second])
    const ctx = {
      resolve: (id: AnyNodeId) => nodes[id],
      children: [],
      siblings: [],
      parent: host,
    } as unknown as GeometryContext
    const symbol = buildFenceFeatureFloorplan(nodes[second.id] as FenceGateNode, ctx)
    const leaf =
      symbol?.kind === 'group'
        ? (symbol.children.find(
            (child) =>
              child.kind === 'line' && (child as { strokeWidth?: number }).strokeWidth === 3,
          ) as { x1: number; x2: number } | undefined)
        : undefined
    expect(Math.min(leaf!.x1, leaf!.x2)).toBeGreaterThanOrEqual(8)
  })
})

test("a gate's floor plan is rebuilt when a gate or opening beside it changes", () => {
  const fence = FenceNode.parse({
    id: 'fence_deps',
    start: [0, 0],
    end: [8, 0],
    children: ['fence-gate_a', 'fence-opening_b'],
  })
  const gate = FenceGateNode.parse({ id: 'fence-gate_a', parentId: fence.id, center: 2 })
  const nodes = { [fence.id]: fence, [gate.id]: gate } as Record<AnyNodeId, AnyNode>
  // Its fence, and its neighbours (they bound where its leaf parks), never itself.
  expect(fenceFeatureFloorplanDependencies(gate, nodes)).toEqual([
    fence.id as AnyNodeId,
    'fence-opening_b' as AnyNodeId,
  ])
  expect(fenceFeatureFloorplanDependencies({ ...gate, parentId: null }, nodes)).toEqual([])
})
