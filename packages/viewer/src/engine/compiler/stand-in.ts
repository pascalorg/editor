import {
  Box3,
  type BufferGeometry,
  Group,
  type InstancedMesh,
  type Intersection,
  Matrix4,
  type Object3D,
  type Raycaster,
} from 'three'
import { BATCHED_LAYER } from '../../lib/layers'
import { SCENE_VISIBILITY_CHANGED } from '../../lib/scene-visibility'
import type { RenderCompiler } from './render-compiler'

/**
 * `traverse` for scene-wide scans: a stand-in is read through its compiled parts (see
 * `RenderCompiler.forEachSource`) instead of materializing a proxy per part; proxies are skipped.
 */
export function traverseCompiled(
  root: Object3D,
  visit: (object: Object3D) => void,
  visitStandIn: (standIn: CompilerStandIn) => void,
): void {
  if (root instanceof CompilerStandIn) visitStandIn(root)
  else if (root.userData.compilerProxy) return
  else visit(root)
  for (const child of root.children) traverseCompiled(child, visit, visitStandIn)
}

/** Read geometry in its own coordinates, including detached and instanced parts. */
export function visitGeometry(
  root: Object3D,
  visit: (geometry: BufferGeometry, world: Matrix4, visible: boolean) => void,
) {
  traverseCompiled(
    root,
    (object) => {
      const geometry = (object as Object3D & { geometry?: BufferGeometry }).geometry
      if (geometry) visit(geometry, object.matrixWorld, object.visible)
    },
    (frame) =>
      frame.compiler.forEachGeometry(frame.nodeId, (geometry, world) =>
        visit(geometry, world, frame.visible),
      ),
  )
}

const _geometryBounds = new Box3()

/**
 * `Box3.setFromObject` for scene-wide measurements: every stand-in in the subtree (the root or a
 * descendant, as under a building's group) is measured through its compiled parts (the same boxes
 * its proxies would give) instead of materializing a proxy per part.
 */
export function worldBounds(object: Object3D, target = new Box3()): Box3 {
  target.makeEmpty()
  traverseCompiled(
    object,
    (visited) => {
      // As `Box3.expandByObject`: each object's world matrix from its parent's, never recursing.
      visited.updateWorldMatrix(false, false)
      const geometry = (visited as Object3D & { geometry?: BufferGeometry }).geometry
      if (!geometry) return
      // An instanced mesh spans its instances, not the one shape they share.
      const instanced = visited as InstancedMesh
      if (instanced.isInstancedMesh) {
        if (!instanced.boundingBox) instanced.computeBoundingBox()
        target.union(_geometryBounds.copy(instanced.boundingBox!).applyMatrix4(visited.matrixWorld))
        return
      }
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      if (!geometry.boundingBox) return
      target.union(_geometryBounds.copy(geometry.boundingBox).applyMatrix4(visited.matrixWorld))
    },
    (standIn) =>
      standIn.compiler.forEachSource(standIn.nodeId, (source) => target.union(source.bounds)),
  )
  return target
}

// Interaction meshes stay detached. Only explicit subtree consumers (e.g. export)
// populate the semantic frame's children.
export const compiledSource = new WeakMap<Object3D, CompilerStandIn>()

export function refreshCompiledSource(object: Object3D) {
  const frame = compiledSource.get(object)
  if (!frame) return
  const slot = frame.compiler.identity.slots.get(object.userData.compilerKey)
  if (slot?.proxy === object) frame.compiler.proxy(slot)
}

export function outlineParent(object: Object3D): Object3D | null {
  const frame = object instanceof CompilerStandIn ? object : compiledSource.get(object)
  if (!frame) return object.parent
  if (frame.compiler.standIns.get(frame.nodeId) !== frame) return null
  if (object !== frame) {
    const slot = frame.compiler.identity.slots.get(object.userData.compilerKey)
    if (slot?.proxy !== object) return null
    return frame
  }
  return frame.compiler.root
}

