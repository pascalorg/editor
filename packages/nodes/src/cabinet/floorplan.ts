import type {
  AnyNodeId,
  CabinetModuleNode,
  CabinetNode,
  FloorplanGeometry,
  GeometryContext,
} from '@pascal-app/core'
import {
  areSemanticValuesEqual,
  changedNodeKeys,
  composeCabinetDuplicatePose,
  floorplanGeometryMetadata,
  isCabinetDuplicableNode,
  nodeRecordVersion,
  nodeRegistry,
  queryNodes,
  readFloorplanContext,
  recordBase,
} from '@pascal-app/core'
import { getCabinetCountertopLayout } from './countertop-layout'
import { GAS_HOB_BURNER_RADIUS, gasHobBurners, inductionZones } from './geometry/cooktop'
import { FAUCET_SETBACK, sinkBowls } from './geometry/sink'
import { getRunSpanEnds, getRunSpans } from './run-layout'
import { resolveCabinetWorldTransform } from './run-ops'
import {
  type CabinetCompartment,
  compartmentCooktopLayout,
  compartmentSinkLayout,
  isCooktopCompartmentType,
  isFridgeCompartmentType,
  isHoodCompartmentType,
  stackForCabinet,
} from './stack'

const BODY_FILL = '#ffffff'
const BODY_STROKE = '#7c7468'
const SYMBOL_STROKE = '#6f675b'
const LABEL_FILL = '#6f675b'
// Architectural convention: elements above the ~1.2m cut plane (wall
// cabinets, hoods) draw with a dashed outline; floor-standing units solid.
const ABOVE_CUT_DASH = '0.08 0.06'
const SYMBOL_STROKE_WIDTH = 0.014
// Sheet drafting (permit set): casework in near-black ink — the countertop
// line the heavier one, module divisions light, appliance labels bold.
const DRAFT_STROKE = '#1f2937'
const DRAFT_DIVISION_STROKE = '#6b7280'
const DRAFT_LABEL_FILL = '#111827'
const DRAFT_LABEL_SIZE = 0.11
const DRAFT_LABEL_PT = 6.5

type Scene = NonNullable<GeometryContext['sceneNodes']>
type Part = CabinetNode | CabinetModuleNode

function previewPart(node: Part, scene: Scene) {
  const ctx: GeometryContext = {
    children: node.children.flatMap((id) => scene[id] ?? []),
    parent: node.parentId ? (scene[node.parentId] ?? null) : null,
    siblings:
      'runTier' in node ? queryNodes(scene, { type: node.type, parentId: node.parentId }) : [],
    resolve: <N>(id: AnyNodeId) => scene[id] as N | undefined,
  }
  // A revision asks the renderer to check again. Only the resulting cuts, spans and
  // finishes (not the revision or the ids assigned to them) change what is drawn.
  const layout = 'runTier' in node ? getCabinetCountertopLayout(node, ctx) : null
  const panels = 'runTier' in node && (node.withFinishedEnds || node.withWaterfall)
  const trim = layout
    ? layout.map(({ countertop, bar, ends, sinkCuts }) => [
        countertop,
        bar,
        panels ? ends : null,
        sinkCuts,
      ])
    : ctx.parent && 'runTier' in ctx.parent && ctx.parent.runTier
  const shape = nodeRegistry.forNode(node)!.geometryKey!({
    ...node,
    metadata: {},
    children: [],
    stack: node.stack?.map((part) => ({ ...part, id: '' })),
  } as never)
  const pose = resolveCabinetWorldTransform(node, scene)
  const body = [shape, layout?.map(({ span }) => span)]
  const key = JSON.stringify([body, trim])
  const picture = key + JSON.stringify([node.id, pose])
  const solid = layout && JSON.stringify([body, pose])
  return { node, ctx, key, pose, picture, solid, layout, trimOnly: false }
}

// A stored worktop depends on its neighbors. Reuse it only within one document snapshot.
const storedParts = new WeakMap<Scene, Map<Part, ReturnType<typeof previewPart>>>()

