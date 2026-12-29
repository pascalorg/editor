import type { AnyNode, AnyNodeDefinition, GeometryContext } from '@pascal-app/core'
import { isCutterName } from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { type BufferGeometry, type InstancedMesh, Matrix4, type Mesh, type Object3D } from 'three'
import type { CompilerPrimitive } from '../engine/compiler/types'
import type { DocumentSupport } from './document-support'
import { documentMatrix } from './element-group-transform'
import { groupedGeometryToPlain } from './grouped-plain-geometry'
import type { VisualLevel } from './visual-lod'

const assetBuffers = new WeakMap<BufferGeometry, Map<boolean, PlainGeometryResult>>()

export function compiledAssetMatrix(
  node: AnyNode,
  live = false,
  support?: DocumentSupport,
): Matrix4 {
  return documentMatrix(node.id, live, false, live, support)
}

type Asset = NonNullable<AnyNodeDefinition['compiledAsset']>
type LoadedAsset = NonNullable<Awaited<ReturnType<Asset['load']>>>

/** Which of its meshes a placement shows, when its model comes in several levels of detail. */
export type AssetTier = {
  level: VisualLevel
  /** Names the mesh. Null when nothing of the model is drawn at this level. */
  mesh: string | null
  load(asset: Asset, node: AnyNode, ctx: GeometryContext): Promise<LoadedAsset | null>
  /**
   * Calls `start` when the mesh may be fetched for this placement, and returns what ends its turn
   * or its wait. Placements that wait for one mesh all ask; the first turn fetches it.
   */
  turn?(start: () => void): (() => void) | undefined
  /** Ends when it can take the place of the mesh that is drawn; nothing when it already can. */
  resident?(primitives: readonly CompilerPrimitive[]): Promise<void> | undefined
}

/** What a placement is made from, next to its own record. */
export type AssetInputs = {
  node: AnyNode
  key: string
  storeyId: string
  world: number[]
  visualLevel: VisualLevel | undefined
  materials: readonly unknown[]
}
type AssetBuild = { primitives: CompilerPrimitive[]; dependencies: string[]; inputs: AssetInputs }

export function assetTemplateKey(
  node: AnyNode,
  asset: Asset,
  ctx: GeometryContext,
  tier?: Pick<AssetTier, 'level' | 'mesh'>,
) {
  const key = `${node.type}\0${asset.key?.(node, ctx) ?? node.id}`
  return tier ? `${key}\0${tier.level}\0${tier.mesh}` : key
}
type Template = {
  key: string
  users: number
  /** Lets a load that waits for its turn begin. */
  begin(): void
  ready: Promise<void>
  parts?: CompilerPrimitive[]
  release?: () => void
  /** The scene materials the model itself names, which no field of a node tells. */
  materialIds: readonly string[]
  materials: readonly unknown[]
}
type Lease = {
  node: AnyNode
  key: string
  template?: Template
  /** Still drawn, until the one that replaces it is there. */
  drawn?: Template
  cancel?: () => void
  /** Ends its turn to load, or its wait for one. */
  leave?: () => void
}

