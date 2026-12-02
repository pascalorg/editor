import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  BoxVentNode,
  ChimneyNode,
  CupolaNode,
  DormerNode,
  DownspoutNode,
  EyebrowVentNode,
  FenceGateNode,
  FenceNode,
  FenceOpeningNode,
  fenceFeatureData,
  type GeometryContext,
  GutterNode,
  LevelNode,
  nodeRegistry,
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SlabNode,
  SolarPanelNode,
  TurbineVentNode,
  WindowNode,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  createSceneSupportHeightSampler,
  disposeObject3DResources,
  getRoofSegmentBrushes,
  materialForGeometrySlot,
  plainGeometryToObject3D,
  SOLAR_PANEL_DEFAULT_REF,
} from '@pascal-app/viewer'
import {
  Box3,
  BoxGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  type MeshStandardMaterial,
} from 'three'
import { buildPlainBeamGeometry } from '../../beam/plain-geometry'
import { buildBoxVentGeometry } from '../../box-vent/geometry'
import { buildPlainBoxVentGeometry } from '../../box-vent/plain-geometry'
import { buildChimneyGeometry } from '../../chimney/geometry'
import { carveChimneyHoles } from '../../chimney/holes'
import { buildPlainChimneyGeometry } from '../../chimney/plain-geometry'
import { trimChimneyBodyAgainstRoof } from '../../chimney/roof-trim'
import { buildCupolaGeometry } from '../../cupola/geometry'
import { buildPlainCupolaGeometry } from '../../cupola/plain-geometry'
import { buildDormerFallbackGeometry, generateDormerGeometry } from '../../dormer/csg-geometry'
import { buildPlainDormerGeometry } from '../../dormer/plain-geometry'
import { buildDownspoutGeometry } from '../../downspout/geometry'
import {
  buildPlainDownspoutGeometry,
  resolveDownspoutDependencies,
} from '../../downspout/plain-geometry'
import { computeDownspoutRouting } from '../../downspout/routing'
import { buildEyebrowVentGeometry } from '../../eyebrow-vent/geometry'
import { buildPlainEyebrowVentGeometry } from '../../eyebrow-vent/plain-geometry'
import { buildFenceGeometry } from '../../fence/geometry'
import { generateFenceSlotGeometries, getFenceFeatureDimensions } from '../../fence/geometry-parts'
import {
  buildPlainFenceGeometry,
  resolveFenceGeometryDependencies,
  resolveFenceGeometryDependenciesForNodes,
} from '../../fence/plain-geometry'
import {
  buildPlainFenceFeatureGeometry,
  resolveFenceFeatureGeometryDependencies,
} from '../../fence-feature/plain-geometry'
import { createBuiltinGeometryBuilder } from '../../geometry'
import { buildGutterGeometry } from '../../gutter/geometry'
import { buildPlainGutterGeometry, resolveGutterDependencies } from '../../gutter/plain-geometry'
import { buildRidgeVentGeometry } from '../../ridge-vent/geometry'
import {
  buildPlainRidgeVentGeometry,
  ridgeVentMaterialSlots,
} from '../../ridge-vent/plain-geometry'
import { slabRenderDefinition } from '../../slab/definition.render'
import { buildSolarPanelGeometry } from '../../solar-panel/geometry'
import { buildPlainSolarPanelGeometry } from '../../solar-panel/plain-geometry'
import { buildTurbineVentGeometry } from '../../turbine-vent/geometry'
import { buildPlainTurbineVentGeometry } from '../../turbine-vent/plain-geometry'
import { expectPlainParity } from './plain-geometry'

function makeRoofSegment(overrides: Partial<RoofSegmentNode> = {}) {
  return RoofSegmentNode.parse({
    parentId: 'roof_w3',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
    ...overrides,
  })
}

function legacyMeshGroup(geometry: import('three').BufferGeometry | null): Group {
  const group = new Group()
  if (geometry) group.add(new Mesh(geometry))
  return group
}