export function cabinetPreviewParts(scene: Scene) {
  const base = recordBase(scene)
  const parts: ReturnType<typeof previewPart>[] = []
  if (!base) return parts
  const stored = storedParts.get(base) ?? new Map<Part, ReturnType<typeof previewPart>>()
  if (!recordBase(base) && nodeRecordVersion(base) === 0) storedParts.set(base, stored)
  for (const id of changedNodeKeys(base, scene)) {
    const node = scene[id as AnyNodeId]
    if (!isCabinetDuplicableNode(node)) continue
    const old = base[node.id]
    const part = previewPart(node, scene)
    const previous = isCabinetDuplicableNode(old) && (stored.get(old) ?? previewPart(old, base))
    if (previous) stored.set(previous.node, previous)
    if (previous && part.picture === previous.picture) continue
    if (previous && part.solid) part.key += '/standing'
    if (previous && part.solid && previous.solid === part.solid) {
      part.trimOnly = true
      part.key += '/trim'
    }
    parts.push(part)
  }
  return parts
}

// Keep only the last drawing on this version of the scene.
const outlines = new WeakMap<Scene, { style: object; shapes: Map<string, FloorplanGeometry> }>()
export const outlineInPreview = Symbol('outlineInPreview')

export function buildCabinetFloorplan(
  node: CabinetNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  if (outlineInPreview in node) return null
  const scene = ctx.sceneNodes
  const base = scene && recordBase(scene)
  if (!scene || !base || !ctx.extensions?.['pascal:editor/drawing-outline'])
    return runOutline(node, ctx)
  const style = { viewState: ctx.viewState, extensions: ctx.extensions }
  const cached = outlines.get(base)
  const previous = cached && areSemanticValuesEqual(cached.style, style) ? cached.shapes : undefined
  const next = new Map<string, FloorplanGeometry>()
  const children: FloorplanGeometry[] = []
  // The base outline is opaque. Draw it below the module symbols and wall units.
  const parts = cabinetPreviewParts(scene).sort(
    (a, b) =>
      a.pose.position[1] - b.pose.position[1] ||
      Number('runTier' in b.node) - Number('runTier' in a.node),
  )
  for (const { node, ctx: local, picture, layout } of parts) {
    const context = { ...local, ...style }
    const shape =
      previous?.get(picture) ??
      ('runTier' in node
        ? runOutline(node, context, !!base[node.id], layout)
        : buildCabinetModuleFloorplan(node, context))
    if (shape) {
      if (shape.kind === 'group') shape.partId = node.id
      next.set(picture, shape)
      children.push(shape)
    }
  }
  outlines.set(base, { style, shapes: next })
  return { kind: 'group', children }
}

