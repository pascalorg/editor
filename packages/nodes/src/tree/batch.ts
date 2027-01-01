import { sceneRegistry, type TreeBark, type TreeWeather } from '@pascal-app/core'
import {
  heldReasons,
  hideFromScene,
  showInScene,
  sortBatchByGeometryThenDepth,
} from '@pascal-app/viewer'
import {
  BatchedMesh,
  type BufferGeometry,
  type Camera,
  type Mesh,
  type Object3D,
  Vector3,
} from 'three'
import { guardBatchUpload } from '../shared/node-batch/batch-upload'
import { collectTintedNodes } from '../shared/node-batch/candidates'
import { type TreeDetail, treeDetailFor, treeDetailMesh, treeScreenShare } from './detail'
import { createTreeMaterial, treeDetailLevels } from './geometry'
import { type TreeSheet, treeAtlas } from './sprig-atlas'
import type { TreeMaterial } from './weather'

/**
 * Trees drawn together. Each tree is its own mesh, and a forest of separate meshes costs a
 * draw call per tree: hundreds of trees spend more time on the calls than on their triangles.
 * Settled trees join a batch per ground tile instead, and each instance draws its near or far
 * level by its size on screen.
 *
 * The tree's own mesh stays in the graph on the batched layer, so picking still hits its leaf
 * silhouette. A selected, hovered or moving tree, a tree whose ancestors hide it, and every
 * tree during a capture draw themselves, exactly as before.
 */

/** Metres per batch tile: per-instance culling inside, whole tiles share one draw. */
const TILE_M = 48
/** A changed tree draws itself until its tile has been quiet this long. */
const QUIET_MS = 350

type Member = {
  id: string
  mesh: Mesh
  near: BufferGeometry
  far: BufferGeometry
  heightM: number
  bark: TreeBark
  weather: TreeWeather
  sheet: TreeSheet
  world: Float64Array
  /** Ground tile, plus the bark, weather and atlas when not the defaults: one batch draws one material. */
  tile: string
  /** Instance in its tile's batch, or -1 until the tile is rebuilt with it. */
  instance: number
  detail: TreeDetail
  held: boolean
}

type Tile = {
  batched: BatchedMesh
  ids: Map<BufferGeometry, number>
}

const centre = new Vector3()

function skipRaycast() {}

function tileOf(world: ArrayLike<number>): string {
  return `${Math.floor(world[12]! / TILE_M)}:${Math.floor(world[14]! / TILE_M)}`
}

function sameMatrix(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(a[i]! - b[i]!) > 1e-6) return false
  return true
}

/** Hidden by an ancestor, or held off the scene layer for anything but this batch. */
function drawsElsewhere(mesh: Mesh): boolean {
  for (let object: Object3D | null = mesh; object; object = object.parent)
    if (!object.visible) return true
  const reasons = heldReasons(mesh)
  if (!reasons) return false
  for (const reason of reasons) if (reason !== 'batched') return true
  return false
}

export const TREE_BATCH_QUIET_MS = QUIET_MS

export class TreeBatches {
  private readonly members = new Map<string, Member>()
  private readonly tiles = new Map<string, Tile>()
  /** Tiles waiting to be rebuilt, with the time of their latest change. */
  private readonly dirtyTiles = new Map<string, number>()
  private readonly meshes = new Map<string, Mesh>()
  private readonly materials = new Map<string, TreeMaterial>()
  private now = 0
  private suspendedUntil = 0

  constructor(private readonly root: Object3D) {}

  /** Join, release and pick detail for every tree; call once per frame before drawing.
   * Returns true when a tile was rebuilt: its trees join it only on the next frame. */
  update(camera: Camera, now: number): boolean {
    if (now < this.suspendedUntil) return false
    this.suspendedUntil = 0
    this.now = now
    const ids = sceneRegistry.byType.tree ?? new Set<string>()
    const lit = collectTintedNodes(ids)
    for (const id of [...this.members.keys()]) if (!ids.has(id)) this.drop(id)
    // A cached mesh keeps its near and far geometry in memory.
    for (const id of this.meshes.keys()) if (!ids.has(id)) this.meshes.delete(id)

    for (const id of ids) {
      const mesh = this.meshOf(id)
      const member = this.members.get(id)
      const levels = mesh && treeDetailLevels(mesh)
      if (!mesh || !levels) {
        if (member) this.drop(id)
        continue
      }
      mesh.updateWorldMatrix(true, false)
      const world = mesh.matrixWorld.elements
      if (
        !member ||
        member.mesh !== mesh ||
        member.near !== levels.near ||
        member.far !== levels.far ||
        member.weather !== levels.weather ||
        member.sheet !== levels.sheet ||
        !sameMatrix(member.world, world)
      ) {
        if (member) this.drop(id)
        const look = `${levels.bark === 'pear' ? '' : `:${levels.bark}`}${levels.weather === 'none' ? '' : `:${levels.weather}`}${levels.sheet === 'palm' ? ':palm' : ''}`
        const tile = `${tileOf(world)}${look}`
        this.members.set(id, {
          id,
          mesh,
          near: levels.near,
          far: levels.far,
          heightM: levels.heightM,
          bark: levels.bark,
          weather: levels.weather,
          sheet: levels.sheet,
          world: Float64Array.from(world),
          tile,
          instance: -1,
          detail: 'near',
          held: false,
        })
        this.dirtyTiles.set(tile, now)
        continue
      }
      if (member.instance < 0) continue
      const tile = this.tiles.get(member.tile)
      if (!tile) continue
      const own = lit.has(id) || drawsElsewhere(mesh)
      this.hold(member, !own)
      tile.batched.setVisibleAt(member.instance, !own)
      if (own) continue
      const next = treeDetailFor(
        treeScreenShare(
          camera,
          member.heightM,
          centre.set(world[12]!, world[13]! + member.heightM / 2, world[14]!),
        ),
        member.detail,
      )
      if (next !== member.detail) {
        member.detail = next
        tile.batched.setGeometryIdAt(member.instance, tile.ids.get(member[next])!)
      }
    }

    // Each tile waits for its own quiet window, so trees still loading elsewhere hold back none.
    let rebuilt = false
    for (const [key, changed] of this.dirtyTiles)
      if (now - changed >= QUIET_MS) {
        this.dirtyTiles.delete(key)
        this.rebuild(key)
        rebuilt = true
      }
    return rebuilt
  }

