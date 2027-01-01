import * as THREE from 'three'
import type { TemplatePool } from '../../engine/compiler/types'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { heldReasons, SCENE_VISIBILITY_CHANGED } from '../../lib/scene-visibility'
import { applyShadowOnly } from '../../lib/shadow-only'
import { shadowOnlyLevels } from './shadow-only-levels'

const CASTING_LAYERS = (1 << SCENE_LAYER) | (1 << SHADOW_ONLY_LAYER)

/** Sources whose hold was cleared, until the next capture sync or the next level sync. */
const cleared = new Set<StoreySource>()
let stopCaptureSync: (() => void) | undefined

/**
 * A capture may also clear the hold, and then syncs before it reads the scene. The level is still
 * listed as shadow-only then, which it no longer is when the view shows it again.
 */
function buildClearedSources() {
  for (const source of cleared) source.buildIfCutAway()
  forget()
}

function forget(source?: StoreySource) {
  if (source) cleared.delete(source)
  else cleared.clear()
  if (cleared.size) return
  stopCaptureSync?.()
  stopCaptureSync = undefined
}

/**
 * What a shadow-only linked storey can still be asked for as its own meshes. The shared casters
 * draw its depth, so the meshes are built only once a capture lifts the storey back into the
 * scene or something walks through them. They never cast, and last until the storey is shown.
 */
class StoreySource extends THREE.Group {
  /** Told when a capture hides the storey or shows it again. */
  changed?: () => void
  private cast = true

  constructor(
    private readonly build: (root: THREE.Group) => void,
    private readonly release: (root: THREE.Group) => void,
  ) {
    super()
    this.name = 'linked-shadow-source'
    Object.assign(this, { [SCENE_VISIBILITY_CHANGED]: () => this.onMask() })
  }

  get casts() {
    return (this.layers.mask & CASTING_LAYERS) !== 0
  }

  private onMask() {
    if (this.held) {
      forget(this)
      if (this.layers.isEnabled(SCENE_LAYER)) this.materialize()
    } else if (!this.children.length && sources.get(this.parent!) === this) {
      cleared.add(this)
      stopCaptureSync ??= registerCompiledFrameSync({
        sync: buildClearedSources,
        settle: async () => {},
        pending: () => 0,
      })
    }
    if (this.cast === this.casts) return
    this.cast = this.casts
    this.changed?.()
  }

  private get held() {
    return heldReasons(this)?.has('shadow-only') === true
  }

  buildIfCutAway() {
    let level: THREE.Object3D | null = this.parent
    while (level && !shadowOnlyLevels.has(level)) level = level.parent
    if (level) this.materialize()
  }

  private materialize() {
    if (this.children.length) return
    this.build(this)
    for (const child of this.children) {
      child.castShadow = false
      // The visit that lifts this group reaches its children next, and lifts them the same way.
      if (this.held) applyShadowOnly(child)
    }
    // A capture may render with frozen matrices.
    this.updateWorldMatrix(true, true)
  }

  empty() {
    if (!this.children.length) return
    this.release(this)
    this.clear()
  }

  /** A copy holds the meshes, and has nothing left to build. */
  override clone(recursive = true) {
    this.materialize()
    return new THREE.Group().copy(this, recursive) as this
  }

  override traverse(callback: (object: THREE.Object3D) => void) {
    this.materialize()
    super.traverse(callback)
  }

  /** The meshes carry no name, so only a lookup of what they draw can be after one of them. */
  override getObjectByProperty(name: string, value: unknown) {
    if (name === 'geometry' || name === 'material') this.materialize()
    return super.getObjectByProperty(name, value)
  }
}

const sources = new WeakMap<THREE.Object3D, StoreySource>()

/** Stands `structure` in for its pooled parts. Returns false when it already did. */
export function addStoreySource(
  structure: THREE.Group,
  build: (root: THREE.Group) => void,
  release: (root: THREE.Group) => void,
): boolean {
  if (sources.has(structure)) return false
  const source = new StoreySource(build, release)
  sources.set(structure, source)
  applyShadowOnly(source)
  structure.add(source)
  return true
}

/** Returns whether `structure` had a source. */
export function removeStoreySource(structure: THREE.Group): boolean {
  const source = sources.get(structure)
  if (!source) return false
  sources.delete(structure)
  forget(source)
  source.changed = undefined
  source.empty()
  source.removeFromParent()
  return true
}

export type CastingStorey = {
  levelId: string
  root: THREE.Object3D
  structure: THREE.Object3D
}

type Caster = {
  pool: TemplatePool
  drawn: (slot: number) => boolean
  /** From the building to the frame the instances are kept in, which holds the reflection. */
  inverse: THREE.Matrix4
  mesh: THREE.InstancedMesh | null
  packed: Uint8Array
  moved: boolean
}