function runOutline(
  node: CabinetNode,
  ctx: GeometryContext,
  standing = false,
  layout?: ReturnType<typeof getCabinetCountertopLayout> | null,
) {
  const modules = ctx.children.filter(
    (child): child is CabinetModuleNode => child.type === 'cabinet-module',
  )

  const outline = ctx.extensions?.['pascal:editor/drawing-outline'] as { highlightedIds?: string[] }
  const highlighted = standing && outline?.highlightedIds?.includes(node.id)
  const showSelectedChrome = ctx.viewState?.selected || ctx.viewState?.highlighted || highlighted
  const stroke =
    showSelectedChrome && ctx.viewState?.palette
      ? ctx.viewState.palette.selectedStroke
      : BODY_STROKE

  const spans =
    modules.length > 0
      ? (layout?.map(({ span }) => span) ?? getRunSpans(modules, { runTier: node.runTier }))
      : [
          {
            minX: -node.width / 2,
            maxX: node.width / 2,
            centerX: 0,
            centerZ: 0,
            width: node.width,
            depth: node.depth,
            minZ: -node.depth / 2,
            maxZ: node.depth / 2,
            topY: node.carcassHeight,
            hasCountertop: node.runTier === 'base' && node.withCountertop,
          },
        ]
  const overhang = node.withCountertop ? node.countertopOverhang : 0
  const barEdge = node.barLedge?.edge
  const backOverhang = node.withCountertop && barEdge !== 'back' ? node.countertopBackOverhang : 0
  const spanEnds = layout?.length ? layout.map((s) => s.ends) : getRunSpanEnds(node, ctx, spans)
  const children: FloorplanGeometry[] = []
  const drafting = readFloorplanContext(ctx).drafting
  const runStroke = drafting ? DRAFT_STROKE : stroke
  const runStrokeWidth = drafting ? 0.014 : showSelectedChrome ? 0.03 : 0.022

  for (const [spanIndex, span] of spans.entries()) {
    const ends = spanEnds[spanIndex]!
    const hasSlab = node.withCountertop && span.hasCountertop
    // Countertop slab outline — the heavier line a kitchen plan reads first.
    // Tall spans (no countertop) fall back to their carcass footprint. Side
    // overhangs come from the shared span-end math so neighbor runs, L-corner
    // legs, and side bars trim the plan outline exactly like the 3D slab.
    const front = span.maxZ + (hasSlab ? overhang : 0)
    const slabBack = span.minZ - (hasSlab ? backOverhang : 0)
    // A finished decorative back panel adds real depth behind the carcass.
    const back = Math.min(
      slabBack,
      node.withFinishedBack ? span.minZ - node.boardThickness : span.minZ,
    )
    const left = span.minX - (hasSlab ? ends.leftOverhang : 0)
    const right = span.maxX + (hasSlab ? ends.rightOverhang : 0)
    children.push({
      kind: 'rect',
      x: left,
      y: back,
      width: Math.max(0.01, right - left),
      height: Math.max(0.01, front - back),
      fill: standing || node.runTier === 'wall' ? 'none' : BODY_FILL,
      stroke: runStroke,
      strokeWidth: runStrokeWidth,
      strokeDasharray: node.runTier === 'wall' ? ABOVE_CUT_DASH : undefined,
      opacity: drafting ? 1 : 0.95,
    })

    // Raised bar slab reads as its own counter band along the chosen edge
    // (bar height sits below the ~1.2m cut plane, so it draws solid). Side
    // bars apply only to the end span on that side.
    const spanHasBar =
      node.barLedge &&
      span.hasCountertop &&
      (barEdge === 'back' ||
        (barEdge === 'left' && spanIndex === 0) ||
        (barEdge === 'right' && spanIndex === spans.length - 1))
    if (node.barLedge && spanHasBar) {
      const bar =
        barEdge === 'back'
          ? {
              x: left,
              y:
                span.minZ - (node.withFinishedBack ? node.boardThickness : 0) - node.barLedge.depth,
              width: Math.max(0.01, right - left),
              height: node.barLedge.depth,
            }
          : {
              x: barEdge === 'left' ? span.minX - node.barLedge.depth : span.maxX,
              y: slabBack,
              width: node.barLedge.depth,
              height: Math.max(0.01, front - slabBack),
            }
      children.push({
        kind: 'rect',
        ...bar,
        fill: BODY_FILL,
        stroke: runStroke,
        strokeWidth: runStrokeWidth,
        opacity: drafting ? 1 : 0.95,
      })
    }
  }

  const world = resolveCabinetWorldPose(node, ctx)
  return withWorldChrome(world.position, world.rotation, children)
}

export function buildCabinetModuleFloorplan(
  node: CabinetModuleNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const world = resolveCabinetWorldPose(node, ctx)
  const parent = resolveCabinetParent(node.parentId as AnyNodeId | undefined, ctx)
  return buildModuleSymbol(node, world.position, world.rotation, ctx, {
    aboveCutPlane:
      parent?.type === 'cabinet-module'
        ? true
        : parent?.type === 'cabinet' && parent.runTier === 'wall',
    vanity: isVanityModule(node, parent),
  })
}

