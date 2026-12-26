import {
  type AnyNode,
  getWallEffectiveHeightForNodes,
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
  type RoofNode,
  type RoofSegmentNode,
  resolveLevelId,
  type SlabNode,
  spatialGridManager,
  type WallNode,
} from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import * as THREE from 'three'
import { buildPrintableRoofSegmentSolids } from './print-roof-solids'
import {
  compilePrintShellBaseline,
  type PrintShellCompileDiagnostic,
  type PrintShellCompileResult,
} from './print-shell-compiler-baseline'
import { buildPrintableSlabSolids } from './print-slab-solids'
import { buildPrintableWallSolids } from './print-wall-solids'

export type SemanticPrintCompileOptions = {
  wallSolids?: boolean
}

export type SemanticPrintSourceResult =
  | {
      status: 'ready'
      scene: THREE.Object3D
      diagnostics: []
      dispose: () => void
    }
  | {
      status: 'blocked'
      scene: null
      inputMeshCount: number
      sourceNodeIds: string[]
      diagnostics: PrintShellCompileDiagnostic[]
      dispose: () => void
    }

function meshCount(root: THREE.Object3D): number {
  let count = 0
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    const position = mesh.isMesh ? mesh.geometry?.getAttribute('position') : null
    if (position && position.count > 0) count += 1
  })
  return count
}

function replaceChild(parent: THREE.Object3D, target: THREE.Object3D, replacement: THREE.Object3D) {
  const targetIndex = parent.children.indexOf(target)
  parent.remove(target)
  parent.add(replacement)
  const appendedIndex = parent.children.indexOf(replacement)
  parent.children.splice(appendedIndex, 1)
  parent.children.splice(targetIndex, 0, replacement)
}

function copyPreparedTransform(
  source: THREE.Object3D,
  target: THREE.Object3D,
  printSource: 'canonical-roof' | 'canonical-slab' | 'canonical-wall',
) {
  target.name = source.name
  target.position.copy(source.position)
  target.quaternion.copy(source.quaternion)
  target.scale.copy(source.scale)
  target.matrix.copy(source.matrix)
  target.matrixAutoUpdate = source.matrixAutoUpdate
  target.visible = source.visible
  target.layers.mask = source.layers.mask
  target.userData = { ...source.userData, printSource }
}

function disposeGenerated(root: THREE.Object3D) {
  disposeObject3DResources(root)
}

function exportedIdentityIds(root: THREE.Object3D): Set<string> {
  const ids = new Set<string>()
  root.traverse((object) => {
    if (typeof object.userData.pascalId === 'string') ids.add(object.userData.pascalId)
  })
  return ids
}

function ownedLocalYBounds(root: THREE.Object3D): { min: number; max: number } | null {
  root.updateMatrixWorld(true)
  const inverseRoot = root.matrixWorld.clone().invert()
  const point = new THREE.Vector3()
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY

  const visit = (object: THREE.Object3D) => {
    if (
      object !== root &&
      typeof object.userData.pascalId === 'string' &&
      object.userData.pascalId !== root.userData.pascalId
    ) {
      return
    }
    const mesh = object as THREE.Mesh
    const position = mesh.isMesh ? mesh.geometry.getAttribute('position') : null
    if (position) {
      const toRoot = inverseRoot.clone().multiply(object.matrixWorld)
      for (let index = 0; index < position.count; index += 1) {
        point.fromBufferAttribute(position, index).applyMatrix4(toRoot)
        min = Math.min(min, point.y)
        max = Math.max(max, point.y)
      }
    }
    for (const child of object.children) visit(child)
  }
  visit(root)
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null
}

function preparedWallHeight(
  node: WallNode,
  object: THREE.Object3D,
  nodes: Record<string, AnyNode>,
):
  | { height: number; diagnostic: null }
  | { height: null; diagnostic: PrintShellCompileDiagnostic } {
  const levelId = resolveLevelId(node, nodes)
  const support = spatialGridManager.getSlabSupportForWall(
    levelId,
    node.start,
    node.end,
    node.curveOffset ?? 0,
    node.thickness,
    node.supportSlabId ?? null,
    undefined,
    node.supportOffset,
    node.justification,
  )
  const hasDisplacedBase =
    Math.abs(support.baseElevation - support.elevation) > 1e-5 ||
    support.baseSegments.some((segment) => Math.abs(segment.elevation - support.elevation) > 1e-5)
  const bounds = ownedLocalYBounds(object)
  if (hasDisplacedBase || (bounds && bounds.max > 1e-7 && Math.abs(bounds.min) > 1e-5)) {
    return {
      height: null,
      diagnostic: {
        severity: 'error',
        code: 'unsupported_wall_print_base',
        message: `Wall ${node.id} has a stepped or displaced local base that does not yet have a canonical printable solid.`,
        nodeIds: [node.id],
      },
    }
  }
  if (Math.abs(node.endHeightOffset ?? 0) > 1e-5) {
    return {
      height: null,
      diagnostic: {
        severity: 'error',
        code: 'unsupported_wall_print_slope',
        message: `Wall ${node.id} has a sloped top that does not yet have a canonical printable solid.`,
        nodeIds: [node.id],
      },
    }
  }

  const height = getWallEffectiveHeightForNodes(node, nodes, 0)
  if (!Number.isFinite(height) || height <= 1e-7) {
    return {
      height: null,
      diagnostic: {
        severity: 'error',
        code: 'invalid_wall_print_dimensions',
        message: `Wall ${node.id} has no finite semantic height for print compilation.`,
        nodeIds: [node.id],
      },
    }
  }
  return { height, diagnostic: null }
}

