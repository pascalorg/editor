import type { ElementLike } from '@pascal-app/core'
import {
  downspoutMount,
  hasNativeTrait,
  isGeneralElement,
  isNativeBeam,
  isNativeDoor,
  isNativeRoof,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  isRidgeVent,
  type RoofVentNode,
} from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { isNativeStair } from '@pascal-app/core/schema'
import { buildPlainElementGeometry } from './element/plain-geometry'
import { buildElementRecipe, ELEMENT_RECIPE_IDS } from './element/recipes'

export { elementCapabilityReport, reportElementCapabilities } from './element/capabilities'
export { resolveElementCuts } from './element/cuts'
export { buildPlainElementGeometry } from './element/plain-geometry'
export { buildElementRecipe, ELEMENT_RECIPE_IDS } from './element/recipes'
export { decodeElementGeometry } from './element/serialized'

import {
  type AnyNode,
  type AnyNodeId,
  beamTopElevation,
  type CeilingNode,
  type ChimneyNode,
  type CupolaNode,
  type DoorNode,
  type DormerNode,
  type DownspoutNode,
  drawsApartFromRoof,
  type ElementContracts,
  type ElevatorNode,
  type FenceFeatureNode,
  type FenceNode,
  type GeometryContext,
  type GutterNode,
  type HedgeNode,
  isScriptedNode,
  type LawnNode,
  type LeanToExtensionNode,
  type PlantingNode,
  type RidgeVentNode,
  type RockNode,
  type RoofSegmentNode,
  type SkylightNode,
  type SlabNode,
  type SolarPanelNode,
  type TreeNode,
  type WallNode,
  type WindowNode,
} from '@pascal-app/core'
import {
  createPlainGeometryRegistry,
  geometryBounds,
  type JsonValue,
  type PlainGeometryRegistry,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { type VisualLevel, visualArtifact } from '@pascal-app/viewer/geometry'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { buildPlainBeamGeometry } from './beam/plain-geometry'
import { buildPlainBlockGeometry } from './block/plain-geometry'
import { buildPlainBoxVentGeometry } from './box-vent/plain-geometry'
import { buildPlainCabinetGeometry } from './cabinet/plain-geometry'
import {
  buildPlainCeilingGeometry,
  resolveCeilingGeometryDependenciesForNodes,
} from './ceiling/plain-geometry'
import { buildPlainChimneyGeometry, chimneySegmentLocalPose } from './chimney/plain-geometry'
import { buildPlainColumnGeometry } from './column/plain-geometry'
import { buildPlainCupolaGeometry } from './cupola/plain-geometry'
import {
  buildPlainDoorGeometry,
  resolveDoorGeometryDependenciesForNodes,
} from './door/plain-geometry'
import { dormerHostInputs } from './dormer/host-inputs'
import { buildPlainDormerGeometry } from './dormer/plain-geometry'
import {
  buildPlainDownspoutGeometry,
  downspoutSegmentLocalPose,
  resolveDownspoutDependencies,
} from './downspout/plain-geometry'
import { buildPlainDuctFittingGeometry } from './duct-fitting/plain-geometry'
import { buildPlainDuctSegmentGeometry } from './duct-segment/plain-geometry'
import { buildPlainDuctTerminalGeometry } from './duct-terminal/plain-geometry'
import {
  buildPlainElevatorGeometry,
  resolveElevatorGeometryDependenciesForNodes,
} from './elevator/plain-geometry'
import { buildPlainEyebrowVentGeometry } from './eyebrow-vent/plain-geometry'
import {
  buildPlainFenceGeometry,
  resolveFenceGeometryDependenciesForNodes,
} from './fence/plain-geometry'
import {
  buildPlainFenceFeatureGeometry,
  resolveFenceFeatureGeometryDependenciesForNodes,
} from './fence-feature/plain-geometry'
import {
  buildPlainGutterGeometry,
  gutterSegmentLocalPose,
  resolveGutterDependencies,
} from './gutter/plain-geometry'
import {
  buildPlainHedgeGeometry,
  resolveHedgeGeometryDependenciesForNodes,
} from './hedge/plain-geometry'
import { buildPlainHvacEquipmentGeometry } from './hvac-equipment/plain-geometry'
import { buildPlainImportedMeshGeometry } from './imported-mesh/plain-geometry'
import {
  buildPlainLawnGeometry,
  resolveLawnGeometryDependenciesForNodes,
} from './lawn/plain-geometry'
import {
  buildPlainLeanToExtensionGeometry,
  leanToParentLocalPoseMatrix,
  resolveLeanToGeometryDependenciesForNodes,
} from './lean-to-extension/plain-geometry'
import { resolveEffectiveLeanTo } from './lean-to-extension/reconcile'
import { buildPlainLinesetGeometry } from './lineset/plain-geometry'
import { buildPlainLiquidLineGeometry } from './liquid-line/plain-geometry'
import { buildPlainPipeFittingGeometry } from './pipe-fitting/plain-geometry'
import { buildPlainPipeSegmentGeometry } from './pipe-segment/plain-geometry'
import { buildPlainPipeTrapGeometry } from './pipe-trap/plain-geometry'
import {
  buildPlainPlantingGeometry,
  resolvePlantingGeometryDependenciesForNodes,
} from './planting/plain-geometry'
import { buildPlainProceduralGeometry } from './procedural-item/plain-geometry'
import { buildPlainRidgeVentGeometry, ridgeVentSegmentLocalPose } from './ridge-vent/plain-geometry'
import {
  buildPlainRockGeometry,
  resolveRockGeometryDependenciesForNodes,
} from './rock/plain-geometry'
import {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from './roof/plain-geometry'
import { resolveRecipeDependencies } from './shared/recipe-dependencies'
import { slopeSeatedSegmentLocalPose } from './shared/roof-accessory-plain'
import { buildPlainShelfGeometry } from './shelf/plain-geometry'
import { buildPlainSkylightGeometry, skylightSegmentLocalPose } from './skylight/plain-geometry'
import { buildPlainSlabGeometry } from './slab/plain-geometry'
import {
  buildPlainSolarPanelGeometry,
  solarPanelSegmentLocalPose,
} from './solar-panel/plain-geometry'
import { buildPlainStairGeometry, buildPlainStairSegmentGeometry } from './stair/plain-geometry'
import {
  buildPlainTreeGeometry,
  resolveTreeGeometryDependenciesForNodes,
} from './tree/plain-geometry'
import { buildPlainTurbineVentGeometry } from './turbine-vent/plain-geometry'
import {
  buildPlainWallGeometry,
  resolveWallGeometryDependenciesForNodes,
} from './wall/plain-geometry'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependenciesForNodes,
} from './window/plain-geometry'

export { type BeamGeometryDeps, buildPlainBeamGeometry } from './beam/plain-geometry'
export { buildPlainBlockGeometry } from './block/plain-geometry'
export { type BoxVentGeometryDeps, buildPlainBoxVentGeometry } from './box-vent/plain-geometry'
export { buildPlainCabinetGeometry } from './cabinet/plain-geometry'
export {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_REGION_MESH,
  type CeilingGeometryDeps,
  ceilingMaterialSlots,
  resolveCeilingGeometryDependencies,
  resolveCeilingGeometryDependenciesForNodes,
} from './ceiling/plain-geometry'
export {
  buildChimneyPlainResult,
  buildPlainChimneyGeometry,
  type ChimneyGeometryDeps,
} from './chimney/plain-geometry'
export {
  buildColumnDraft,
  buildPlainColumnGeometry,
  columnMaterialSlots,
} from './column/plain-geometry'
export { buildPlainCupolaGeometry, type CupolaGeometryDeps } from './cupola/plain-geometry'
export {
  buildPlainDoorGeometry,
  type DoorGeometryDeps,
  doorMaterialSlots,
  resolveDoorGeometryDependencies,
  resolveDoorGeometryDependenciesForNodes,
} from './door/plain-geometry'
export { buildPlainDormerGeometry, type DormerGeometryDeps } from './dormer/plain-geometry'
export {
  buildPlainDownspoutGeometry,
  type DownspoutGeometryDeps,
  resolveDownspoutDependencies,
} from './downspout/plain-geometry'
export { buildPlainDuctFittingGeometry } from './duct-fitting/plain-geometry'
export { buildPlainDuctSegmentGeometry } from './duct-segment/plain-geometry'
export { buildPlainDuctTerminalGeometry } from './duct-terminal/plain-geometry'
export {
  buildPlainElevatorGeometry,
  type ElevatorGeometryDeps,
  elevatorMaterialSlots,
  resolveElevatorGeometryDependenciesForNodes,
} from './elevator/plain-geometry'
export {
  buildPlainEyebrowVentGeometry,
  type EyebrowVentGeometryDeps,
} from './eyebrow-vent/plain-geometry'
export {
  buildPlainFenceGeometry,
  type FenceGeometryDeps,
  resolveFenceGeometryDependencies,
  resolveFenceGeometryDependenciesForNodes,
} from './fence/plain-geometry'
export {
  buildPlainFenceFeatureGeometry,
  type FenceFeatureGeometryDeps,
  resolveFenceFeatureGeometryDependencies,
  resolveFenceFeatureGeometryDependenciesForNodes,
} from './fence-feature/plain-geometry'
export {
  buildPlainGutterGeometry,
  type GutterGeometryDeps,
  resolveGutterDependencies,
} from './gutter/plain-geometry'
export {
  buildPlainHedgeGeometry,
  type HedgeGeometryDeps,
  hedgeMaterialSlots,
  resolveHedgeGeometryDependenciesForNodes,
} from './hedge/plain-geometry'
export { buildPlainHvacEquipmentGeometry } from './hvac-equipment/plain-geometry'
export { buildPlainImportedMeshGeometry } from './imported-mesh/plain-geometry'
export {
  buildPlainLawnGeometry,
  type LawnGeometryDeps,
  lawnMaterialSlots,
  resolveLawnGeometryDependenciesForNodes,
} from './lawn/plain-geometry'
export {
  buildPlainLeanToExtensionGeometry,
  type LeanToExtensionGeometryDeps,
  leanToParentLocalPoseMatrix,
  resolveLeanToGeometryDependenciesForNodes,
} from './lean-to-extension/plain-geometry'
export { buildPlainLinesetGeometry } from './lineset/plain-geometry'
export { buildPlainLiquidLineGeometry } from './liquid-line/plain-geometry'
export { buildPlainPipeFittingGeometry } from './pipe-fitting/plain-geometry'
export type { PipeSegmentGeometryDeps } from './pipe-segment/plain-geometry'
export { buildPlainPipeSegmentGeometry } from './pipe-segment/plain-geometry'
export { buildPlainPipeTrapGeometry } from './pipe-trap/plain-geometry'
export {
  buildPlainPlantingGeometry,
  type PlantingGeometryDeps,
  plantingMaterialSlots,
  resolvePlantingGeometryDependenciesForNodes,
} from './planting/plain-geometry'
export { buildPlainProceduralGeometry } from './procedural-item/plain-geometry'
export {
  buildPlainRidgeVentGeometry,
  type RidgeVentGeometryDeps,
} from './ridge-vent/plain-geometry'
export {
  buildPlainRockGeometry,
  type RockGeometryDeps,
  resolveRockGeometryDependenciesForNodes,
  rockMaterialSlots,
} from './rock/plain-geometry'
export {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from './roof/plain-geometry'
export { buildPlainShelfGeometry } from './shelf/plain-geometry'
export {
  buildPlainSkylightGeometry,
  type SkylightGeometryDeps,
  skylightMaterialSlots,
  skylightSegmentLocalPose,
} from './skylight/plain-geometry'
export {
  buildPlainSlabGeometry,
  resolveSlabGeometryContext,
  type SlabGeometryDeps,
} from './slab/plain-geometry'
export {
  buildPlainSolarPanelGeometry,
  type SolarPanelGeometryDeps,
} from './solar-panel/plain-geometry'
export { buildPlainStairGeometry, buildPlainStairSegmentGeometry } from './stair/plain-geometry'
export {
  buildPlainTreeGeometry,
  resolveTreeGeometryDependenciesForNodes,
  type TreeGeometryDeps,
  treeMaterialSlots,
} from './tree/plain-geometry'
export {
  buildPlainTurbineVentGeometry,
  type TurbineVentGeometryDeps,
} from './turbine-vent/plain-geometry'
export {
  buildPlainWallGeometry,
  buildWallPlainInput,
  resolveWallGeometryDependenciesForNodes,
  type WallGeometryDeps,
  wallMaterialSlots,
} from './wall/plain-geometry'
export {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
  resolveWindowGeometryDependenciesForNodes,
  type WindowGeometryDeps,
  windowMaterialSlots,
} from './window/plain-geometry'

const yAxis = new Vector3(0, 1, 0)
const identityMatrix = new Matrix4()

function storedNodePoseMatrix(node: AnyNode): Matrix4 {
  const placed = node as unknown as {
    position?: readonly number[]
    rotation?: number | readonly number[]
  }
  const pos = placed.position ?? [0, 0, 0]
  const rot = placed.rotation ?? 0
  const quat =
    typeof rot === 'number'
      ? new Quaternion().setFromAxisAngle(yAxis, rot)
      : new Quaternion().setFromEuler(new Euler(rot[0] ?? 0, rot[1] ?? 0, rot[2] ?? 0))
  return new Matrix4().compose(
    new Vector3(pos[0] ?? 0, pos[1] ?? 0, pos[2] ?? 0),
    quat,
    new Vector3(1, 1, 1),
  )
}

function isIdentityMatrix(matrix: Matrix4): boolean {
  const e = matrix.elements
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(e[i]! - identityMatrix.elements[i]!) > 1e-9) return false
  }
  return true
}

