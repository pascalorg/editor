import {
  type BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  type InstancedMesh,
  type Material,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Raycaster,
  Sphere,
  Vector3,
} from 'three'
import type { RoomInstance, RoomSceneInput } from './rooms'

/** Copy only the ray inputs. No live geometry, transforms, materials or photometry survive prepare. */
export function snapshotRoomInput(input: RoomSceneInput) {
  const steps = snapshotRoomInputSteps(input)
  let result = steps.next()
  while (!result.done) result = steps.next()
  return result.value
}

export type RoomSnapshotOptions = {
  sliced?: boolean
  restOpening?: (object: Object3D, id?: string) => () => void
}

/** A root is an atomic copy; preparation yields between structural roots and openings. */
export function* snapshotRoomInputSteps(
  input: RoomSceneInput,
  restOpening?: RoomSnapshotOptions['restOpening'],
): Generator<void, { input: RoomSceneInput; dispose: () => void }> {
  const geometries = new Map<BufferGeometry, BufferGeometry>()
  const materials = new Map<Material, Material>()
  const objects = new Map<Object3D, Object3D>()
  const boundsMaterial = new MeshBasicMaterial()
  const copyMaterial = (source: Material) => {
    if (!source) return source
    let copy = materials.get(source)
    if (!copy) {
      copy = new MeshBasicMaterial({ side: source.side })
      materials.set(source, copy)
    }
    return copy
  }
  const copyGeometry = (source: BufferGeometry) => {
    let copy = geometries.get(source)
    if (!copy) {
      copy = new BufferGeometry()
      const position = source.getAttribute('position')
      if (position) {
        if ('isInterleavedBufferAttribute' in position) {
          const data = new Float32Array(position.count * 3)
          for (let i = 0; i < position.count; i++) {
            data[i * 3] = position.getX(i)
            data[i * 3 + 1] = position.getY(i)
            data[i * 3 + 2] = position.getZ(i)
          }
          copy.setAttribute('position', new BufferAttribute(data, 3))
        } else copy.setAttribute('position', position.clone())
      }
      if (source.index) copy.setIndex(source.index.clone())
      copy.groups = source.groups.map((group) => ({ ...group }))
      copy.setDrawRange(source.drawRange.start, source.drawRange.count)
      geometries.set(source, copy)
    }
    return copy
  }
  // Openings are only queried for bounds, never triangles. A two-point geometry is sufficient.
  const boxGeometry = (geometry: BufferGeometry) => {
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const box = geometry.boundingBox
    const copy = new BufferGeometry()
    if (box && !box.isEmpty()) {
      copy.setAttribute(
        'position',
        new BufferAttribute(new Float32Array([...box.min.toArray(), ...box.max.toArray()]), 3),
      )
      copy.boundingBox = box.clone()
    }
    return copy
  }
  const copyRoot = (root: Object3D, opening = false, door = false): Object3D => {
    const cached = objects.get(root)
    if (cached) return cached
    root.updateWorldMatrix(true, true)
    const doorBox = new Box3()
    const inverse = root.matrixWorld.clone().invert()
    const visit = (source: Object3D, world: boolean): Object3D | null => {
      const mesh = source as Mesh
      let copy: Object3D
      // An architectural pane may use a curtain-wall material slot. Only treat
      // the entire mesh as a pane when every submaterial was tagged as glazing.
      const pane =
        opening &&
        mesh.isMesh &&
        (mesh.userData.slotId === 'glass' ||
          (Array.isArray(mesh.material)
            ? mesh.material.length > 0 &&
              mesh.material.every((m) => m.userData.isOpeningGlass === true)
            : mesh.material?.userData.isOpeningGlass === true))
      const slotId = pane ? 'glass' : source.userData.slotId
      if (mesh.isMesh && mesh.geometry && (!opening || pane)) {
        const material = Array.isArray(mesh.material)
          ? mesh.material.map(copyMaterial)
          : copyMaterial(mesh.material)
        const geometry =
          opening && !(mesh as BatchedMesh).isBatchedMesh
            ? boxGeometry(mesh.geometry)
            : copyGeometry(mesh.geometry)
        if ((mesh as BatchedMesh).isBatchedMesh || (mesh as InstancedMesh).isInstancedMesh) {
          copy = new Object3D()
          const batch = mesh as BatchedMesh
          const instanced = mesh as InstancedMesh
          const batchGeometries = new Map<number, BufferGeometry>()
          const count = batch.isBatchedMesh ? batch.maxInstanceCount : instanced.count
          for (let i = 0; i < count; i++) {
            if (batch.isBatchedMesh) {
              // Three exposes no active-id iterator; deleted/unallocated ids reject visibility reads.
              try {
                if (!batch.getVisibleAt(i)) continue
              } catch {
                continue
              }
            }
            let instanceGeometry = geometry
            if (batch.isBatchedMesh) {
              const id = batch.getGeometryIdAt(i)
              const range = batch.getGeometryRangeAt(id)
              if (!range) continue
              let part = batchGeometries.get(id)
              if (!part) {
                part = new BufferGeometry()
                part.setAttribute('position', geometry.getAttribute('position'))
                part.setIndex(geometry.index)
                part.setDrawRange(range.start, range.count)
                // Limit bounds to this geometry, not the whole batch's vertex storage.
                const box = new Box3(),
                  point = new Vector3()
                const position = geometry.getAttribute('position')
                for (let k = range.vertexStart; k < range.vertexStart + range.vertexCount; k++)
                  box.expandByPoint(point.fromBufferAttribute(position, k))
                part.boundingBox = box
                part.boundingSphere = box.getBoundingSphere(new Sphere())
                batchGeometries.set(id, part)
              }
              instanceGeometry = part
            }
            const instance = new Mesh(instanceGeometry, material)
            instance.userData = { slotId, roomRevision: ++revision }
            instance.layers.mask = source.layers.mask
            instance.matrixAutoUpdate = false
            if (batch.isBatchedMesh) batch.getMatrixAt(i, instance.matrix)
            else instanced.getMatrixAt(i, instance.matrix)
            copy.add(instance)
          }
        } else copy = new Mesh(geometry, material)
      } else copy = new Object3D()
      copy.name = source.name
      copy.matrixAutoUpdate = false
      copy.matrix.copy(world ? source.matrixWorld : source.matrix)
      copy.userData = { slotId, roomRevision: ++revision }
      copy.layers.mask = source.layers.mask
      if (opening && door && mesh.isMesh && mesh.geometry && !pane) {
        const instances = mesh as InstancedMesh | BatchedMesh
        const boundsOwner = 'boundingBox' in instances ? instances : mesh.geometry
        if (!boundsOwner.boundingBox) boundsOwner.computeBoundingBox()
        if (boundsOwner.boundingBox)
          doorBox.union(
            boundsOwner.boundingBox
              .clone()
              .applyMatrix4(inverse.clone().multiply(source.matrixWorld)),
          )
      }
      for (const child of source.children)
        if (child.visible) {
          const childCopy = visit(child, false)
          if (childCopy) copy.add(childCopy)
        }
      if (opening && !world && !(copy as Mesh).isMesh && !copy.children.length) return null
      return copy
    }
    const copy = visit(root, true)!
    if (!doorBox.isEmpty()) {
      const geometry = new BufferGeometry()
      geometry.setAttribute(
        'position',
        new BufferAttribute(
          new Float32Array([...doorBox.min.toArray(), ...doorBox.max.toArray()]),
          3,
        ),
      )
      geometry.boundingBox = doorBox
      copy.add(new Mesh(geometry, boundsMaterial))
    }
    copy.updateMatrixWorld(true)
    copy.userData.roomSourceId = root.uuid
    objects.set(root, copy)
    return copy
  }
  // Linked storeys share the copied triangle buffers and closed opening pose. Only their
  // matrices and cache identities differ. Snapshot meshes have no live callbacks or children.
  const placed = (source: Object3D, instance?: RoomInstance) => {
    if (!instance) return source
    const copy = source.clone()
    // A linked mesh at a different world pose cannot share the prototype's cache key.
    copy.traverse((part) => {
      part.userData.roomRevision = ++revision
    })
    copy.matrix.premultiply(instance.transform)
    copy.updateMatrixWorld(true)
    copy.userData.roomSourceId = `${instance.linkedLevelId}:${source.userData.roomSourceId}`
    return copy
  }
  const ray = new Raycaster()
  input.configureRaycaster?.(ray)
  const rayMask = ray.layers.mask
  const snapshot: RoomSceneInput = {
    ...input,
    configureRaycaster: (raycaster) => {
      raycaster.layers.mask = rayMask
    },
    bounds: input.bounds.clone(),
    levels: input.levels.map((level) => ({ ...level })),
    zones: [],
    walls: [],
    covers: [],
    openings: [],
    lamps: [],
  }
  const dispose = () => {
    const disposed = new Set<BufferGeometry>()
    for (const root of objects.values())
      root.traverse((object) => {
        const geometry = (object as Mesh).geometry
        if (geometry && !disposed.has(geometry)) {
          geometry.dispose()
          disposed.add(geometry)
        }
      })
    for (const geometry of geometries.values()) if (!disposed.has(geometry)) geometry.dispose()
    for (const material of materials.values()) material.dispose()
    boundsMaterial.dispose()
  }
  let complete = false
  try {
    for (const zone of input.zones) {
      snapshot.zones.push({
        ...zone,
        polygon: zone.polygon.map(([x, z]) => [x, z]),
        holes: zone.holes?.map((ring) => ring.map(([x, z]) => [x, z])),
      })
      yield
    }
    for (const wall of input.walls) {
      snapshot.walls.push({
        levelIndex: wall.levelIndex,
        object: placed(copyRoot(wall.object), wall.instance),
      })
      yield
    }
    for (const cover of input.covers) {
      const { instance, object, ...surface } = cover
      snapshot.covers.push({ ...surface, object: placed(copyRoot(object), instance) })
      yield
    }
    const openingKeys = new Map<string, number>()
    for (const opening of input.openings) {
      const restore = !objects.has(opening.object)
        ? restOpening?.(opening.object, opening.id)
        : undefined
      try {
        const object = placed(
          copyRoot(opening.object, true, opening.kind === 'door'),
          opening.instance,
        )
        // The live root of a document opening is rebuilt for every collection; its id is not.
        const { instance } = opening
        const key = instance ? `${instance.linkedLevelId}:${opening.id}` : opening.id
        const repeats = openingKeys.get(key) ?? 0
        openingKeys.set(key, repeats + 1)
        object.userData.roomSourceId = repeats ? `${key}#${repeats}` : key
        snapshot.openings.push({ id: opening.id, kind: opening.kind, object })
      } finally {
        restore?.()
      }
      yield
    }
    for (const lamp of input.lamps) {
      snapshot.lamps.push({
        ...lamp,
        position: lamp.position.clone(),
        color: lamp.color.clone(),
        spot: lamp.spot ? { ...lamp.spot, direction: lamp.spot.direction.clone() } : undefined,
      })
      yield
    }
    complete = true
    return { input: snapshot, dispose }
  } finally {
    if (!complete) dispose()
  }
}