const materialsOf = (ids: readonly string[], ctx: GeometryContext) =>
  ids.map((id) => ctx.materials?.[id as never])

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

  get pendingCount() {
    return this.pending.size
  }

  private async load(
    entry: Template,
    asset: Asset,
    node: AnyNode,
    ctx: GeometryContext,
    tier?: AssetTier,
    turn?: Promise<void>,
  ) {
    // A mesh of a tier waits for the turn the camera gives it instead.
    if (tier) await turn
    else if (this.decoding >= 8) await new Promise<void>((resume) => this.waiting.push(resume))
    else this.decoding++
    try {
      if (!entry.users) return
      this.starts++
      const loaded = await (tier ? tier.load(asset, node, ctx) : asset.load(node, ctx))
      if (!loaded) throw new Error('Unsupported static asset')
      try {
        if (!entry.users) return
        entry.parts = compileAssetPrimitives(loaded.root, node, '', new Matrix4(), tier?.level)
        if (!entry.parts.length) throw new Error('Asset has no visible meshes')
        entry.materialIds = loaded.root.userData.pascalSceneMaterialIds ?? []
        entry.materials = materialsOf(entry.materialIds, ctx)
        entry.release = loaded.release
      } finally {
        if (!entry.release) loaded.release()
      }
    } catch (error) {
      if (this.templates.get(entry.key) === entry) this.templates.delete(entry.key)
      if (entry.users) this.failures++
      throw error
    } finally {
      if (!tier) {
        const resume = this.waiting.shift()
        if (resume) resume()
        else this.decoding--
      }
    }
  }

  /** What a placement is made from, next to its own record. */
  inputs(
    node: AnyNode,
    asset: Asset,
    ctx: GeometryContext,
    storeyId: string,
    tier?: Pick<AssetTier, 'level' | 'mesh'>,
  ): AssetInputs {
    const world = compiledAssetMatrix(node, false, this.support).elements.slice()
    const key = assetTemplateKey(node, asset, ctx, tier)
    return {
      node,
      key,
      storeyId,
      world,
      visualLevel: tier?.level,
      materials: materialsOf(this.templates.get(key)?.materialIds ?? [], ctx),
    }
  }

  build(
    node: AnyNode,
    asset: Asset,
    ctx: GeometryContext,
    /** What {@link inputs} tells of the node, and what else its caller made it from. */
    inputs: AssetInputs,
    dependencies: string[],
    tier?: AssetTier,
  ): AssetBuild | Promise<AssetBuild> {
    const { key, storeyId } = inputs
    const previous = this.leases.get(node.id)
    if (tier && tier.mesh === null) {
      this.release(node.id)
      this.leases.set(node.id, { key, node })
      return { primitives: [], dependencies, inputs }
    }
    let template = this.templates.get(key)
    if (
      template?.materialIds.some((id, i) => ctx.materials?.[id as never] !== template!.materials[i])
    )
      template = undefined
    const lease: Lease = { key, node }
    if (!template) {
      let begin!: () => void
      const turn = new Promise<void>((start) => {
        begin = start
      })
      const entry: Template = {
        key,
        users: 1,
        begin,
        ready: Promise.resolve(),
        materialIds: [],
        materials: [],
      }
      template = entry
      this.templates.set(key, entry)
      entry.ready = this.load(entry, asset, node, ctx, tier, tier?.turn && turn)
    } else if (previous?.template !== template) template.users++
    lease.template = template
    this.leases.delete(node.id)
    this.pending.delete(node.id)
    previous?.cancel?.()
    previous?.leave?.()
    if (previous && previous.template !== template) {
      if (previous.template?.parts) {
        lease.drawn = previous.template
        this.drop(previous.drawn)
      } else {
        lease.drawn = previous.drawn
        this.drop(previous.template)
      }
    } else lease.drawn = previous?.drawn
    this.leases.set(node.id, lease)
    const instantiate = () => {
      const { parts, materialIds, materials } = template
      if (this.leases.get(node.id) !== lease || !parts) throw new Error('Cancelled asset placement')
      this.drop(lease.drawn)
      lease.drawn = undefined
      const world = compiledAssetMatrix(node, false, this.support)
      const scale = asset.scale?.(node)
      const transform = scale ? world.clone().multiply(new Matrix4().makeScale(...scale)) : world
      const primitives = parts.map((part) => ({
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
      return {
        primitives,
        dependencies: [...dependencies, ...materialIds.map((id) => `material:${id}`)],
        inputs: { ...inputs, materials },
      }
    }
    let ready = template.ready
    if (template.parts) {
      const resident = tier?.resident?.(template.parts)
      if (!resident) return instantiate()
      ready = resident
    } else {
      if (tier?.resident) ready = ready.then(() => template.parts && tier.resident!(template.parts))
      if (tier?.turn) lease.leave = tier.turn(template.begin)
      else template.begin()
    }
    // A slow stale URL must not hold a placement ticket (or a later atomic edit) hostage.
    this.pending.add(node.id)
    return new Promise<ReturnType<typeof instantiate>>((resolve, reject) => {
      lease.cancel = () => reject(new Error('Cancelled asset placement'))
      ready
        .finally(() => {
          lease.leave?.()
          lease.leave = undefined
        })
        .then(() => {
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

  /** The level of the mesh made for a node, or nothing when there is none. */
  madeLevel(id: string): VisualLevel | undefined {
    const lease = this.leases.get(id)
    const part = (lease?.template?.parts ?? lease?.drawn?.parts)?.[0]
    return part && (part.visualLevel ?? 0)
  }

  private drop(template: Template | undefined) {
    if (!template || --template.users) return
    if (this.templates.get(template.key) === template) this.templates.delete(template.key)
    template.begin()
    template.release?.()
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
    if (!current) this.release(id)
    else if (lease.template && !lease.template.parts && keyFor(current) !== lease.key) {
      const { drawn } = lease
      lease.drawn = undefined
      this.release(id)
      if (drawn) this.leases.set(id, { key: '', node: current, template: drawn })
    }
  }

  release(id: string) {
    const lease = this.leases.get(id)
    if (!lease) return
    this.leases.delete(id)
    this.pending.delete(id)
    lease.cancel?.()
    lease.leave?.()
    this.drop(lease.drawn)
    this.drop(lease.template)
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
  visualLevel?: VisualLevel,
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
    const baseMatrix = new Matrix4().multiplyMatrices(world, mesh.matrixWorld)
    const instanced = mesh as InstancedMesh
    const matrices: Array<{ keyPrefix: string; matrix: Matrix4 }> = []
    if (instanced.isInstancedMesh) {
      const instanceMatrix = new Matrix4()
      for (let instanceIndex = 0; instanceIndex < instanced.count; instanceIndex++) {
        instanced.getMatrixAt(instanceIndex, instanceMatrix)
        matrices.push({
          keyPrefix: `${node.id}\0${meshIndex}\0${instanceIndex}`,
          matrix: new Matrix4().multiplyMatrices(baseMatrix, instanceMatrix),
        })
      }
    } else {
      matrices.push({
        keyPrefix: `${node.id}\0${meshIndex}`,
        matrix: baseMatrix,
      })
    }
    for (const { keyPrefix, matrix } of matrices) {
      for (const part of geometry.parts) {
        const materialIndex = Number(part.materialSlot)
        const authoredSlot = Array.isArray(mesh.userData.slotId)
          ? mesh.userData.slotId[materialIndex]
          : mesh.userData.slotId
        primitives.push({
          key: `${keyPrefix}\0${part.partId}`,
          address: node.id,
          visualLevel,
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
    }
    meshIndex++
  })
  if (hasCutters && primitives[0]) primitives[0].cutterModel = root
  return primitives
}
