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
  reset?(): void
  changed(ids: readonly AnyNodeId[]): void
}

/** Maps exact document/row patches to bounded compiler inputs; builder registration lives in the host. */
export class DocumentCompiler {
  private readonly rowAddresses = new Map<string, Map<number, string>>()
  private readonly owned = new Set<string>()
  private readonly dependencies = new Map<string, Set<string>>()
  private readonly dependents = new Map<string, Set<string>>()
  private readonly pending = new Map<AnyNodeId, Set<number> | null>()
  private readonly shapePreviews = new Set<AnyNodeId>()
  private readonly transientIds = new Set<string>()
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
      this.adapter.reset?.()
      this.compiler.clear()
      this.owned.clear()
      this.previewKeys.clear()
      this.shapePreviews.clear()
      this.transientIds.clear()
      this.rowAddresses.clear()
      this.pending.clear()
      this.dependencies.clear()
      this.dependents.clear()
      for (const node of this.document.query({}))
        if (this.adapter.owns(node)) {
          this.owned.add(node.id)
          this.dirty(node.id)
        }
      this.compiler.notifyOwnership()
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
      } else if (
        this.compiler.identity.nodes.has(id) ||
        this.dependencies.has(id) ||
        this.compiler.islandNodes.has(id)
      )
        this.dirty(id)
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
    const before = new Map(
      [...this.pending.keys()].map((id) => [id, this.compiler.identity.nodes.has(id)]),
    )
    const pending = new Map(this.pending)
    this.pending.clear()
    const failed = new Set<string>()
    for (const [id, rows] of pending) {
      const node = this.document.get(id)
      const keys = this.compiler.identity.nodes.get(id)
      if (rows && node?.type === 'element') {
        for (const index of rows) {
          const address = this.rowAddresses.get(id)?.get(index)
          if (address)
            for (const key of this.compiler.identity.placements.get(address) ?? []) remove.push(key)
        }
      } else if (keys) remove.push(...keys)
      dependencies.set(id, [])
      if (!node || !this.adapter.owns(node)) {
        if (!node) this.compiler.islandNodes.delete(id)
        this.rowAddresses.delete(id)
        continue
      }
      try {
        const built = this.adapter.build(node, rows ? [...rows] : undefined)
        upsert.push(...built.primitives)
        dependencies.set(
          id,
          rows ? [...(this.dependencies.get(id) ?? []), ...built.dependencies] : built.dependencies,
        )
        if (node.type === 'element') {
          const addresses = rows
            ? (this.rowAddresses.get(id) ?? new Map())
            : new Map<number, string>()
          for (const index of rows ?? node.placements?.rows.keys() ?? []) {
            const row = node.placements?.rows[index]
            if (row) addresses.set(index, `${id}#${row.placementId}`)
            else addresses.delete(index)
          }
          this.rowAddresses.set(id, addresses)
        }
      } catch {
        failed.add(id)
        if (keys) remove.push(...keys)
      }
    }
    try {
      if (!this.compiler.apply({ revision: this.document.revision(), remove, upsert })) {
        for (const [id, rows] of pending) this.dirty(id, rows ?? undefined)
        return
      }
    } catch {
      // A malformed builder must not prevent the viewer from drawing the island.
      for (const id of pending.keys()) failed.add(id)
      this.compiler.apply({
        revision: this.document.revision(),
        remove: [...pending.keys()].flatMap((id) => [
          ...(this.compiler.identity.nodes.get(id) ?? []),
        ]),
        upsert: [],
      })
    }
    for (const id of failed) {
      this.compiler.setIslandNode(id)
      this.owned.delete(id)
      dependencies.set(id, [])
    }
    for (const [id, deps] of dependencies) {
      for (const dep of this.dependencies.get(id) ?? []) {
        const users = this.dependents.get(dep)
        users?.delete(id)
        if (!users?.size) this.dependents.delete(dep)
      }
      if (deps.length) this.dependencies.set(id, new Set(deps))
      else this.dependencies.delete(id)
      for (const dep of deps) {
        let users = this.dependents.get(dep)
        if (!users) {
          users = new Set()
          this.dependents.set(dep, users)
        }
        users.add(id)
      }
    }
    if ([...before].some(([id, owned]) => owned !== this.compiler.identity.nodes.has(id)))
      this.compiler.notifyOwnership()
    this.preview(false)
    this.adapter.changed([...pending.keys()])
  }

  private preview(rebuild = true): void {
    const ids = new Set<string>()
    for (const [, preview] of this.document.transient.entries()) {
      for (const id of Object.keys(preview.transforms ?? {})) ids.add(id)
      for (const id of Object.keys(preview.overrides ?? {})) ids.add(id)
    }
    const expand = (id: string) => {
      for (const child of this.dependents.get(id) ?? []) {
        if (ids.has(child)) continue
        ids.add(child)
        expand(child)
      }
    }
    for (const id of ids) expand(id)
    if (rebuild) {
      for (const id of new Set([...ids, ...this.transientIds])) {
        const node = this.document.get(id as AnyNodeId)
        const owns = !!node && this.adapter.owns(node)
        if (owns !== this.owned.has(id)) {
          if (owns) this.owned.add(id)
          else this.owned.delete(id)
          this.dirty(id as AnyNodeId)
          this.compiler.notifyOwnership()
        }
      }
      this.transientIds.clear()
      for (const id of ids) this.transientIds.add(id)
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