/** Compare immutable snapshots inside the sliced job, never on prepare's critical path. */
export function* reuseRoomInputRevisions(
  input: RoomSceneInput,
  previous?: RoomSceneInput,
): Generator<void> {
  if (!previous) return
  const previousRoots = new Map<string, Object3D>()
  for (const entry of [...previous.walls, ...previous.covers, ...previous.openings])
    previousRoots.set(entry.object.userData.roomSourceId, entry.object)
  const seen = new Set<Object3D>()
  let checked = 0
  for (const { object } of [...input.walls, ...input.covers, ...input.openings]) {
    if (seen.has(object)) continue
    seen.add(object)
    matchRevisions(object, previousRoots.get(object.userData.roomSourceId))
    if ((++checked & 15) === 0) yield
  }
  if (checked > 0) yield
}

let revision = 0

function equalNumbers(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameGroups(
  a: ReadonlyArray<{ start: number; count: number; materialIndex?: number }>,
  b: ReadonlyArray<{ start: number; count: number; materialIndex?: number }>,
) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ga = a[i]!
    const gb = b[i]!
    if (ga.start !== gb.start || ga.count !== gb.count || ga.materialIndex !== gb.materialIndex)
      return false
  }
  return true
}

function sameMaterialSides(a: Material | Material[], b: Material | Material[]) {
  const aArr = Array.isArray(a)
  const bArr = Array.isArray(b)
  if (!aArr && !bArr) return a?.side === b?.side
  const left = aArr ? a : [a]
  const right = bArr ? b : [b]
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i]?.side !== right[i]?.side) return false
  return true
}

