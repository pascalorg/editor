import type { DocumentCommit, SceneDocument } from '@pascal-app/core/document'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import type { Matrix4 } from 'three'
import type { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

export type CompilerBuild = { primitives: CompilerPrimitive[]; dependencies: readonly string[] }
export type DocumentCompilerAdapter = {
  owns(node: AnyNode): boolean
  build(node: AnyNode, rows?: readonly number[]): CompilerBuild
  preview(node: AnyNode): Matrix4 | null
  changed(): void
}

/** Maps exact document/row patches to bounded compiler inputs; builder registration lives in the host. */
export class DocumentCompiler {
  private readonly owned = new Set<string>()
  private readonly dependencies = new Map<string, Set<string>>()
  private readonly dependents = new Map<string, Set<string>>()
  private readonly pending = new Map<AnyNodeId, Set<number> | null>()
  private readonly shapePreviews = new Set<AnyNodeId>()
  private readonly previewKeys = new Set<string>()
  private readonly stops: (() => void)[]

  constructor(
    readonly compiler: RenderCompiler,
    readonly document: SceneDocument,
    private readonly adapter: DocumentCompilerAdapter,
  ) {
    compiler.expectRevision(document.revision())
    for (const node of document.query({}))
      if (adapter.owns(node)) {
        this.pending.set(node.id, null)
        this.owned.add(node.id)
      }
    this.stops = [
      document.subscribe((commit) => this.commit(commit)),
      document.transient.subscribe(() => this.preview()),
    ]
  }

  private dirty(id: AnyNodeId, rows?: Set<number>): void {
    if (this.pending.get(id) === null) return
    if (!rows) this.pending.set(id, null)
    else {
      let pending = this.pending.get(id)
      if (!pending) {
        pending = new Set()
        this.pending.set(id, pending)
      }
      for (const row of rows) pending.add(row)
    }
  }

  private commit(commit: DocumentCommit): void {
    this.compiler.expectRevision(commit.revision)
    if (commit.kind === 'load') {
      this.compiler.clear()
      this.pending.clear()
      this.dependencies.clear()
      this.dependents.clear()
      for (const node of this.document.query({})) if (this.adapter.owns(node)) this.dirty(node.id)
      return
    }
    let ownershipChanged = false
    for (const id of commit.changedIds) {
      const node = this.document.get(id)
      const owns = !!node && this.adapter.owns(node)
      if (owns !== this.owned.has(id)) ownershipChanged = true
      if (owns) this.owned.add(id)
      else this.owned.delete(id)
    }
    if (
      ownershipChanged ||
      commit.patch.pluginInstallState ||
      commit.patch.nodeCreates.length ||
      commit.patch.nodeDeletes.length ||
      commit.patch.orderChanges?.length
    )
      this.compiler.notifyOwnership()
    const updates = new Map(commit.patch.nodeUpdates.map((update) => [update.id, update]))
    const seen = new Set<string>()
    const invalidate = (id: AnyNodeId) => {
      if (seen.has(id)) return
      seen.add(id)
      const node = this.document.get(id)
      if (node && this.adapter.owns(node)) {
        const update = updates.get(id)
        const fields = update ? Object.keys(update.data) : []
        const rows =
          fields.length && fields.every((key) => /^placements\.rows\.\d+$/.test(key))
            ? new Set(fields.map((key) => Number(key.split('.')[2])))
            : undefined
        this.dirty(id, rows)
      } else if (this.compiler.identity.nodes.has(id)) this.dirty(id)
      for (const user of this.dependents.get(id) ?? []) invalidate(user as AnyNodeId)
    }
    for (const id of commit.changedIds) invalidate(id)
    for (const { id } of commit.patch.materialChanges)
      for (const user of this.dependents.get(`material:${id}`) ?? []) invalidate(user as AnyNodeId)
    if (commit.patch.pluginInstallState) this.invalidateAll()
  }

  invalidateNode(id: AnyNodeId): void {
    this.dirty(id)
  }

  invalidateAll(): void {
    for (const node of this.document.query({}))
      if (this.adapter.owns(node) || this.compiler.identity.nodes.has(node.id)) this.dirty(node.id)
  }

  flush(): void {
    if (!this.pending.size) return
    const remove: string[] = [],
      upsert: CompilerPrimitive[] = []
    const dependencies = new Map<string, readonly string[]>()
    for (const [id, rows] of this.pending) {
      const node = this.document.get(id)
      const keys = this.compiler.identity.nodes.get(id)
      if (rows && node?.type === 'element') {
        for (const index of rows) {
          const row = node.placements?.rows[index]
          if (!row) continue
          const address = `${id}#${row.placementId}`
          for (const key of this.compiler.identity.placements.get(address) ?? []) remove.push(key)
        }
      } else if (keys) remove.push(...keys)
      if (!node || !this.adapter.owns(node)) continue
      const built = this.adapter.build(node, rows ? [...rows] : undefined)
      upsert.push(...built.primitives)
      dependencies.set(id, built.dependencies)
    }
    if (!this.compiler.apply({ revision: this.document.revision(), remove, upsert })) return
    for (const [id, deps] of dependencies) {
      for (const dep of this.dependencies.get(id) ?? []) this.dependents.get(dep)?.delete(id)
      this.dependencies.set(id, new Set(deps))
      for (const dep of deps) {
        let users = this.dependents.get(dep)
        if (!users) {
          users = new Set()
          this.dependents.set(dep, users)
        }
        users.add(id)
      }
    }
    this.pending.clear()
    this.preview(false)
    this.adapter.changed()
  }

  private preview(rebuild = true): void {
    const ids = new Set<string>()
    for (const [, preview] of this.document.transient.entries()) {
      for (const id of Object.keys(preview.transforms ?? {})) ids.add(id)
      for (const id of Object.keys(preview.overrides ?? {})) ids.add(id)
    }
    if (rebuild) {
      for (const id of this.shapePreviews) this.dirty(id)
      this.shapePreviews.clear()
    }
    const previous = new Set(this.previewKeys)
    this.previewKeys.clear()
    for (const id of ids) {
      const node = this.document.get(id as AnyNodeId)
      if (!node || !this.adapter.owns(node)) continue
      const delta = this.adapter.preview(node)
      if (!delta) {
        if (rebuild) {
          this.dirty(node.id)
          this.shapePreviews.add(node.id)
        }
        continue
      }
      for (const key of this.compiler.identity.nodes.get(id) ?? []) {
        const slot = this.compiler.identity.slots.get(key)!
        this.compiler.preview(key, slot.primitive.matrix.clone().premultiply(delta))
        this.previewKeys.add(key)
        previous.delete(key)
      }
    }
    for (const key of previous) this.compiler.preview(key, null)
  }

  dispose(): void {
    for (const stop of this.stops) stop()
    this.compiler.clear()
  }
}