function resolveCabinetParent(id: AnyNodeId | undefined, ctx: GeometryContext) {
  if (!id) return null
  const parent = ctx.parent?.id === id ? ctx.parent : ctx.resolve(id)
  return isCabinetDuplicableNode(parent) ? parent : null
}

function resolveCabinetWorldPose(
  node: Part,
  ctx: GeometryContext,
): { position: [number, number, number]; rotation: number } {
  const parent = resolveCabinetParent(node.parentId as AnyNodeId | undefined, ctx)
  if (parent) {
    const worldParent = resolveCabinetWorldPose(parent, ctx)
    return composeCabinetDuplicatePose(
      worldParent.position,
      worldParent.rotation,
      node.position,
      node.rotation,
    )
  }
  return { position: node.position, rotation: node.rotation }
}

/**
 * Wrap module-local symbol children in the plan transform and append
 * world-space chrome (labels, selection handle). Plan rotate is `-rotation`
 * so a Three.js Y-rotation (CCW top-down) turns the same way in the SVG plan.
 */
function withWorldChrome(
  position: readonly [number, number, number],
  rotation: number,
  localChildren: FloorplanGeometry[],
  worldChildren: FloorplanGeometry[] = [],
): FloorplanGeometry {
  const [cx, , cz] = position
  const children: FloorplanGeometry[] = [
    {
      kind: 'group',
      transform: { translate: [cx, cz], rotate: -rotation },
      children: localChildren,
    },
    ...worldChildren,
  ]
  return { kind: 'group', children }
}

function buildModuleSymbol(
  node: CabinetModuleNode,
  position: readonly [number, number, number],
  rotation: number,
  ctx: GeometryContext,
  opts: { aboveCutPlane: boolean; vanity?: boolean },
): FloorplanGeometry {
  const showSelectedChrome = (ctx.viewState?.selected || ctx.viewState?.highlighted) ?? false
  const drafting = readFloorplanContext(ctx).drafting
  const stroke =
    showSelectedChrome && ctx.viewState?.palette
      ? ctx.viewState.palette.selectedStroke
      : BODY_STROKE

  const stack = stackForCabinet(node)
  const showCompartments = node.moduleKind === 'standard'
  const hoodOnly = stack.length > 0 && stack.every((c) => isHoodCompartmentType(c.type))
  const dashed = opts.aboveCutPlane || hoodOnly

  const hw = node.width / 2
  const hd = node.depth / 2
  const appliance = moduleLabel(stack) !== null && !stack.some((c) => c.type === 'pull-out-pantry')
  const children: FloorplanGeometry[] = [
    {
      kind: 'rect',
      x: -hw,
      y: -hd,
      width: node.width,
      height: node.depth,
      // Above-cut-plane units draw as a dashed open outline so the base
      // cabinet underneath stays readable.
      fill: dashed ? 'none' : BODY_FILL,
      // On a sheet the countertop line (the run) carries the weight; module
      // divisions are light, an appliance's box and anything above the cut
      // (wall cabinets, dashed) print in full ink.
      stroke: drafting ? (dashed || appliance ? DRAFT_STROKE : DRAFT_DIVISION_STROKE) : stroke,
      strokeWidth: drafting
        ? dashed || appliance
          ? 0.01
          : 0.006
        : showSelectedChrome
          ? 0.03
          : 0.018,
      strokeDasharray: dashed ? ABOVE_CUT_DASH : undefined,
      opacity: drafting ? 1 : dashed ? 0.85 : 0.95,
    },
  ]

  if (!dashed && showCompartments) {
    // Cabinet front edge, inset from the countertop line the run draws. A
    // sheet shows the countertop line alone.
    if (!drafting) {
      children.push({
        kind: 'line',
        x1: -hw,
        y1: hd,
        x2: hw,
        y2: hd,
        stroke,
        strokeWidth: 0.03,
        opacity: 0.5,
      })
    }
    for (const compartment of stack) {
      children.push(
        ...compartmentSymbol(compartment, node, drafting ? DRAFT_STROKE : SYMBOL_STROKE),
      )
    }
  }

  // Appliance labels live in world space with `upright` so they read
  // horizontally regardless of run rotation and plan-view rotation.
  const worldChildren: FloorplanGeometry[] = []
  const label =
    dashed || !showCompartments
      ? null
      : drafting
        ? draftingModuleLabel(stack, opts.vanity === true)
        : moduleLabel(stack)
  if (label && drafting) {
    // a sheet prints the label at a fixed paper size, like every fixture label,
    // in the FRONT half of the module — clear of the wall-cabinet line above
    // the back half — on the (first) bowl of a sink, before the burners of a range
    const [lx, ly] = draftingLabelOffset(label, stack, node)
    const cos = Math.cos(rotation)
    const sin = Math.sin(rotation)
    worldChildren.push({
      kind: 'text',
      x: position[0] + lx * cos + ly * sin,
      y: position[2] - lx * sin + ly * cos,
      text: label,
      fontSize: DRAFT_LABEL_SIZE,
      fill: DRAFT_LABEL_FILL,
      fontWeight: 700,
      fontFamily: 'Helvetica, Arial, sans-serif',
      textAnchor: 'middle',
      dominantBaseline: 'central',
      upright: true,
      metadata: floorplanGeometryMetadata({ textSizePt: DRAFT_LABEL_PT }),
    })
  } else if (label) {
    worldChildren.push({
      kind: 'text',
      x: position[0],
      y: position[2],
      text: label,
      fontSize: Math.min(0.16, node.width * 0.3),
      fill: LABEL_FILL,
      fontWeight: 600,
      textAnchor: 'middle',
      dominantBaseline: 'middle',
      opacity: 0.9,
      upright: true,
    })
  }

  return withWorldChrome(position, rotation, children, worldChildren)
}