const _matrix = new THREE.Matrix4()

/**
 * Casts for the storeys of one linked group while they are cut away. Every resident pool gets at
 * most one `SHADOW_ONLY_LAYER` sibling, which borrows its geometry and material and is only
 * repacked when other storeys cast. The resident pool cannot do this itself: its instances are the
 * ones the eye draws.
 */
export class LinkedShadowCasters {
  readonly root = new THREE.Group()
  private readonly casters = new Map<THREE.Object3D, Caster>()
  private storeys: readonly CastingStorey[] = []
  private casting = ''

  constructor(private readonly parent: THREE.Object3D) {
    this.root.name = 'linked-shadow-casters'
    this.root.matrixAutoUpdate = false
    // Building children with this mark are listed again on every sync, and never baked.
    Object.assign(this.root.userData, {
      linkedTemplate: true,
      linkedShadowCasters: true,
      pascalExport: 'strip',
    })
  }

  /** `drawn` answers whether the source of a slot draws at all, wherever its storey stands. */
  bind(batch: THREE.Object3D, pool: TemplatePool, drawn: (slot: number) => boolean): void {
    if (!batch.castShadow) return
    const caster = this.casters.get(batch)
    const inverse = new THREE.Matrix4()
      .multiplyMatrices(this.parent.matrixWorld, batch.matrix)
      .invert()
    if (caster) Object.assign(caster, { pool, drawn, inverse, moved: true })
    else {
      const packed = new Uint8Array(pool.slots.length)
      this.casters.set(batch, { pool, drawn, inverse, mesh: null, packed, moved: false })
    }
  }

  setStoreys(storeys: readonly CastingStorey[]): void {
    this.storeys = storeys
    for (const { structure } of storeys) {
      const source = sources.get(structure)
      if (source) source.changed = () => this.sync()
    }
    this.sync(true)
  }

  /** Repacks the casters whose instances differ. `force` also reads the slots again. */
  sync(force = false): void {
    const casting = new Set<string>()
    for (const { levelId, root, structure } of this.storeys) {
      const level = root.parent
      if (!level?.visible || !root.visible || !shadowOnlyLevels.has(level)) continue
      const source = sources.get(structure)
      if (source) source.changed ??= () => this.sync()
      if (source?.casts !== false) casting.add(levelId)
    }
    const key = [...casting].join()
    if (!force && key === this.casting) return
    this.casting = key
    for (const [batch, caster] of this.casters) this.pack(batch as THREE.Mesh, caster, casting)
    if (this.root.children.length && this.root.parent !== this.parent) this.parent.add(this.root)
    this.root.updateWorldMatrix(false, true)
  }

  private pack(batch: THREE.Mesh, caster: Caster, casting: ReadonlySet<string>): void {
    const { pool, drawn, inverse, packed } = caster
    let changed = caster.moved
    let count = 0
    for (const [id, { levelId }] of pool.slots.entries()) {
      const casts = Number(casting.has(levelId) && drawn(id))
      count += casts
      if (packed[id] === casts) continue
      packed[id] = casts
      changed = true
    }
    if (!changed || (!count && !caster.mesh)) return
    caster.moved = false
    caster.mesh ??= this.create(batch, pool.slots.length)
    const { mesh } = caster
    mesh.visible = count > 0
    mesh.count = count
    if (!count) return
    let slot = 0
    for (const [id, { matrix }] of pool.slots.entries())
      if (packed[id]) mesh.setMatrixAt(slot++, _matrix.fromArray(matrix).premultiply(inverse))
    mesh.instanceMatrix.needsUpdate = true
    mesh.computeBoundingBox()
    mesh.computeBoundingSphere()
  }

  private create(batch: THREE.Mesh, capacity: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(batch.geometry, batch.material, capacity)
    mesh.name = 'linked-shadow-caster'
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage)
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(batch.matrix)
    mesh.matrix.decompose(mesh.position, mesh.quaternion, mesh.scale)
    mesh.castShadow = true
    mesh.receiveShadow = false
    mesh.layers.set(SHADOW_ONLY_LAYER)
    mesh.renderOrder = batch.renderOrder
    mesh.frustumCulled = false
    mesh.raycast = () => {}
    Object.assign(mesh.userData, { linkedTemplate: true, pascalExport: 'strip' })
    this.root.add(mesh)
    return mesh
  }

  /** Drops the casters of every pool that is not in `kept`. */
  retain(kept: ReadonlySet<THREE.Object3D>): void {
    for (const [batch, { mesh }] of this.casters) {
      if (kept.has(batch)) continue
      mesh?.removeFromParent()
      mesh?.dispose()
      this.casters.delete(batch)
    }
    if (!this.casters.size) this.root.removeFromParent()
  }
}
