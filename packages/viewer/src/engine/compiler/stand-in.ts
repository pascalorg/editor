import { Box3, type BufferGeometry, Group, Matrix4, type Object3D } from 'three'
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
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      if (!geometry.boundingBox) return
      target.union(_geometryBounds.copy(geometry.boundingBox).applyMatrix4(visited.matrixWorld))
    },
    (standIn) =>
      standIn.compiler.forEachSource(standIn.nodeId, (source) => target.union(source.bounds)),
  )
  return target
}

/** A semantic frame with source meshes materialized only when a consumer asks for them. */
export class CompilerStandIn extends Group {
  private materializing = false

  constructor(
    readonly compiler: RenderCompiler,
    readonly nodeId: string,
    readonly nodeType: string,
  ) {
    super()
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
      if (this.parent) this.matrix.premultiply(new Matrix4().copy(this.parent.matrixWorld).invert())
    }
    this.matrixWorldNeedsUpdate = true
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
    this.materialize()
    super.updateWorldMatrix(parents, children, force)
  }

  release(): void {
    const { registry } = this.compiler
    if (registry?.nodes.get(this.nodeId) === this) {
      registry.nodes.delete(this.nodeId)
      registry.byType[this.nodeType]!.delete(this.nodeId)
    }
    for (const child of [...this.children]) {
      child.visible = false
      child.removeFromParent()
    }
    this.removeFromParent()
  }
}