/** Plan symbol for one compartment, in module-local metres (front = +y). */
function compartmentSymbol(
  compartment: CabinetCompartment,
  node: Pick<CabinetModuleNode, 'width' | 'depth' | 'boardThickness'>,
  symbolStroke: string = SYMBOL_STROKE,
): FloorplanGeometry[] {
  if (compartment.type === 'sink') {
    const innerWidth = Math.max(0.01, node.width - 2 * node.boardThickness)
    const bowls = sinkBowls(compartmentSinkLayout(compartment), innerWidth, node.depth)
    const children: FloorplanGeometry[] = bowls.map((bowl) => ({
      kind: 'rect',
      x: bowl.centerX - bowl.width / 2,
      y: -bowl.depth / 2,
      width: bowl.width,
      height: bowl.depth,
      rx: 0.04,
      ry: 0.04,
      fill: 'none',
      stroke: symbolStroke,
      strokeWidth: SYMBOL_STROKE_WIDTH,
      opacity: 0.9,
    }))
    // Faucet dot behind the bowls (back = -y), aligned with the 3D faucet
    // setback so the plan symbol stays centered in the rear strip.
    children.push({
      kind: 'circle',
      cx: 0,
      cy: -(bowls[0]?.depth ?? node.depth * 0.6) / 2 - FAUCET_SETBACK,
      r: 0.02,
      fill: 'none',
      stroke: symbolStroke,
      strokeWidth: SYMBOL_STROKE_WIDTH,
      opacity: 0.9,
    })
    return children
  }

  if (isCooktopCompartmentType(compartment.type)) {
    const layout = compartmentCooktopLayout(compartment, compartment.type)
    const rings =
      compartment.type === 'cooktop-gas'
        ? gasHobBurners(layout).map((burner) => ({
            x: burner.x,
            y: burner.z,
            r: GAS_HOB_BURNER_RADIUS * burner.size,
          }))
        : inductionZones(layout).map((zone) => ({ x: zone.x, y: zone.z, r: zone.radius }))
    return rings.flatMap((ring): FloorplanGeometry[] => [
      {
        kind: 'circle',
        cx: ring.x,
        cy: ring.y,
        r: ring.r,
        fill: 'none',
        stroke: symbolStroke,
        strokeWidth: SYMBOL_STROKE_WIDTH,
        opacity: 0.9,
      },
      {
        kind: 'circle',
        cx: ring.x,
        cy: ring.y,
        r: ring.r * 0.45,
        fill: 'none',
        stroke: symbolStroke,
        strokeWidth: SYMBOL_STROKE_WIDTH * 0.8,
        opacity: 0.7,
      },
    ])
  }

  return []
}