describe('wave 3 plain-geometry parity and hash invariance', () => {
  test('solar-panel matches legacy, shares shape across placement/appearance, and declares viewer cell default', () => {
    const flush = SolarPanelNode.parse({
      roofSegmentId: 'rseg_w3',
      position: [1, 0.5, 1.2],
      rotation: 0.4,
      mountingType: 'flush',
    })
    const tilted = SolarPanelNode.parse({
      ...flush,
      id: undefined as never,
      position: [-2, 0.8, -1],
      rotation: 1.2,
      mountingType: 'tilted',
      tiltAngle: 25,
      materialPreset: '#222222',
    })
    const plainFlush = buildPlainSolarPanelGeometry({
      node: flush,
      detail: 'high',
      depsVersion: 'test',
    })
    expect(plainFlush.materialSlots[1]?.defaultRef).toBe(SOLAR_PANEL_DEFAULT_REF)
    expectPlainParity(plainFlush, legacyMeshGroup(buildSolarPanelGeometry(flush)))

    const plainTilted = buildPlainSolarPanelGeometry({
      node: tilted,
      detail: 'high',
      depsVersion: 'test',
    })
    expectPlainParity(plainTilted, legacyMeshGroup(buildSolarPanelGeometry(tilted)))

    // Placement + rotation + appearance reuse geometryHash when shape is unchanged.
    const movedAndPainted = buildPlainSolarPanelGeometry({
      node: SolarPanelNode.parse({
        ...flush,
        id: undefined as never,
        position: [3, 1.1, -2],
        rotation: 2.1,
        materialPreset: '#444444',
        panelMaterialPreset: '#111122',
      }),
      detail: 'high',
      depsVersion: 'test-2',
    })
    expect(movedAndPainted.geometryHash).toBe(plainFlush.geometryHash)

    // Shape edit invalidates geometryHash.
    const wider = buildPlainSolarPanelGeometry({
      node: SolarPanelNode.parse({ ...flush, panelWidth: flush.panelWidth + 0.5 }),
      detail: 'high',
      depsVersion: 'test',
    })
    expect(wider.geometryHash).not.toBe(plainFlush.geometryHash)
  })

  test('roof vents and cupola match legacy builders and exclude placement/appearance from geometryHash', () => {
    const cases = [
      {
        name: 'box-vent',
        make: (over: Record<string, unknown> = {}) =>
          BoxVentNode.parse({ roofSegmentId: 'rseg_w3', ...over }),
        plain: (node: BoxVentNode) =>
          buildPlainBoxVentGeometry({ node, detail: 'high', depsVersion: 't' }),
        legacy: (node: BoxVentNode) => legacyMeshGroup(buildBoxVentGeometry(node)),
        shapePatch: { width: 0.65 },
        paintPatch: { slots: { body: '#224466' }, position: [2, 1, 1], rotation: 0.8 },
      },
      {
        name: 'eyebrow-vent',
        make: (over: Record<string, unknown> = {}) =>
          EyebrowVentNode.parse({ roofSegmentId: 'rseg_w3', ...over }),
        plain: (node: EyebrowVentNode) =>
          buildPlainEyebrowVentGeometry({ node, detail: 'high', depsVersion: 't' }),
        legacy: (node: EyebrowVentNode) => legacyMeshGroup(buildEyebrowVentGeometry(node)),
        shapePatch: { width: 0.8 },
        paintPatch: { slots: { hood: '#335577' }, position: [-1, 0.5, 2], rotation: 1.1 },
      },
      {
        name: 'ridge-vent',
        make: (over: Record<string, unknown> = {}) =>
          RidgeVentNode.parse({ roofSegmentId: 'rseg_w3', ...over }),
        plain: (node: RidgeVentNode) =>
          buildPlainRidgeVentGeometry({ node, detail: 'high', depsVersion: 't' }),
        legacy: (node: RidgeVentNode) => legacyMeshGroup(buildRidgeVentGeometry(node)),
        shapePatch: { length: 4.5 },
        paintPatch: { slots: { surface: '#444444' }, position: [1.5, 2, 0], rotation: Math.PI / 2 },
      },
      {
        name: 'turbine-vent',
        make: (over: Record<string, unknown> = {}) =>
          TurbineVentNode.parse({ roofSegmentId: 'rseg_w3', ...over }),
        plain: (node: TurbineVentNode) =>
          buildPlainTurbineVentGeometry({ node, detail: 'high', depsVersion: 't' }),
        legacy: (node: TurbineVentNode) => legacyMeshGroup(buildTurbineVentGeometry(node)),
        shapePatch: { diameter: 0.5 },
        paintPatch: { slots: { base: '#555555' }, position: [1, 1, 1], rotation: 0.5 },
      },
      {
        name: 'cupola',
        make: (over: Record<string, unknown> = {}) =>
          CupolaNode.parse({ roofSegmentId: 'rseg_w3', ...over }),
        plain: (node: CupolaNode) =>
          buildPlainCupolaGeometry({ node, detail: 'high', depsVersion: 't' }),
        legacy: (node: CupolaNode) => legacyMeshGroup(buildCupolaGeometry(node)),
        shapePatch: { roofStyle: 'pyramid', finial: false },
        paintPatch: { slots: { roof: '#884422' }, position: [2, 1, -1], rotation: 0.7 },
      },
    ] as const

    for (const entry of cases) {
      const base = entry.make()
      const plain = entry.plain(base as never)
      expectPlainParity(plain, entry.legacy(base as never))

      const painted = entry.plain(entry.make(entry.paintPatch) as never)
      expect(painted.geometryHash).toBe(plain.geometryHash)

      const reshaped = entry.plain(entry.make(entry.shapePatch) as never)
      expect(reshaped.geometryHash).not.toBe(plain.geometryHash)
    }
  })

  test('chimney matches legacy carved + roof-trimmed geometry and ignores paint changes in hash', () => {
    const segment = makeRoofSegment()
    const chimney = ChimneyNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [1, 0, 1],
      flueCount: 2,
      cricket: true,
    })

    const plain = buildPlainChimneyGeometry({
      node: chimney,
      deps: { segment: segment as unknown as JsonValue },
      detail: 'high',
      depsVersion: 't',
    })

    const raw = buildChimneyGeometry(chimney, segment)
    const carved = carveChimneyHoles(raw.body, raw.cap, raw.flues, chimney, segment)
    const brushes = getRoofSegmentBrushes(segment)
    const trimmedBody = trimChimneyBodyAgainstRoof(carved.body, segment, chimney, brushes)
    brushes.deckSlab.geometry.dispose()
    brushes.shinSlab.geometry.dispose()
    brushes.wallBrush.geometry.dispose()
    brushes.innerBrush.geometry.dispose()

    const legacy = new Group()
    legacy.add(new Mesh(trimmedBody))
    if (carved.cap) legacy.add(new Mesh(carved.cap))
    if (carved.flues) legacy.add(new Mesh(carved.flues))
    if (raw.cricket) legacy.add(new Mesh(raw.cricket))
    if (raw.bands) legacy.add(new Mesh(raw.bands))

    expectPlainParity(plain, legacy)

    const repainted = buildPlainChimneyGeometry({
      node: ChimneyNode.parse({
        ...chimney,
        materialPreset: '#aa5544',
        topMaterialPreset: '#333333',
      }),
      deps: { segment: segment as unknown as JsonValue },
      detail: 'high',
      depsVersion: 't',
    })
    expect(repainted.geometryHash).toBe(plain.geometryHash)
  })

  test('gutter and downspout match legacy builders across profiles and routing', () => {
    const roof = RoofNode.parse({ position: [0, 3, 0] })
    const segment = makeRoofSegment({ parentId: roof.id })
    const gutter = GutterNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [0, 0, 3.4],
      length: 6,
      profile: 'k-style',
      outlets: [{ id: 'out_1', offset: 1.2, diameter: 0.08 }],
    })
    const downspout = DownspoutNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      gutterId: gutter.id,
      outletId: 'out_1',
      length: 3.2,
    })
    roof.children = [segment.id]
    segment.children = [gutter.id, downspout.id]
    const nodes: Record<string, AnyNode> = {
      [roof.id]: roof,
      [segment.id]: segment,
      [gutter.id]: gutter,
      [downspout.id]: downspout,
    }

    const gutterDeps = resolveGutterDependencies(gutter, nodes)
    const plainGutter = buildPlainGutterGeometry({
      node: gutter,
      deps: gutterDeps,
      detail: 'high',
      depsVersion: 't',
    })
    expectPlainParity(plainGutter, legacyMeshGroup(buildGutterGeometry(gutter, gutterDeps.mitres)))
    const paintedGutter = buildPlainGutterGeometry({
      node: GutterNode.parse({ ...gutter, slots: { gutter: '#112233' }, position: [3, 0, 3.4] }),
      deps: { mitres: gutterDeps.mitres },
      detail: 'high',
      depsVersion: 't',
    })
    expect(paintedGutter.geometryHash).toBe(plainGutter.geometryHash)

    const dsDeps = resolveDownspoutDependencies(downspout, nodes)
    const plainDownspout = buildPlainDownspoutGeometry({
      node: downspout,
      deps: dsDeps,
      detail: 'high',
      depsVersion: 't',
    })
    const routing = computeDownspoutRouting(gutter, segment, downspout.outletId)
    expectPlainParity(plainDownspout, legacyMeshGroup(buildDownspoutGeometry(downspout, routing)))
    const paintedDownspout = buildPlainDownspoutGeometry({
      node: DownspoutNode.parse({ ...downspout, slots: { surface: '#334455' } }),
      deps: dsDeps,
      detail: 'high',
      depsVersion: 't',
    })
    expect(paintedDownspout.geometryHash).toBe(plainDownspout.geometryHash)
  })

  test('dormer matches legacy CSG (high) and fallback (low) geometry with hosted window', () => {
    const segment = makeRoofSegment()
    const dormer = DormerNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [0, 0.8, 1.5],
      width: 2.2,
      depth: 2.0,
      height: 1.6,
    })
    const win = WindowNode.parse({
      parentId: dormer.id,
      dormerId: dormer.id,
      dormerFace: 'front',
      position: [0, 0.9, 0],
      width: 0.9,
      height: 1.0,
    })
    dormer.children = [win.id]

    const plainHigh = buildPlainDormerGeometry({
      node: dormer,
      deps: {
        segment: segment as unknown as JsonValue,
        windows: [win as unknown as JsonValue],
      },
      detail: 'high',
      depsVersion: 't',
    })
    expectPlainParity(plainHigh, legacyMeshGroup(generateDormerGeometry(dormer, segment, [win])))

    const plainLow = buildPlainDormerGeometry({
      node: dormer,
      deps: { segment: segment as unknown as JsonValue },
      detail: 'low',
      depsVersion: 't',
    })
    expectPlainParity(plainLow, legacyMeshGroup(buildDormerFallbackGeometry(dormer)))
    expect(plainLow.geometryHash).not.toBe(plainHigh.geometryHash)

    const paintedHigh = buildPlainDormerGeometry({
      node: DormerNode.parse({
        ...dormer,
        wallMaterialPreset: '#998877',
        topMaterialPreset: '#222222',
      }),
      deps: {
        segment: segment as unknown as JsonValue,
        windows: [win as unknown as JsonValue],
      },
      detail: 'high',
      depsVersion: 't',
    })
    expect(paintedHigh.geometryHash).toBe(plainHigh.geometryHash)
  })

  test('fence and fence features match legacy geometry, share GPU buffers across placement/rotation/lift, and safely dispose', () => {
    const level = LevelNode.parse({})
    const fenceA = FenceNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      style: 'picket',
      height: 1.6,
    })
    const fenceB = FenceNode.parse({
      ...fenceA,
      id: undefined as never,
      start: [10, 5],
      end: [10, 9],
      slots: { posts: '#443322' },
    })
    const gate = FenceGateNode.parse({
      parentId: fenceA.id,
      center: 2,
      width: 1.1,
      openAngle: 35,
    })
    const opening = FenceOpeningNode.parse({
      parentId: fenceB.id,
      center: 2,
      width: 1.0,
    })

    const plainA = buildPlainFenceGeometry({
      node: fenceA,
      deps: { mode: 'body', lift: 0.4, features: [] },
      detail: 'high',
      depsVersion: 't',
    })
    const legacyGroupA = new Group()
    const legacyInnerA = new Group()
    legacyInnerA.position.y = 0.4
    legacyGroupA.add(legacyInnerA)
    const legacySlotsA = generateFenceSlotGeometries(fenceA, undefined, 'body')
    for (const geo of Object.values(legacySlotsA)) {
      if (geo.getAttribute('position')) legacyInnerA.add(new Mesh(geo))
      else geo.dispose()
    }
    expectPlainParity(plainA, legacyGroupA)

    // Rotated + translated + lifted + repainted identical fence shares geometryHash and bufferHashes.
    const plainB = buildPlainFenceGeometry({
      node: fenceB,
      deps: { mode: 'body', lift: 1.75, features: [] },
      detail: 'high',
      depsVersion: 't',
    })
    expect(plainB.geometryHash).toBe(plainA.geometryHash)
    expect(plainB.parts.map((p) => p.bufferHash)).toEqual(plainA.parts.map((p) => p.bufferHash))

    const objA = plainGeometryToObject3D(plainA, fenceA.id)
    const objB = plainGeometryToObject3D(plainB, fenceB.id)
    const meshesA: Mesh[] = []
    const meshesB: Mesh[] = []
    objA.traverse((o) => {
      if (o instanceof Mesh) meshesA.push(o)
    })
    objB.traverse((o) => {
      if (o instanceof Mesh) meshesB.push(o)
    })
    expect(meshesA.length).toBeGreaterThan(0)
    expect(meshesA.length).toBe(meshesB.length)
    for (let i = 0; i < meshesA.length; i++) {
      expect(meshesA[i]!.geometry).toBe(meshesB[i]!.geometry)
      expect(meshesA[i]!.userData.slotId).toBe(meshesB[i]!.userData.slotId)
    }
    disposeObject3DResources(objA)
    expect(meshesB[0]!.geometry.getAttribute('position').count).toBeGreaterThan(0)
    disposeObject3DResources(objB)

    // Fence-gate parity & pick-box stripping metadata + gate leaf pivot.
    const gateCtx: GeometryContext = {
      resolve: (id) => (id === fenceA.id ? fenceA : id === gate.id ? gate : undefined),
      parent: fenceA,
      children: [],
      siblings: [],
    }
    const gateDeps = resolveFenceFeatureGeometryDependencies(gate, gateCtx)
    const plainGate = buildPlainFenceFeatureGeometry({
      node: gate,
      deps: gateDeps,
      detail: 'high',
      depsVersion: 't',
    })
    const gateObj = plainGeometryToObject3D(plainGate, gate.id)
    let pivotCount = 0
    let pickCount = 0
    gateObj.traverse((obj) => {
      if (obj.userData.pascalFenceGateLeaf) pivotCount++
      if (obj.userData.pascalExport === 'strip') pickCount++
    })
    expect(pivotCount).toBe(1)
    expect(pickCount).toBe(1)
    disposeObject3DResources(gateObj)

    // Fence-opening parity (framed side posts + invisible pick hitbox).
    const openCtx: GeometryContext = {
      resolve: (id) => (id === fenceB.id ? fenceB : id === opening.id ? opening : undefined),
      parent: fenceB,
      children: [],
      siblings: [],
    }
    const openDeps = resolveFenceFeatureGeometryDependencies(opening, openCtx)
    const plainOpening = buildPlainFenceFeatureGeometry({
      node: opening,
      deps: openDeps,
      detail: 'high',
      depsVersion: 't',
    })
    expect(plainOpening.parts.some((p) => p.metadata?.pascalExport === 'strip')).toBe(true)
    expect(plainOpening.parts.some((p) => p.materialSlot === 'posts')).toBe(true)

    // Compare visible (non-pick) gate vertices against legacy generator.
    const legacyGate = new Group()
    const legacyGateInner = new Group()
    legacyGate.add(legacyGateInner)
    const legacyLeaves: Array<{
      geometry: import('three').BufferGeometry
      hinge: { x: number; z: number }
      rotationY: number
    }> = []
    const legacyGateSlots = generateFenceSlotGeometries(
      { ...fenceA, features: [fenceFeatureData(gate)] },
      undefined,
      'features',
      undefined,
      undefined,
      legacyLeaves as never,
    )
    for (const geo of Object.values(legacyGateSlots)) {
      if (geo.getAttribute('position')) legacyGateInner.add(new Mesh(geo))
      else geo.dispose()
    }
    for (const leaf of legacyLeaves) {
      const p = new Group()
      p.position.set(leaf.hinge.x, 0, leaf.hinge.z)
      p.rotation.y = leaf.rotationY
      const m = new Mesh(leaf.geometry)
      m.position.set(-leaf.hinge.x, 0, -leaf.hinge.z)
      p.add(m)
      legacyGateInner.add(p)
    }
    const dims = getFenceFeatureDimensions(fenceA, fenceFeatureData(gate))
    const bottom = Math.min(dims.bottom, dims.postBottom)
    const height = Math.max(dims.bottom + dims.height, dims.postBottom + dims.postHeight) - bottom
    const pickPart = plainGate.parts.find((p) => p.metadata?.pascalExport === 'strip')!
    const pickSpanWidth = pickPart.bounds[3] - pickPart.bounds[0]
    const pickMesh = new Mesh(
      new BoxGeometry(pickSpanWidth, height, Math.max(fenceA.thickness, 0.12)),
      new MeshBasicMaterial({ visible: false, side: DoubleSide }),
    )
    const visiblePlainGate = {
      ...plainGate,
      parts: plainGate.parts.filter((p) => p.metadata?.pascalExport !== 'strip'),
    }
    const legacyVisibleVerts = (() => {
      let count = 0
      legacyGate.traverse((o) => {
        if (o instanceof Mesh) count += o.geometry.getAttribute('position').count
      })
      return count
    })()
    const plainVisibleVerts = visiblePlainGate.parts.reduce(
      (sum, p) => sum + p.positions.length / 3,
      0,
    )
    expect(plainVisibleVerts).toBe(legacyVisibleVerts)
    pickMesh.geometry.dispose()
    ;(pickMesh.material as MeshBasicMaterial).dispose()
    legacyGate.traverse((o) => {
      if (o instanceof Mesh) o.geometry.dispose()
    })

    // Curved terrain-following fence serializes terrainProfile into pure deps.
    const curved = FenceNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [6, 2],
      curveOffset: 1.2,
      style: 'horizontal',
    })
    const curvedDeps = resolveFenceGeometryDependencies(curved, {
      resolve: () => undefined,
      parent: level,
      children: [],
      siblings: [],
      levelBaseAt: (x) => x * 0.1,
      supportHeightAt: (x) => x * 0.1,
    })
    expect(curvedDeps.terrainProfile?.length).toBeGreaterThan(2)
    const plainCurved = buildPlainFenceGeometry({
      node: curved,
      deps: curvedDeps,
      detail: 'high',
      depsVersion: 't',
    })
    expect(plainCurved.parts.length).toBeGreaterThan(0)

    // Beam buffer sharing across distinct start/end and timber finishes.
    const beamA = buildPlainBeamGeometry({
      node: BeamNode.parse({ start: [0, 0], end: [4, 0], material: 'sawn' }),
      deps: { top: 3 },
      detail: 'high',
      depsVersion: 't',
    })
    const beamB = buildPlainBeamGeometry({
      node: BeamNode.parse({ start: [5, 2], end: [5, 6], material: 'glulam' }),
      deps: { top: 4.5 },
      detail: 'high',
      depsVersion: 't',
    })
    expect(beamB.geometryHash).toBe(beamA.geometryHash)
    expect(beamB.parts[0]!.bufferHash).toBe(beamA.parts[0]!.bufferHash)
    clearMaterialCache()
  })

  test('fence headless resolver matches viewer support surfaces for lift and profile', () => {
    const level = LevelNode.parse({ id: 'level_fence_auto_support', height: 3 })
    const slab = SlabNode.parse({
      parentId: level.id,
      elevation: 1,
      polygon: [
        [0, -2],
        [6, -2],
        [6, 4],
        [0, 4],
      ],
    })
    const curvedOnSlab = FenceNode.parse({
      parentId: level.id,
      start: [1, 0],
      end: [5, 0],
      path: [
        [1, 0],
        [3, 1.5],
        [5, 0],
      ],
      surfaceMode: 'auto',
      style: 'picket',
    })
    const curvedCrossingSlab = FenceNode.parse({
      parentId: level.id,
      start: [-2, 0],
      end: [4, 0],
      path: [
        [-2, 0],
        [1, 1],
        [4, 0],
      ],
      surfaceMode: 'auto',
      style: 'picket',
    })
    level.children = [slab.id, curvedOnSlab.id, curvedCrossingSlab.id]
    const nodes = Object.fromEntries(
      [level, slab, curvedOnSlab, curvedCrossingSlab].map((n) => [n.id, n]),
    ) as Record<AnyNodeId, AnyNode>

    // Live viewer path uses registered slab supportHeight through createSceneSupportHeightSampler.
    const restoreRegistry = nodeRegistry._snapshot()
    try {
      registerNode(slabRenderDefinition as never)
      const viewerCtx = (fence: FenceNode): GeometryContext => ({
        resolve: (id) => nodes[id] as never,
        parent: level,
        children: [],
        siblings: [curvedOnSlab, curvedCrossingSlab].filter((f) => f.id !== fence.id),
        levelBaseAt: () => 0,
        supportHeightAt: (x, z, selectedHostId) =>
          createSceneSupportHeightSampler(nodes, level.id, selectedHostId)(x, z),
      })

      const liveOnSlab = buildFenceGeometry(curvedOnSlab, viewerCtx(curvedOnSlab))
      const liveCrossing = buildFenceGeometry(curvedCrossingSlab, viewerCtx(curvedCrossingSlab))
      const liveOnSlabBox = new Box3().setFromObject(liveOnSlab)
      const liveCrossingBox = new Box3().setFromObject(liveCrossing)
      expect(liveOnSlabBox.min.y).toBeCloseTo(1, 2)
      expect(liveCrossingBox.min.y).toBeCloseTo(0, 2)
      expect(liveCrossingBox.max.y).toBeCloseTo(1 + curvedCrossingSlab.height, 1)

      // Headless IFC/plain path must produce identical lift and profile even without nodeRegistry.
      nodeRegistry._reset()
      const headlessBuilder = createBuiltinGeometryBuilder(nodes)
      const headlessOnSlab = headlessBuilder(curvedOnSlab)!
      const headlessOnSlabDeps = resolveFenceGeometryDependenciesForNodes(curvedOnSlab, nodes)
      expect(headlessOnSlabDeps.lift).toBeCloseTo(1, 5)
      expect(headlessOnSlab.bounds[1]).toBeCloseTo(liveOnSlabBox.min.y, 2)
      expect(headlessOnSlab.bounds[4]).toBeCloseTo(liveOnSlabBox.max.y, 2)

      const headlessCrossingDeps = resolveFenceGeometryDependenciesForNodes(
        curvedCrossingSlab,
        nodes,
      )
      expect(headlessCrossingDeps.lift).toBeCloseTo(0, 5)
      expect(headlessCrossingDeps.terrainProfile?.some((y) => Math.abs(y - 1) < 1e-4)).toBe(true)
      const headlessCrossing = headlessBuilder(curvedCrossingSlab)!
      expect(headlessCrossing.bounds[1]).toBeCloseTo(liveCrossingBox.min.y, 2)
      expect(headlessCrossing.bounds[4]).toBeCloseTo(liveCrossingBox.max.y, 2)

      disposeObject3DResources(liveOnSlab)
      disposeObject3DResources(liveCrossing)
    } finally {
      restoreRegistry()
      clearMaterialCache()
    }
  })

  test('ridge-vent explicit own material wins over inherited roof finish', () => {
    const parentRoof = RoofNode.parse({
      id: 'roof_rv_paint',
      topMaterialPreset: '#112233',
    })
    const segment = makeRoofSegment({ parentId: parentRoof.id })
    const paintedVent = RidgeVentNode.parse({
      roofSegmentId: segment.id,
      material: { properties: { color: '#ff0000' } },
    })
    const unpaintedVent = RidgeVentNode.parse({
      roofSegmentId: segment.id,
    })
    const paintedSegment = makeRoofSegment({
      parentId: parentRoof.id,
      topMaterial: { properties: { color: '#00aa55' } },
    })

    const paintedMat = materialForGeometrySlot(
      ridgeVentMaterialSlots(paintedVent, segment, parentRoof)[0]!,
      'front',
      { textures: true },
    ) as MeshStandardMaterial
    expect(paintedMat.color.getHexString()).toBe('ff0000')

    const inheritedMat = materialForGeometrySlot(
      ridgeVentMaterialSlots(unpaintedVent, segment, parentRoof)[0]!,
      'front',
      { textures: true },
    ) as MeshStandardMaterial
    expect(inheritedMat.color.getHexString()).toBe('112233')

    const segOverrideMat = materialForGeometrySlot(
      ridgeVentMaterialSlots(unpaintedVent, paintedSegment, parentRoof)[0]!,
      'front',
      { textures: true },
    ) as MeshStandardMaterial
    expect(segOverrideMat.color.getHexString()).toBe('00aa55')

    clearMaterialCache()
  })
})