function applyPoseCorrection(
  result: PlainGeometryResult,
  storedPose: Matrix4,
  actualPose: Matrix4,
): PlainGeometryResult {
  if (result.parts.length === 0) return result
  const delta = storedPose.clone().invert().multiply(actualPose)
  if (isIdentityMatrix(delta)) return result
  const parts = result.parts.map((part) => {
    const base = part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : identityMatrix
    return {
      ...part,
      localMatrix: new Float64Array(delta.clone().multiply(base).elements),
    }
  })
  return { ...result, parts, bounds: geometryBounds(parts) }
}

function resolveHostSegment(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): RoofSegmentNode | undefined {
  const segmentId = (node as { roofSegmentId?: string }).roofSegmentId
  const candidate = segmentId ? nodes[segmentId] : undefined
  return candidate?.type === 'roof-segment' ? candidate : undefined
}

function transformParentOf(
  current: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): AnyNode | undefined {
  if (isNativeWindow(current) && current.dormerId) {
    return nodes[current.dormerId] ?? (current.parentId ? nodes[current.parentId] : undefined)
  }
  if (hasNativeTrait(current, 'wallCut') && current.roofSegmentId) {
    return nodes[current.roofSegmentId]
  }
  if (current.type === 'downspout') {
    const { gutterId } = downspoutMount(current)
    const gutter = gutterId ? nodes[gutterId] : undefined
    const segId =
      gutter && 'roofSegmentId' in gutter && typeof gutter.roofSegmentId === 'string'
        ? gutter.roofSegmentId
        : undefined
    return (
      (segId ? nodes[segId] : undefined) ?? (current.parentId ? nodes[current.parentId] : undefined)
    )
  }
  if (
    'roofSegmentId' in current &&
    typeof current.roofSegmentId === 'string' &&
    current.roofSegmentId
  ) {
    return nodes[current.roofSegmentId] ?? (current.parentId ? nodes[current.parentId] : undefined)
  }
  return current.parentId ? nodes[current.parentId] : undefined
}

