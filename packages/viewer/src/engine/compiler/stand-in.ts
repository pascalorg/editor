import { Box3, Group, Matrix4, type Object3D } from 'three'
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

/**
 * `Box3.setFromObject` for scene-wide measurements: a stand-in is measured through its compiled
 * parts (the same boxes its proxies would give) instead of materializing a proxy per part.
 */
export function worldBounds(object: Object3D, target = new Box3()): Box3 {
  if (!(object instanceof CompilerStandIn)) return target.setFromObject(object)
  target.makeEmpty()
  object.compiler.forEachSource(object.nodeId, (source) => target.union(source.bounds))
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