/** Where a drafting label sits in module-local plan metres (front = +y). */
function draftingLabelOffset(
  label: string,
  stack: CabinetCompartment[],
  node: Pick<CabinetModuleNode, 'width' | 'depth' | 'boardThickness'>,
): [number, number] {
  const hd = node.depth / 2
  if (label === 'R' || label === 'CT') return [0, Math.max(0, hd - 0.065)]
  const sink = stack.find((c) => c.type === 'sink')
  if (sink) {
    const innerWidth = Math.max(0.01, node.width - 2 * node.boardThickness)
    const bowl = sinkBowls(compartmentSinkLayout(sink), innerWidth, node.depth)[0]
    const front = bowl ? bowl.depth / 2 - DRAFT_LABEL_SIZE * 0.6 : 0
    return [bowl?.centerX ?? 0, Math.max(0, Math.min(node.depth * 0.12, front))]
  }
  return [0, node.depth >= 0.45 ? node.depth * 0.12 : 0]
}

/**
 * The permit-set label for a module: what `moduleLabel` names, plus the
 * plumbing a plans examiner looks for — a sink is LAV in a vanity, SINK in a
 * kitchen — and an oven under a cooktop is the range, R.
 */
function draftingModuleLabel(stack: CabinetCompartment[], vanity: boolean): string | null {
  if (stack.some((c) => c.type === 'sink')) return vanity ? 'LAV' : 'SINK'
  const hasCooktop = stack.some((c) => isCooktopCompartmentType(c.type))
  const hasOven = stack.some((c) => c.type === 'oven')
  if (hasCooktop && hasOven) return 'R'
  if (hasCooktop) return 'CT'
  return moduleLabel(stack)
}

/** A bathroom vanity's module, not a kitchen's: its run is a vanity, or it is vanity-shallow. */
function isVanityModule(
  node: CabinetModuleNode,
  parent: CabinetNode | CabinetModuleNode | null,
): boolean {
  const roles = [node.metadata, parent?.metadata].map((metadata) => {
    const m = (metadata ?? {}) as Record<string, unknown>
    const kitchen = m.kitchen as { role?: unknown } | undefined
    const furnish = m.furnish as { role?: unknown } | undefined
    return `${kitchen?.role ?? ''} ${furnish?.role ?? ''}`
  })
  if (roles.some((role) => /vanity/i.test(role))) return true
  if (/vanity|\bbath/i.test(`${parent?.name ?? ''} ${node.name ?? ''}`)) return true
  // a kitchen base is 24 in deep; a vanity 21 in
  return node.depth < 0.575
}

/** Standard plan abbreviation for the module's appliance content. */
function moduleLabel(stack: CabinetCompartment[]): string | null {
  if (stack.some((c) => isFridgeCompartmentType(c.type))) return 'REF'
  if (stack.some((c) => c.type === 'dishwasher')) return 'DW'
  const hasOven = stack.some((c) => c.type === 'oven')
  const hasMicrowave = stack.some((c) => c.type === 'microwave')
  if (hasOven && hasMicrowave) return 'OV/MW'
  if (hasOven) return 'OV'
  if (hasMicrowave) return 'MW'
  if (stack.some((c) => c.type === 'pull-out-pantry')) return 'PAN'
  return null
}
