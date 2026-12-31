import type { AnyNode, AnyNodeDefinition, GeometryContext } from '@pascal-app/core'
import { isCutterName } from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { type BufferGeometry, Matrix4, type Mesh, type Object3D } from 'three'
import type { CompilerPrimitive } from '../engine/compiler/types'
import type { DocumentSupport } from './document-support'
import { documentMatrix } from './element-group-transform'
import { groupedGeometryToPlain } from './grouped-plain-geometry'

const assetBuffers = new WeakMap<BufferGeometry, Map<boolean, PlainGeometryResult>>()

export function compiledAssetMatrix(
  node: AnyNode,
  live = false,
  support?: DocumentSupport,
): Matrix4 {
  return documentMatrix(node.id, live, false, live, support)
}

type Asset = NonNullable<AnyNodeDefinition['compiledAsset']>
/** What a placement is made from, next to its own record. */
export type AssetInputs = { node: AnyNode; key: string; storeyId: string; world: number[] }

export function assetTemplateKey(node: AnyNode, asset: Asset, ctx: GeometryContext) {
  return `${node.type}\0${asset.key?.(node, ctx) ?? node.id}`
}
type Template = {
  users: number
  ready: Promise<void>
  parts?: CompilerPrimitive[]
  release?: () => void
}
type Lease = { node: AnyNode; key: string; template: Template; cancel?: () => void }

/** Share one immutable model and one buffer conversion across placements, including concurrent starts. */
export class AssetTemplates {
  private readonly templates = new Map<string, Template>()
  private readonly leases = new Map<string, Lease>()
  private readonly pending = new Set<string>()
  private readonly waiting: Array<() => void> = []
  private decoding = 0
  starts = 0
  failures = 0

  constructor(private readonly support: DocumentSupport) {}

  private async load(
    key: string,
    entry: Template,
    asset: Asset,
    node: AnyNode,
    ctx: GeometryContext,
  ) {
    if (this.decoding >= 8) await new Promise<void>((resume) => this.waiting.push(resume))
    else this.decoding++
    try {
      if (!entry.users) return
      this.starts++
      const loaded = await asset.load(node, ctx)
      if (!loaded) throw new Error('Unsupported static asset')
      try {
        if (!entry.users) return
        entry.parts = compileAssetPrimitives(loaded.root, node, '', new Matrix4())
        if (!entry.parts.length) throw new Error('Asset has no visible meshes')
        entry.release = loaded.release
      } finally {
        if (!entry.release) loaded.release()
      }
    } catch (error) {
      if (this.templates.get(key) === entry) this.templates.delete(key)
      if (entry.users) this.failures++
      throw error
    } finally {
      const resume = this.waiting.shift()
      if (resume) resume()
      else this.decoding--
    }
  }

  /** What a placement is made from, next to its own record. */
  inputs(node: AnyNode, asset: Asset, ctx: GeometryContext, storeyId: string): AssetInputs {
    const world = compiledAssetMatrix(node, false, this.support).elements.slice()
    return { node, key: assetTemplateKey(node, asset, ctx), storeyId, world }
  }

  build(
    node: AnyNode,
    asset: Asset,
    ctx: GeometryContext,
    /** What {@link inputs} tells of the node, and what else its caller made it from. */
    inputs: AssetInputs,
    dependencies: string[],
  ) {
    const { key, storeyId } = inputs
    const previous = this.leases.get(node.id)
    let template = this.templates.get(key)
    if (previous && previous.template !== template) this.release(node.id)
    if (!template) {
      template = { users: 1, ready: Promise.resolve() }
      this.templates.set(key, template)
      template.ready = this.load(key, template, asset, node, ctx)
    } else if (previous?.template !== template) template.users++
    const lease: Lease = { key, template, node }
    this.leases.set(node.id, lease)
    const instantiate = () => {
      if (this.leases.get(node.id) !== lease || !lease.template.parts)
        throw new Error('Cancelled asset placement')
      const world = compiledAssetMatrix(node, false, this.support)
      const scale = asset.scale?.(node)
      const transform = scale ? world.clone().multiply(new Matrix4().makeScale(...scale)) : world
      const primitives = lease.template.parts.map((part) => ({
        ...part,
        key: node.id + part.key.slice(part.key.indexOf('\0')),
        address: node.id,
        nodeId: node.id,
        parentId: node.parentId,
        storeyId,
        nodeVisible: node.visible !== false,
        frame: world,
        cutterScale: scale,
        part: { ...part.part, visible: node.visible !== false },
        matrix: new Matrix4().multiplyMatrices(transform, part.matrix),
      }))
      return { primitives, dependencies, inputs }
    }
    if (template.parts) return instantiate()
    // A slow stale URL must not hold a placement ticket (or a later atomic edit) hostage.
    this.pending.add(node.id)
    return new Promise<ReturnType<typeof instantiate>>((resolve, reject) => {
      lease.cancel = () => reject(new Error('Cancelled asset placement'))
      template.ready.then(() => {
        if (this.leases.get(node.id) !== lease) return
        this.pending.delete(node.id)
        lease.cancel = undefined
        try {
          resolve(instantiate())
        } catch (error) {
          reject(error)
        }
      }, reject)
    })
  }

