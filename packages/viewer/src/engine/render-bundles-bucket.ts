import { Box3, Matrix4, type Mesh } from 'three'
import type { BundleGroup } from 'three/webgpu'
import { CELL_SIZE, drawBounds, instancePage } from '../lib/linked-visual'
import { Inputs } from './render-bundles-inputs'
import type { Cell, Item } from './render-bundles-types'

export function nativeOrder(a: Item, b: Item) {
  return (
    a.groupOrder - b.groupOrder || a.object.renderOrder - b.object.renderOrder || frontToBack(a, b)
  )
}

export function frontToBack(a: Item, b: Item) {
  return (
    a.z - b.z || (a.source ?? a.object).id - (b.source ?? b.object).id || a.object.id - b.object.id
  )
}

// r187 recycles render items each frame. Retain the mesh and the inputs
// that produced its commands, never a reference into an old render list.
export class Member {
  item?: Item
  seen = 0
  index = -1
  readonly inputs = new Inputs()
  readonly world = new Matrix4()
  readonly bounds = new Box3()
  order = 0
  recorded = false
  unchanged = false
  warm = 0
  count = 0

  constructor(
    readonly bucket: Bucket,
    public cell: Cell,
    readonly context: Item['clippingContext'],
  ) {}

  check(mesh: Mesh, geometry: Inputs, material: Inputs) {
    const state = this.inputs
    state.add(this.cell)
    state.add(mesh.parent)
    state.add(mesh.layers.mask)
    state.add(mesh.material)
    state.add(material.version)
    state.add(mesh.geometry)
    state.add(geometry.version)
    state.add(mesh.receiveShadow)
    state.add(mesh.userData.batchVersion)
    state.instances(mesh)
    if (instancePage(mesh)) {
      if (this.recorded && mesh.count < this.count) this.bucket.compact(this.bounds)
      this.count = mesh.count
    }
    const stable = state.finish() && mesh.matrixWorld.equals(this.world)
    if (stable) {
      if (this.item) this.warm++
    } else {
      this.world.copy(mesh.matrixWorld)
      drawBounds(mesh, this.bounds)
      this.warm = 0
    }
    this.unchanged = stable
  }
}

export class Bucket {
  group?: BundleGroup
  recordedVersion = -1
  passVersion = -1
  readonly members = new Map<Mesh, Member>()
  readonly bounds = new Box3()
  compacting?: Box3[]
  compact(bounds: Box3) {
    this.compacting ??= []
    this.compacting.push(bounds.clone().expandByScalar(1e-4))
  }
  private readonly contacts = new WeakMap<
    Bucket,
    { own: number; other: number; a?: Member; b?: Member }
  >()
  revision = 0
  readonly items: Item[] = []
  readonly leaves: Mesh[] = []
  anchor?: Mesh
  warm = 0
  growing = false
  holdThrough = -1
  complete = false

  constructor(readonly location: string) {}

  // Cache potential LessEqualDepth ties. Only projected pairs constrain order.
  private readonly overlaps: Member[] = []
  private dense = false

  captureOrder() {
    this.overlaps.length = 0
    this.dense = false
    for (let i = 0; i < this.leaves.length; i++) this.members.get(this.leaves[i]!)!.order = i
    const first = this.leaves[0]!
    if (
      this.leaves.every(
        (mesh) => mesh.geometry === first.geometry && mesh.material === first.material,
      )
    )
      return
    const entries = this.leaves.map((mesh) => {
      const member = this.members.get(mesh)!
      const box = member.bounds
      return { member, box, mesh }
    })
    entries.sort((a, b) => a.box.min.x - b.box.min.x)
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i]!
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j]!
        if (b.box.min.x > a.box.max.x) break
        if (
          (a.mesh.material === b.mesh.material && a.mesh.geometry === b.mesh.geometry) ||
          !a.box.intersectsBox(b.box)
        )
          continue
        this.overlaps.push(a.member, b.member)
        // Do not keep a quadratic graph for large overlapping batch bounds.
        if (this.overlaps.length > 16 * this.leaves.length) {
          this.dense = true
          this.overlaps.length = 0
          return
        }
      }
    }
  }

  orderChanged() {
    if (this.dense) {
      let previous: Item | undefined
      for (const mesh of this.leaves) {
        const item = this.members.get(mesh)!.item
        if (!item) continue
        if (previous && frontToBack(previous, item) > 0) return true
        previous = item
      }
      return false
    }
    for (let i = 0; i < this.overlaps.length; i += 2) {
      const a = this.overlaps[i]!
      const b = this.overlaps[i + 1]!
      if (!a.item || !b.item) continue
      const before = frontToBack(a.item, b.item) < 0
      if (before !== a.order < b.order) return true
    }
    return false
  }

  sortCommands() {
    this.leaves.sort((a, b) => {
      const first = this.members.get(a)!.item
      const second = this.members.get(b)!.item
      if (!first || !second) return Number(!!second) - Number(!!first)
      return frontToBack(first, second)
    })
    for (let i = 0; i < this.leaves.length; i++) this.members.get(this.leaves[i]!)!.order = i
  }

  // Cache the closest cross-cell contact, then resolve its depth for this eye.
  contactOrder(other: Bucket) {
    if (this.bounds.intersectsBox(other.bounds)) {
      let pair = this.contacts.get(other)
      if (!pair || pair.own !== this.revision || pair.other !== other.revision) {
        pair = { own: this.revision, other: other.revision }
        // A whole-building bound may enclose the other cell without any
        // actual overlap. Prefer the most local contact in the broad phase.
        let span = Infinity
        for (const a of this.members.values()) {
          if (!a.bounds.intersectsBox(other.bounds)) continue
          const size = a.bounds.min.distanceToSquared(a.bounds.max)
          if (size >= span) continue
          for (const b of other.members.values()) {
            if (!a.bounds.intersectsBox(b.bounds)) continue
            const extent = size + b.bounds.min.distanceToSquared(b.bounds.max)
            if (extent >= span) continue
            span = extent
            pair.a = a
            pair.b = b
          }
        }
        this.contacts.set(other, pair)
      }
      if (pair.a?.item && pair.b?.item) return frontToBack(pair.a.item, pair.b.item)
    }
    return 0
  }

  compare(other: Bucket) {
    const a = this.items[0]!
    const b = other.items[0]!
    return a.z - b.z || a.object.geometry.id - b.object.geometry.id || a.object.id - b.object.id
  }

  // Native leaves draw after the bundle. Keep compacting pages native if
  // splitting the run could reverse a depth tie with a settled neighbour.
  pendingContact() {
    for (const a of this.members.values()) {
      if (!a.item || !a.count || a.recorded || a.warm >= 2) continue
      for (const b of this.members.values()) {
        if (!b.item || (!b.recorded && b.warm < 2)) continue
        if (frontToBack(a.item, b.item) >= 0) continue
        if (a.bounds.isEmpty() || b.bounds.isEmpty() || a.bounds.intersectsBox(b.bounds))
          return true
      }
    }
    return false
  }

  get hasWideMember() {
    for (const { bounds } of this.members.values()) {
      if (bounds.max.x - bounds.min.x >= CELL_SIZE || bounds.max.z - bounds.min.z >= CELL_SIZE)
        return true
    }
    return false
  }

  assign(item: Item, cell: Cell) {
    let member = this.members.get(item.object)
    if (!member) {
      member = new Member(this, cell, item.clippingContext)
      this.members.set(item.object, member)
    } else member.cell = cell
    member.item = item
    this.items.push(item)
    return member
  }
}
