import {
  type BatchedMesh,
  Box3,
  type BufferAttribute,
  type BufferGeometry,
  type DataTexture,
  DetachedBindMode,
  type InstancedMesh,
  Matrix4,
  type Mesh,
  type SkinnedMesh,
  Vector3,
} from 'three'

/**
 * Three computes the `boundingBox` of a batched, instanced or skinned mesh once and keeps it, also
 * after its instances or bones have moved. The boxes here are read again when they change. They
 * leave the mesh's own `boundingBox` and `boundingSphere` alone.
 */
type Batch = BatchedMesh & {
  _matricesTexture: DataTexture
  _instanceInfo: { active: boolean; visible: boolean; geometryIndex: number }[]
  _visibilityChanged: boolean
}
type Kept = {
  box: Box3
  /** What holds the instance matrices, and its version. */
  matrices: object
  version: number
  /** Instances drawn, or for a batch how often its instances or shapes have changed. */
  count: number
  geometry: BufferGeometry
  shape: Box3
}
const kept = new WeakMap<Mesh, Kept>()
const batchChanges = new WeakMap<Batch, number>()
const NO_SHAPE = new Box3()
const instance = new Box3()
const matrix = new Matrix4()

/**
 * How often instances of a batch were added, deleted, hidden, shown or given another shape. Three
 * has no version for these: it raises this flag on each, and the renderer lowers it again.
 */
function changesOf(batch: Batch): number {
  const known = batchChanges.get(batch)
  if (known !== undefined) return known
  let raised = batch._visibilityChanged
  Object.defineProperty(batch, '_visibilityChanged', {
    configurable: true,
    enumerable: true,
    get: () => raised,
    set: (value: boolean) => {
      raised = value
      if (value) batchChanges.set(batch, batchChanges.get(batch)! + 1)
    },
  })
  batchChanges.set(batch, 0)
  return 0
}

function expandInstance(box: Box3, shape: Box3) {
  // An instance scaled to nothing is a hidden one.
  if (matrix.getMaxScaleOnAxis() > 0) box.union(instance.copy(shape).applyMatrix4(matrix))
}

function instancesBox(mesh: BatchedMesh | InstancedMesh): Box3 {
  const batch = 'isBatchedMesh' in mesh ? (mesh as Batch) : undefined
  const instanced = mesh as InstancedMesh
  const matrices = batch ? batch._matricesTexture : instanced.instanceMatrix
  const count = batch ? changesOf(batch) : instanced.count
  const { geometry } = mesh
  if (!batch && !geometry.boundingBox) geometry.computeBoundingBox()
  const shape = batch ? NO_SHAPE : geometry.boundingBox!
  const last = kept.get(mesh)
  if (
    last?.matrices === matrices &&
    last.version === matrices.version &&
    last.count === count &&
    last.geometry === geometry &&
    last.shape.equals(shape)
  )
    return last.box
  const box = last?.box.makeEmpty() ?? new Box3()
  if (batch) {
    const drawn = new Box3()
    batch._instanceInfo.forEach(({ active, visible, geometryIndex }, id) => {
      if (!active || !visible) return
      batch.getMatrixAt(id, matrix)
      expandInstance(box, batch.getBoundingBoxAt(geometryIndex, drawn)!)
    })
  } else
    for (let id = 0; id < count; id++) {
      instanced.getMatrixAt(id, matrix)
      expandInstance(box, shape)
    }
  kept.set(mesh, {
    box,
    matrices,
    version: matrices.version,
    count,
    geometry,
    shape: shape.clone(),
  })
  return box
}

type Bones = { position: object; version: number; boxes: (Box3 | undefined)[] }
const boneBoxes = new WeakMap<BufferGeometry, Bones>()
const vertex = new Vector3()
const detached = new Matrix4()

/** For each bone, the box of the vertices it moves, as they are modelled. */
function bonesOf(geometry: BufferGeometry): Bones['boxes'] {
  const position = geometry.getAttribute('position') as BufferAttribute
  const last = boneBoxes.get(geometry)
  if (last?.position === position && last.version === position.version) return last.boxes
  const boxes: Bones['boxes'] = []
  const { skinIndex, skinWeight } = geometry.attributes
  for (let i = 0; skinIndex && skinWeight && i < position.count; i++) {
    vertex.fromBufferAttribute(position, i)
    for (let slot = 0; slot < 4; slot++) {
      if (!skinWeight.getComponent(i, slot)) continue
      const bone = skinIndex.getComponent(i, slot)
      boxes[bone] ??= new Box3()
      boxes[bone].expandByPoint(vertex)
    }
  }
  if (geometry.morphAttributes.position) {
    // Each shape of a morphed mesh lies in three's box of its geometry.
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    for (const box of boxes) box?.copy(geometry.boundingBox!)
  }
  boneBoxes.set(geometry, { position, version: position.version, boxes })
  return boxes
}

/** Each vertex lies between where its bones put it, so the bones' boxes hold the posed mesh. */
function expandPosed(mesh: SkinnedMesh, target: Box3) {
  const { bones, boneInverses } = mesh.skeleton
  bonesOf(mesh.geometry).forEach((box, bone) => {
    if (!(box && bones[bone] && boneInverses[bone])) return
    bones[bone].updateWorldMatrix(true, false)
    matrix.multiplyMatrices(bones[bone].matrixWorld, boneInverses[bone]).multiply(mesh.bindMatrix)
    // An attached mesh follows its bones alone; a detached one moves them with it.
    if (mesh.bindMode === DetachedBindMode)
      matrix.premultiply(detached.copy(mesh.bindMatrix).invert()).premultiply(mesh.matrixWorld)
    target.union(instance.copy(box).applyMatrix4(matrix))
  })
}

/** Adds what a mesh draws now to `target`, in the world. Its `matrixWorld` must be current. */
export function expandByMesh(mesh: Mesh, target: Box3): void {
  if ((mesh as SkinnedMesh).isSkinnedMesh && (mesh as SkinnedMesh).skeleton) {
    expandPosed(mesh as SkinnedMesh, target)
    return
  }
  const { geometry } = mesh
  let box: Box3 | null
  if ((mesh as BatchedMesh).isBatchedMesh || (mesh as InstancedMesh).isInstancedMesh)
    box = instancesBox(mesh as BatchedMesh | InstancedMesh)
  else {
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    box = geometry.boundingBox
  }
  if (box && !box.isEmpty()) target.union(instance.copy(box).applyMatrix4(mesh.matrixWorld))
}