  /** Every tree draws itself again, for a capture, until the batches are rebuilt after `pauseMs`. */
  releaseAll(now = 0, pauseMs = 0): void {
    for (const id of [...this.members.keys()]) this.drop(id)
    for (const key of [...this.tiles.keys()]) this.disposeTile(key)
    this.dirtyTiles.clear()
    this.meshes.clear()
    this.suspendedUntil = now + pauseMs
  }

  dispose(): void {
    this.releaseAll()
    for (const material of this.materials.values()) material.dispose()
    this.materials.clear()
  }

  /** Whether a tile waits for its quiet window: the caller must draw a frame after it. */
  get pending(): boolean {
    return this.dirtyTiles.size > 0 || this.suspendedUntil > 0
  }

  private meshOf(id: string): Mesh | undefined {
    const cached = this.meshes.get(id)
    const root = sceneRegistry.nodes.get(id)
    if (cached && root && cached.parent && isUnder(cached, root)) return cached
    const mesh = treeDetailMesh(root)
    if (mesh) this.meshes.set(id, mesh)
    else this.meshes.delete(id)
    return mesh
  }

  private hold(member: Member, held: boolean): void {
    if (member.held === held) return
    member.held = held
    if (held) hideFromScene(member.mesh, 'batched')
    else showInScene(member.mesh, 'batched')
  }

  /** The tree leaves its tile; it draws itself until the tile is rebuilt. */
  private drop(id: string): void {
    const member = this.members.get(id)
    if (!member) return
    this.hold(member, false)
    const tile = this.tiles.get(member.tile)
    if (tile && member.instance >= 0) tile.batched.setVisibleAt(member.instance, false)
    this.members.delete(id)
    this.dirtyTiles.set(member.tile, this.now)
  }

  private sharedMaterial({ bark, weather, sheet }: Member): TreeMaterial {
    const key = `${bark}:${weather}:${sheet}`
    let material = this.materials.get(key)
    if (material && material.map !== treeAtlas(bark, sheet)) {
      material.dispose()
      material = undefined
    }
    if (!material) {
      material = createTreeMaterial(bark, weather, sheet)
      this.materials.set(key, material)
    }
    return material
  }

  private disposeTile(key: string): void {
    const tile = this.tiles.get(key)
    if (!tile) return
    tile.batched.removeFromParent()
    tile.batched.dispose()
    this.tiles.delete(key)
  }

  private rebuild(key: string): void {
    this.disposeTile(key)
    const members = [...this.members.values()].filter((member) => member.tile === key)
    if (members.length === 0) return
    const unique = new Set<BufferGeometry>()
    for (const member of members) unique.add(member.near).add(member.far)
    let vertices = 0
    let indices = 0
    for (const geometry of unique) {
      vertices += geometry.attributes.position!.count
      indices += geometry.index!.count
    }
    const batched = new BatchedMesh(
      members.length,
      vertices,
      indices,
      this.sharedMaterial(members[0]!),
    )
    batched.name = 'tree-batch'
    guardBatchUpload(batched)
    // Exports and captures never carry a batch; the trees draw themselves for them.
    batched.userData.pascalExport = 'strip'
    batched.userData.shadowBoundsSource = false
    batched.castShadow = true
    batched.receiveShadow = true
    batched.perObjectFrustumCulled = true
    batched.setCustomSort(sortBatchByGeometryThenDepth)
    batched.frustumCulled = false
    batched.matrixAutoUpdate = false
    batched.matrix.identity()
    batched.raycast = skipRaycast
    const ids = new Map<BufferGeometry, number>()
    for (const geometry of unique) ids.set(geometry, batched.addGeometry(geometry))
    for (const member of members) {
      member.instance = batched.addInstance(ids.get(member.near)!)
      member.detail = 'near'
      batched.setMatrixAt(member.instance, member.mesh.matrixWorld)
      // A tree already drawn by the old batch stays drawn; the next update re-checks the rest.
      batched.setVisibleAt(member.instance, member.held)
    }
    this.root.add(batched)
    batched.updateMatrixWorld(true)
    this.tiles.set(key, { batched, ids })
  }
}

function isUnder(object: Object3D, root: Object3D): boolean {
  for (let node: Object3D | null = object; node; node = node.parent) if (node === root) return true
  return false
}