/** The host owns this registry; registering a node pack does not mutate a global singleton. */
export function registerPlainGeometryBuilders(registry: PlainGeometryRegistry): () => void {
  const removers: (() => void)[] = []
  try {
    removers.push(registry.register('element', buildPlainElementGeometry))
    for (const id of ELEMENT_RECIPE_IDS) {
      removers.push(
        registry.register<{
          type: string
          params: ElementLike['params']
          contracts?: ElementContracts
        }>(id, (input) => ({
          ...buildElementRecipe(id, 1, input.node.params, input.detail, input.node.contracts),
          depsVersion: input.depsVersion,
          previewGeneration: input.previewGeneration,
        })),
      )
    }
    removers.push(registry.register('roof', buildPlainRoofGeometry))
    removers.push(registry.register('roof-segment', buildPlainRoofSegmentGeometry))
    removers.push(registry.register('door', buildPlainDoorGeometry))
    removers.push(registry.register('window', buildPlainWindowGeometry))
    removers.push(registry.register('column', buildPlainColumnGeometry))
    removers.push(registry.register('ceiling', buildPlainCeilingGeometry))
    removers.push(registry.register('slab', buildPlainSlabGeometry))
    removers.push(registry.register('wall', buildPlainWallGeometry))
    removers.push(registry.register('stair', buildPlainStairGeometry))
    removers.push(registry.register('stair-segment', buildPlainStairSegmentGeometry))
    removers.push(registry.register('procedural-item', buildPlainProceduralGeometry))
    removers.push(registry.register('beam', buildPlainBeamGeometry))
    removers.push(registry.register('solar-panel', buildPlainSolarPanelGeometry))
    const vents = {
      'box-vent': buildPlainBoxVentGeometry,
      'eyebrow-vent': buildPlainEyebrowVentGeometry,
      'ridge-vent': buildPlainRidgeVentGeometry,
      'turbine-vent': buildPlainTurbineVentGeometry,
    }
    removers.push(
      registry.register<RoofVentNode>('roof-vent', (input) => {
        const builder = vents[input.node.shapeSource.recipeId] as PlainGeometryBuilder<RoofVentNode>
        return builder(input)
      }),
    )
    removers.push(registry.register('chimney', buildPlainChimneyGeometry))
    removers.push(registry.register('cupola', buildPlainCupolaGeometry))
    removers.push(registry.register('gutter', buildPlainGutterGeometry))
    removers.push(registry.register('downspout', buildPlainDownspoutGeometry))
    removers.push(registry.register('dormer', buildPlainDormerGeometry))
    removers.push(registry.register('fence', buildPlainFenceGeometry))
    removers.push(registry.register('fence-gate', buildPlainFenceFeatureGeometry))
    removers.push(registry.register('fence-opening', buildPlainFenceFeatureGeometry))
    removers.push(registry.register('pipe-segment', buildPlainPipeSegmentGeometry))
    removers.push(registry.register('pipe-fitting', buildPlainPipeFittingGeometry))
    removers.push(registry.register('pipe-trap', buildPlainPipeTrapGeometry))
    removers.push(registry.register('duct-segment', buildPlainDuctSegmentGeometry))
    removers.push(registry.register('duct-fitting', buildPlainDuctFittingGeometry))
    removers.push(registry.register('duct-terminal', buildPlainDuctTerminalGeometry))
    removers.push(registry.register('hvac-equipment', buildPlainHvacEquipmentGeometry))
    removers.push(registry.register('lineset', buildPlainLinesetGeometry))
    removers.push(registry.register('liquid-line', buildPlainLiquidLineGeometry))
    removers.push(registry.register('cabinet', buildPlainCabinetGeometry))
    removers.push(registry.register('shelf', buildPlainShelfGeometry))
    removers.push(registry.register('block', buildPlainBlockGeometry))
    removers.push(registry.register('imported-mesh', buildPlainImportedMeshGeometry))
    removers.push(registry.register('cabinet-module', buildPlainCabinetGeometry))
    removers.push(registry.register('elevator', buildPlainElevatorGeometry))
    removers.push(registry.register('skylight', buildPlainSkylightGeometry))
    removers.push(registry.register('rock', buildPlainRockGeometry))
    removers.push(registry.register('hedge', buildPlainHedgeGeometry))
    removers.push(registry.register('lawn', buildPlainLawnGeometry))
    removers.push(registry.register('planting', buildPlainPlantingGeometry))
    removers.push(registry.register('tree', buildPlainTreeGeometry))
    removers.push(registry.register('lean-to-extension', buildPlainLeanToExtensionGeometry))
  } catch (error) {
    for (const remove of removers.reverse()) remove()
    throw error
  }
  return () => {
    for (const remove of removers.reverse()) remove()
  }
}