  cancelPending() {
    for (const id of this.pending) this.release(id)
  }

  cancelStale(
    id: string,
    current: AnyNode | undefined,
    keyFor: (node: AnyNode) => string | undefined,
  ) {
    const lease = this.leases.get(id)
    if (!lease || current === lease.node) return
    if (!current || (!lease.template.parts && keyFor(current) !== lease.key)) this.release(id)
  }

  release(id: string) {
    const lease = this.leases.get(id)
    if (!lease) return
    this.leases.delete(id)
    this.pending.delete(id)
    lease.cancel?.()
    if (--lease.template.users) return
    if (this.templates.get(lease.key) === lease.template) this.templates.delete(lease.key)
    lease.template.release?.()
  }

  clear() {
    for (const id of this.leases.keys()) this.release(id)
  }
}

export function compileAssetPrimitives(
  root: Object3D,
  node: AnyNode,
  storeyId: string,
  world: Matrix4,
): CompilerPrimitive[] {
  const primitives: CompilerPrimitive[] = []
  let meshIndex = 0
  root.updateMatrixWorld(true)
  let hasCutters = false
  root.traverse((object) => {
    if (isCutterName(object.userData.name ?? object.name)) hasCutters = true
  })
  root.traverseVisible((object) => {
    if (isCutterName(object.userData.name ?? object.name)) return
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const slots = materials.map((_, index) => ({ slotId: String(index) }))
    const multiMaterial = Array.isArray(mesh.material)
    let variants = assetBuffers.get(mesh.geometry)
    if (!variants) {
      variants = new Map()
      assetBuffers.set(mesh.geometry, variants)
    }
    let geometry = variants.get(multiMaterial)
    if (!geometry) {
      // Three ignores groups for a scalar material; the compiler must use that same draw range.
      const source = multiMaterial ? mesh.geometry : mesh.geometry.clone()
      if (!multiMaterial) source.clearGroups()
      try {
        geometry = groupedGeometryToPlain(
          source,
          { node, deps: {}, depsVersion: 'asset', detail: 'high' },
          slots,
        )
      } finally {
        if (!multiMaterial) source.dispose()
      }
      variants.set(multiMaterial, geometry)
    }
    for (const part of geometry.parts) {
      const materialIndex = Number(part.materialSlot)
      const authoredSlot = Array.isArray(mesh.userData.slotId)
        ? mesh.userData.slotId[materialIndex]
        : mesh.userData.slotId
      const matrix = new Matrix4().multiplyMatrices(world, mesh.matrixWorld)
      primitives.push({
        key: `${node.id}\0${meshIndex}\0${part.partId}`,
        address: node.id,
        nodeId: node.id,
        parentId: node.parentId,
        nodeType: node.type,
        nodeVisible: node.visible !== false,
        frame: world,
        storeyId,
        part: {
          ...part,
          materialSlot: authoredSlot ?? part.materialSlot,
          metadata: { ...part.metadata, slotId: authoredSlot ?? null },
          castShadow: mesh.castShadow,
          receiveShadow: mesh.receiveShadow,
          visible: node.visible !== false,
          renderOrder: mesh.renderOrder,
        },
        geometryHash: part.bufferHash!,
        material: materials[materialIndex]!,
        matrix,
      })
    }
    meshIndex++
  })
  if (hasCutters && primitives[0]) primitives[0].cutterModel = root
  return primitives
}