export function prepareSemanticPrintShellSource(
  source: THREE.Object3D,
  nodes: Record<string, AnyNode>,
  options: SemanticPrintCompileOptions = {},
): SemanticPrintSourceResult {
  const scene = new THREE.Group()
  scene.name = 'semantic-print-source'
  scene.add(source.clone(true))

  const includedNodeIds = exportedIdentityIds(scene)
  const roofContainerTargets: { node: RoofNode; object: THREE.Object3D }[] = []
  const roofTargets: { node: RoofSegmentNode; object: THREE.Object3D }[] = []
  const slabTargets: { node: SlabNode; object: THREE.Object3D }[] = []
  const wallTargets: { node: WallNode; object: THREE.Object3D }[] = []

  const collectTargets = (object: THREE.Object3D) => {
    const id = object.userData.pascalId
    const node = typeof id === 'string' ? nodes[id] : undefined
    if (isNativeRoof(node)) {
      const hasRoofSegmentChild = node.children.some((childId) =>
        isNativeRoofSegment(nodes[childId]),
      )
      if (hasRoofSegmentChild) {
        roofContainerTargets.push({ node, object })
        return
      }
    }
    if (isNativeRoofSegment(node)) {
      roofTargets.push({ node, object })
      return
    }
    if (isNativeSlab(node)) {
      slabTargets.push({ node, object })
      return
    }
    if (options.wallSolids && isNativeWall(node)) {
      wallTargets.push({ node, object })
      return
    }
    for (const child of object.children) collectTargets(child)
  }
  collectTargets(scene)

  const diagnostics: PrintShellCompileDiagnostic[] = []
  const replacements: { target: THREE.Object3D; replacement: THREE.Group }[] = []
  for (const { node, object } of roofContainerTargets) {
    const container = new THREE.Group()
    let blocked = false
    for (const childId of node.children) {
      const child = nodes[childId]
      if (!isNativeRoofSegment(child) || child.visible === false) continue
      const result = buildPrintableRoofSegmentSolids(child, nodes)
      if (result.status === 'blocked') {
        diagnostics.push(...result.diagnostics)
        blocked = true
        continue
      }
      container.add(result.object)
    }
    if (blocked) {
      disposeGenerated(container)
      continue
    }
    copyPreparedTransform(object, container, 'canonical-roof')
    replacements.push({ target: object, replacement: container })
  }
  for (const { node, object } of roofTargets) {
    const result = buildPrintableRoofSegmentSolids(node, nodes)
    if (result.status === 'blocked') {
      diagnostics.push(...result.diagnostics)
      continue
    }
    copyPreparedTransform(object, result.object, 'canonical-roof')
    replacements.push({ target: object, replacement: result.object })
  }
  for (const { node, object } of slabTargets) {
    const result = buildPrintableSlabSolids(node, nodes)
    if (result.status === 'blocked') {
      diagnostics.push(...result.diagnostics)
      continue
    }
    copyPreparedTransform(object, result.object, 'canonical-slab')
    replacements.push({ target: object, replacement: result.object })
  }
  for (const { node, object } of wallTargets) {
    const prepared = preparedWallHeight(node, object, nodes)
    if (prepared.diagnostic) {
      diagnostics.push(prepared.diagnostic)
      continue
    }
    const result = buildPrintableWallSolids(
      node,
      { effectiveHeight: prepared.height, includedNodeIds },
      nodes,
    )
    if (result.status === 'blocked') {
      diagnostics.push(...result.diagnostics)
      continue
    }
    copyPreparedTransform(object, result.object, 'canonical-wall')
    replacements.push({ target: object, replacement: result.object })
  }

  if (diagnostics.length > 0) {
    for (const { replacement } of replacements) disposeGenerated(replacement)
    return {
      status: 'blocked',
      scene: null,
      inputMeshCount: meshCount(scene),
      sourceNodeIds: Array.from(
        new Set(diagnostics.flatMap((diagnostic) => diagnostic.nodeIds)),
      ).sort(),
      diagnostics,
      dispose: () => {},
    }
  }

  for (const { target, replacement } of replacements) {
    if (target.parent) replaceChild(target.parent, target, replacement)
  }

  let disposed = false
  return {
    status: 'ready',
    scene,
    diagnostics: [],
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const { replacement } of replacements) disposeGenerated(replacement)
    },
  }
}

/**
 * Compiles a semantic structural source instead of trusting display aggregates.
 * Roof segments are replaced as complete identity subtrees so their hosted
 * display CSG and accessory meshes cannot leak into the manufacturing shell.
 */
export function compileSemanticPrintShell(
  source: THREE.Object3D,
  nodes: Record<string, AnyNode>,
  options: SemanticPrintCompileOptions = {},
): PrintShellCompileResult {
  const prepared = prepareSemanticPrintShellSource(source, nodes, options)
  if (prepared.status === 'blocked') {
    return {
      backend: 'pascal-three-bvh-csg',
      status: 'blocked',
      scene: null,
      inputMeshCount: prepared.inputMeshCount,
      sourceNodeIds: prepared.sourceNodeIds,
      diagnostics: prepared.diagnostics,
    }
  }

  try {
    return compilePrintShellBaseline(prepared.scene)
  } finally {
    prepared.dispose()
  }
}