/** A headless export provider, with the same dependency slice as the live viewer. */
export function createBuiltinGeometryBuilder(
  nodes: Readonly<Record<string, AnyNode>>,
  scriptGeometry: ReadonlyMap<string, PlainGeometryResult> = new Map(),
  visualLevel?: (node: AnyNode) => VisualLevel,
) {
  const registry = createPlainGeometryRegistry()
  registerPlainGeometryBuilders(registry)
  const childrenByParent = new Map<string, AnyNode[]>()
  const openingsByHost = new Map<string, AnyNode[]>()
  let hasLeanTo = false
  for (const node of Object.values(nodes)) {
    if (node.type === 'lean-to-extension') hasLeanTo = true
    if (isGeneralElement(node) && node.hostedBy) {
      const children = openingsByHost.get(node.hostedBy.hostId) ?? []
      children.push(node)
      openingsByHost.set(node.hostedBy.hostId, children)
    }
    if (!node.parentId) continue
    const children = childrenByParent.get(node.parentId) ?? []
    children.push(node)
    childrenByParent.set(node.parentId, children)
  }
  const effectiveLeanToCache = new Map<string, LeanToExtensionNode>()
  const applyLeanToAncestorPose = (
    node: AnyNode,
    result: PlainGeometryResult,
  ): PlainGeometryResult => {
    if (!hasLeanTo || result.parts.length === 0) return result
    const chain = new Matrix4()
    let current: AnyNode | undefined = node
    let leanTo: LeanToExtensionNode | undefined
    for (let guard = 0; current && guard < 64; guard += 1) {
      if (current.type === 'lean-to-extension') {
        leanTo = current as LeanToExtensionNode
        break
      }
      if (
        current.type === 'level' ||
        current.type === 'building' ||
        current.type === 'site' ||
        isNativeWall(current)
      ) {
        return result
      }
      chain.premultiply(storedNodePoseMatrix(current))
      current = transformParentOf(current, nodes)
    }
    if (!leanTo) return result
    let effectiveLeanTo = effectiveLeanToCache.get(leanTo.id)
    if (!effectiveLeanTo) {
      effectiveLeanTo = resolveEffectiveLeanTo(leanTo, nodes as Record<AnyNodeId, AnyNode>)
      effectiveLeanToCache.set(leanTo.id, effectiveLeanTo)
    }
    const parent = leanTo.parentId ? nodes[leanTo.parentId] : undefined
    const storedPose = storedNodePoseMatrix(leanTo).multiply(chain)
    const actualPose = leanToParentLocalPoseMatrix(effectiveLeanTo, parent).multiply(chain)
    return applyPoseCorrection(result, storedPose, actualPose)
  }
  const buildNode = (node: AnyNode, individualParts = false): PlainGeometryResult | undefined => {
    if (isScriptedNode(node)) {
      const { artifact, manifest } = node.source
      const tier =
        node.type === 'item' &&
        !node.asset.interactive &&
        !manifest.animations.length &&
        !manifest.lights.length &&
        !manifest.cutout &&
        !manifest.collider
          ? visualLevel?.(node)
          : 0
      const hash = tier && manifest.lods ? visualArtifact(manifest.lods, artifact, tier) : artifact
      if (hash === null)
        return {
          parts: [],
          materialSlots: [],
          bounds: geometryBounds([]),
          geometryHash: artifact + '-culled',
          detail: 'low',
          depsVersion: 'visual',
        }
      const result = scriptGeometry.get(hash) ?? scriptGeometry.get(artifact)
      if (!result) return undefined
      if (node.type !== 'item') return result
      const asset = new Matrix4().compose(
        new Vector3(...(node.asset.offset ?? [0, 0, 0])),
        new Quaternion().setFromEuler(new Euler(...(node.asset.rotation ?? [0, 0, 0]))),
        new Vector3(...(node.asset.scale ?? [1, 1, 1])),
      )
      const parts = result.parts.map((part) => ({
        ...part,
        localMatrix: new Float64Array(
          asset
            .clone()
            .multiply(new Matrix4().fromArray(part.localMatrix ?? new Matrix4().elements)).elements,
        ),
      }))
      return { ...result, parts, bounds: geometryBounds(parts) }
    }
    if (visualLevel && node.type === 'procedural-item') {
      const item = node as unknown as ProceduralItemNode
      const tier =
        item.recipe.parts.some((part) => part.light) || item.recipe.joints?.length
          ? 0
          : visualLevel(node)
      return buildPlainProceduralGeometry({
        node: item,
        tier,
        detail: 'high',
        depsVersion: 'visual',
        deps: {},
      })
    }
    // The parent shell already contains these segments; independent/painted ones draw separately.
    if (
      !individualParts &&
      node.type === 'roof-segment' &&
      node.parentId &&
      isNativeRoof(nodes[node.parentId]) &&
      !drawsApartFromRoof(node)
    )
      return undefined

    const builder = registry.get(isGeneralElement(node) ? 'element' : node.type)
    if (!builder) return undefined

    if (isGeneralElement(node))
      return builder({
        node,
        deps: resolveRecipeDependencies(node, {
          resolve: (id) => nodes[id] as never,
          hosted: (id) => openingsByHost.get(id) ?? [],
        }) as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })

    if (isNativeDoor(node)) {
      const deps = resolveDoorGeometryDependenciesForNodes(node as DoorNode, nodes)
      return builder({
        node,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (isNativeWindow(node)) {
      const deps = resolveWindowGeometryDependenciesForNodes(node as WindowNode, nodes)
      return builder({
        node,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (node.type === 'ceiling') {
      const deps = resolveCeilingGeometryDependenciesForNodes(node as CeilingNode, nodes)
      return builder({
        node,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (isNativeSlab(node)) {
      return builder({
        node: node as SlabNode,
        deps: { nodes } as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (isNativeWall(node)) {
      const deps = resolveWallGeometryDependenciesForNodes(node as WallNode, nodes)
      return builder({
        node: node as WallNode,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (isNativeBeam(node)) {
      const top = beamTopElevation(nodes as Record<AnyNodeId, AnyNode>, node)
      return builder({ node, deps: { top }, detail: 'high', depsVersion: 'export' })
    }

    if (node.type === 'fence') {
      const deps = resolveFenceGeometryDependenciesForNodes(node as FenceNode, nodes, 'body')
      return builder({ node, deps, detail: 'high', depsVersion: 'export' })
    }

    if (node.type === 'fence-gate' || node.type === 'fence-opening') {
      const deps = resolveFenceFeatureGeometryDependenciesForNodes(node as FenceFeatureNode, nodes)
      return builder({ node, deps, detail: 'high', depsVersion: 'export' })
    }

    if (node.type === 'solar-panel') {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const result = builder({
        node,
        deps: { segment: segment as unknown as JsonValue },
        detail: 'high',
        depsVersion: 'export',
      })
      return applyPoseCorrection(
        result,
        storedNodePoseMatrix(node),
        solarPanelSegmentLocalPose(node as SolarPanelNode, segment).matrix,
      )
    }

    if ((node.type === 'roof-vent' && !isRidgeVent(node)) || node.type === 'cupola') {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const result = builder({
        node,
        deps: { segment: segment as unknown as JsonValue },
        detail: 'high',
        depsVersion: 'export',
      })
      const placed = node as CupolaNode
      return applyPoseCorrection(
        result,
        storedNodePoseMatrix(node),
        slopeSeatedSegmentLocalPose(placed.position, placed.rotation, segment).matrix,
      )
    }

    if (isRidgeVent(node)) {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const parentRoof =
        segment.parentId && isNativeRoof(nodes[segment.parentId])
          ? nodes[segment.parentId]
          : undefined
      const result = builder({
        node,
        deps: {
          segment: segment as unknown as JsonValue,
          ...(parentRoof ? { parentRoof: parentRoof as unknown as JsonValue } : {}),
        },
        detail: 'high',
        depsVersion: 'export',
      })
      return applyPoseCorrection(
        result,
        storedNodePoseMatrix(node),
        ridgeVentSegmentLocalPose(node as RidgeVentNode, segment).matrix,
      )
    }

    if (node.type === 'chimney') {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const result = builder({
        node,
        deps: { segment: segment as unknown as JsonValue },
        detail: 'high',
        depsVersion: 'export',
      })
      return applyPoseCorrection(
        result,
        storedNodePoseMatrix(node),
        chimneySegmentLocalPose(node as ChimneyNode).matrix,
      )
    }

    if (node.type === 'gutter') {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const deps = resolveGutterDependencies(node as GutterNode, nodes)
      const result = builder({ node, deps, detail: 'high', depsVersion: 'export' })
      return applyPoseCorrection(
        result,
        storedNodePoseMatrix(node),
        gutterSegmentLocalPose(node as GutterNode, segment, deps.sharedEaveY).matrix,
      )
    }

    if (node.type === 'downspout') {
      const deps = resolveDownspoutDependencies(node as DownspoutNode, nodes)
      const segment = deps.segment as RoofSegmentNode | undefined
      const gutter = deps.gutter as GutterNode | undefined
      const outlet = deps.outlet
      if (!(segment && gutter && outlet)) return undefined
      const result = builder({ node, deps, detail: 'high', depsVersion: 'export' })
      return applyPoseCorrection(
        result,
        identityMatrix,
        downspoutSegmentLocalPose(gutter, segment, outlet, deps.sharedEaveY).matrix,
      )
    }

    if (node.type === 'dormer') {
      const segment = resolveHostSegment(node, nodes)
      if (!segment) return undefined
      const windows = (childrenByParent.get(node.id) ?? []).filter((child): child is WindowNode =>
        isNativeWindow(child),
      )
      return builder({
        node: node as DormerNode,
        deps: {
          segment: segment as unknown as JsonValue,
          windows: windows as unknown as readonly JsonValue[],
          hosts: dormerHostInputs(nodes, segment.id) as unknown as readonly JsonValue[],
        },
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (node.type === 'skylight') {
      const segment = resolveHostSegment(node, nodes)
      const result = builder({
        node: node as SkylightNode,
        deps: segment ? { segment: segment as unknown as JsonValue } : {},
        detail: 'high',
        depsVersion: 'export',
      })
      return segment
        ? applyPoseCorrection(
            result,
            storedNodePoseMatrix(node),
            skylightSegmentLocalPose(node as SkylightNode, segment).matrix,
          )
        : result
    }

    if (node.type === 'elevator') {
      const deps = resolveElevatorGeometryDependenciesForNodes(node as ElevatorNode, nodes)
      return builder({
        node: node as ElevatorNode,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    if (node.type === 'rock') {
      const deps = resolveRockGeometryDependenciesForNodes(node as RockNode, nodes)
      return builder({
        node: node as RockNode,
        deps: deps as unknown as JsonValue,
        detail: 'low',
        depsVersion: 'export',
      })
    }

    if (node.type === 'hedge') {
      const deps = resolveHedgeGeometryDependenciesForNodes(node as HedgeNode, nodes)
      return builder({
        node: node as HedgeNode,
        deps: deps as unknown as JsonValue,
        detail: 'low',
        depsVersion: 'export',
      })
    }

    if (node.type === 'lawn') {
      const deps = resolveLawnGeometryDependenciesForNodes(node as LawnNode, nodes)
      return builder({
        node: node as LawnNode,
        deps: deps as unknown as JsonValue,
        detail: 'low',
        depsVersion: 'export',
      })
    }

    if (node.type === 'planting') {
      const deps = resolvePlantingGeometryDependenciesForNodes(node as PlantingNode, nodes)
      return builder({
        node: node as PlantingNode,
        deps: deps as unknown as JsonValue,
        detail: 'low',
        depsVersion: 'export',
      })
    }

    if (node.type === 'tree') {
      const deps = resolveTreeGeometryDependenciesForNodes(node as TreeNode, nodes)
      return builder({
        node: node as TreeNode,
        deps: deps as unknown as JsonValue,
        detail: 'low',
        depsVersion: 'export',
      })
    }

    if (node.type === 'lean-to-extension') {
      const deps = resolveLeanToGeometryDependenciesForNodes(node as LeanToExtensionNode, nodes)
      const effectiveLeanTo =
        (deps.effectiveLeanTo as unknown as LeanToExtensionNode | undefined) ??
        (node as LeanToExtensionNode)
      effectiveLeanToCache.set(node.id, effectiveLeanTo)
      return builder({
        node: node as LeanToExtensionNode,
        deps: deps as unknown as JsonValue,
        detail: 'high',
        depsVersion: 'export',
      })
    }

    const ctx: GeometryContext = {
      resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
      parent: node.parentId ? (nodes[node.parentId] ?? null) : null,
      children: childrenByParent.get(node.id) ?? [],
      siblings: (node.parentId ? (childrenByParent.get(node.parentId) ?? []) : []).filter(
        (sibling) => sibling.id !== node.id && sibling.type === node.type,
      ),
      sceneNodes: nodes as Record<AnyNodeId, AnyNode>,
    }
    const deps =
      isNativeStair(node) || node.type === 'stair-segment'
        ? { nodes: nodes as never }
        : isNativeRoof(node) || node.type === 'roof-segment'
          ? resolveRoofGeometryDependencies(node, ctx)
          : resolveRecipeDependencies(node, ctx)
    return builder({ node, deps, detail: 'high', depsVersion: 'export' })
  }
  return (node: AnyNode, options?: { individualParts?: boolean }) => {
    const result = buildNode(node, options?.individualParts)
    return result ? applyLeanToAncestorPose(node, result) : undefined
  }
}