/** Exact comparisons against the last immutable snapshot also catch in-place buffer edits. */
function matchRevisions(object: Object3D, previous?: Object3D): boolean {
  let same =
    !!previous &&
    object.children.length === previous.children.length &&
    equalNumbers(object.matrixWorld.elements, previous.matrixWorld.elements) &&
    object.userData.slotId === previous.userData.slotId &&
    object.layers.mask === previous.layers.mask
  const mesh = object as Mesh,
    old = previous as Mesh | undefined
  if (mesh.isMesh) {
    const geometry = mesh.geometry,
      before = old?.geometry
    same =
      same &&
      !!before &&
      equalNumbers(
        geometry.getAttribute('position')?.array ?? [],
        before.getAttribute('position')?.array ?? [],
      ) &&
      equalNumbers(geometry.index?.array ?? [], before.index?.array ?? []) &&
      geometry.drawRange.start === before.drawRange.start &&
      geometry.drawRange.count === before.drawRange.count &&
      sameGroups(geometry.groups, before.groups) &&
      sameMaterialSides(mesh.material, old!.material)
  } else if (old?.isMesh) same = false
  for (let i = 0; i < object.children.length; i++)
    if (!matchRevisions(object.children[i]!, previous?.children[i])) same = false
  object.userData.roomRevision = same ? previous!.userData.roomRevision : ++revision
  return same
}