/** A semantic frame with source meshes materialized only when a consumer asks for them. */
export class CompilerStandIn extends Group {
  private materializing = false
  private shown = true

  /** Authored visibility and presentation masks are published without writing back an override. */
  syncVisibility(visible: boolean) {
    this.shown = visible
  }
  // Populated only for parts requested by pick, outline or export.
  sources?: Set<Object3D>

  constructor(
    readonly compiler: RenderCompiler,
    readonly nodeId: string,
    readonly nodeType: string,
  ) {
    super()
    // Registry consumers hide individual nodes even when their geometry shares a draw.
    Object.defineProperty(this, 'visible', {
      enumerable: true,
      configurable: true,
      get: () => this.shown,
      set: (visible: boolean) => {
        if (compiler.standIns.get(nodeId) === this)
          compiler.setVisibility('node', nodeId, { visible })
        else this.shown = visible
      },
    })
    this.name = nodeId
    this.userData = { nodeId, compilerStandIn: true }
    this.matrixAutoUpdate = false
    Object.assign(this, {
      [SCENE_VISIBILITY_CHANGED]: () =>
        compiler.setVisibility('node', nodeId, { mask: this.layers.mask }),
    })
    this.register()
  }

  register(): void {
    const { registry } = this.compiler
    if (!registry) return
    const { nodeId, nodeType } = this
    const previous = registry.nodes.get(nodeId)
    if (previous && previous !== this) previous.visible = false
    registry.nodes.set(nodeId, this)
    registry.byType[nodeType]!.add(nodeId)
  }

  override updateMatrix(): void {
    this.matrix.compose(this.position, this.quaternion, this.scale)
    const parent = this.compiler.registry?.nodes.get(this.userData.parentId)
    if (parent) {
      parent.updateWorldMatrix(true, false)
      this.matrix.premultiply(parent.matrixWorld)
      this.matrix.premultiply(
        new Matrix4().copy((this.parent ?? this.compiler.root).matrixWorld).invert(),
      )
    }
    this.matrixWorldNeedsUpdate = true
  }

  override raycast(raycaster: Raycaster, hits: Intersection[]) {
    if (this.compiler.standIns.get(this.nodeId) === this)
      this.compiler.raycastNode(this.nodeId, raycaster, hits)
    // Three must not visit the same parts a second time after an export.
    return false
  }

  materialize(): void {
    if (this.materializing) return
    this.materializing = true
    try {
      for (const key of this.compiler.identity.nodes.get(this.nodeId) ?? []) {
        const slot = this.compiler.identity.slots.get(key)!
        const proxy = this.compiler.proxy(slot)
        if (proxy.parent !== this) this.add(proxy)
        proxy.layers.set(BATCHED_LAYER)
      }
    } finally {
      this.materializing = false
    }
  }

  override traverse(callback: (object: Object3D) => void): void {
    this.materialize()
    super.traverse(callback)
  }

  override updateWorldMatrix(parents: boolean, children: boolean, force = false): void {
    if (this.parent) {
      super.updateWorldMatrix(parents, children, force)
      return
    }
    if (parents) this.compiler.root.updateWorldMatrix(true, false, force)
    this.matrixWorld.multiplyMatrices(this.compiler.root.matrixWorld, this.matrix)
    this.matrixWorldNeedsUpdate = false
    if (children) for (const child of this.children) child.updateWorldMatrix(false, true, force)
  }

  release(): void {
    const { registry } = this.compiler
    if (registry?.nodes.get(this.nodeId) === this) {
      registry.nodes.delete(this.nodeId)
      registry.byType[this.nodeType]!.delete(this.nodeId)
    }
    for (const source of this.sources ?? []) source.visible = false
    this.sources?.clear()
    for (const child of [...this.children]) {
      child.visible = false
      child.removeFromParent()
    }
    this.removeFromParent()
  }
}
