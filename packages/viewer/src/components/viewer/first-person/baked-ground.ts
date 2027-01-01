import type { Ring } from '@pascal-app/core'
import { Box3, BoxGeometry, BufferGeometry, Matrix4, type Object3D, Vector3 } from 'three'
import type { BakedOutline, BakedSiteGround, BakedWalkExtras } from './baked-walk-extras'
import type { GroundHole } from './ground-hole-rims'
import { cutGroundCollider } from './ground-holes'

const PLATE_THICKNESS = 0.08
const GROUND_SIZE = 2000
/** A floor within a millimetre of the ground is the ground. */
const GROUND_TOLERANCE = 1e-3

const extrasOf = (object: Object3D) => object.userData as BakedWalkExtras

/** Effective visibility — an invisible ancestor hides the whole subtree. */
export function isEffectivelyVisible(object: Object3D) {
  let current: Object3D | null = object
  while (current) {
    if (!current.visible) return false
    current = current.parent
  }
  return true
}

const isSiteObject = (object: Object3D) => {
  const data = object.userData as BakedWalkExtras & { kind?: string }
  return data.kind === 'site' || data.siteGround !== undefined
}

const siteIdOf = (object: Object3D): string | null => {
  const { pascalId } = object.userData as { pascalId?: unknown }
  if (typeof pascalId === 'string' && pascalId.length > 0) return pascalId
  return object.name || null
}

/** The Site ancestor that owns `object`, or null when exported without a Site. */
function owningSiteOf(object: Object3D): Object3D | null {
  let current: Object3D | null = object.parent
  while (current) {
    if (isSiteObject(current)) return current
    current = current.parent
  }
  return null
}

type CollectedOpening = {
  object: Object3D
  outlines: readonly BakedOutline[]
  ancestorSite: Object3D | null
  ownerSiteId: string | null | undefined
}

/** Openings owned by `target` (a Site object, or `scene` when no Site exists), in the metres of `frame`. */
function openingsForScope(
  allOpenings: readonly CollectedOpening[],
  target: Object3D | null,
  scene: Object3D,
  frame: Matrix4,
): BakedOutline[] {
  if (!target) return []
  const targetIsScene = target === scene
  const targetId = targetIsScene ? null : siteIdOf(target)
  const openings: BakedOutline[] = []
  const toFrame = frame.clone().invert()
  for (const { object, outlines, ancestorSite, ownerSiteId } of allOpenings) {
    const matches = targetIsScene
      ? ownerSiteId === undefined || ownerSiteId === null
      : ownerSiteId !== undefined
        ? ownerSiteId !== null && ownerSiteId === targetId
        : ancestorSite === target
    if (!matches) continue
    const matrix = toFrame.clone().multiply(object.matrixWorld)
    for (const outline of outlines)
      openings.push(outline.map((at) => new Vector3(...at).applyMatrix4(matrix).toArray()))
  }
  return openings
}

const inPlan = (outline: BakedOutline): Ring => outline.map(([x, , z]) => [x, z])

/** Those with a part below `y`: a plate at that height would hold a walker over their floor. */
const below = (openings: readonly BakedOutline[], y: number): Ring[] =>
  openings
    .filter((outline) => outline.some(([, floor]) => floor < y - GROUND_TOLERANCE))
    .map(inPlan)

/**
 * A thin position-only plate, open over `holes`. `shape` takes a square of one metre, at the height
 * of the plate's top, to where it lies in the metres of `frame`, which the holes are in too.
 */
function plateGeometry(shape: Matrix4, holes: readonly Ring[], frame: Matrix4): BufferGeometry {
  const box = new BoxGeometry(1, PLATE_THICKNESS, 1).toNonIndexed()
  box.translate(0, -PLATE_THICKNESS / 2, 0).applyMatrix4(shape)
  const cut = cutGroundCollider(
    box,
    holes.map((ring): GroundHole => ({ ring })),
  )
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', cut.getAttribute('position'))
  return geometry.applyMatrix4(frame)
}

/** The ground round `center`, a place in the world, at the height `y` of `frame`. */
function groundPlate(center: Vector3, y: number, holes: readonly Ring[], frame: Matrix4) {
  const { x, z } = center.clone().applyMatrix4(frame.clone().invert())
  const shape = new Matrix4().makeScale(GROUND_SIZE, 1, GROUND_SIZE).setPosition(x, y, z)
  return plateGeometry(shape, holes, frame)
}

/** The plate of a level that has no floor of its own, open only over what is dug in its own Site. */
function levelPlate(
  level: Object3D,
  outline: BakedOutline,
  allOpenings: readonly CollectedOpening[],
  scope: Object3D | null,
  scene: Object3D,
) {
  const [a, b, c, d] = outline.map((at) => new Vector3(...at))
  if (!a || !b || !c || !d) return null
  const shape = new Matrix4()
    .makeBasis(b.clone().sub(a), new Vector3(0, 1, 0), d.clone().sub(a))
    .setPosition(a.add(c).multiplyScalar(0.5))
  const frame = level.matrixWorld
  const holes = below(openingsForScope(allOpenings, scope, scene, frame), 0)
  return plateGeometry(shape, holes, frame)
}

/**
 * The ground that no mesh of the file is, as the live walk has it (`createSiteGroundColliderGeometry`):
 * a wide plate at the datum of each Site. Ground with a shape is in the file as it is drawn, and a
 * plate across it would bury whoever walks where it is low: there the plate lies under all of it, to
 * catch who steps past its edge, and the datum goes on only past the lot.
 *
 * A file that says nothing of its ground, one written before it did or a building alone, has one plate
 * at its lowest level, or at the Site's datum under a house that stands over that.
 */
export function bakedGroundPlates(
  scene: Object3D,
  geometries: readonly BufferGeometry[],
): BufferGeometry[] {
  const bounds = new Box3()
  for (const geometry of geometries) {
    geometry.computeBoundingBox()
    if (geometry.boundingBox) bounds.union(geometry.boundingBox)
  }
  if (bounds.isEmpty()) return []
  const center = bounds.getCenter(new Vector3())

  const plates: BufferGeometry[] = []
  const allOpenings: CollectedOpening[] = []
  const pendingSites: Array<{ object: Object3D; siteGround: BakedSiteGround }> = []
  const pendingLevels: Array<{
    object: Object3D
    outline: BakedOutline
    siteId: string | null | undefined
  }> = []
  const sitesById = new Map<string, Object3D>()
  let hasSite = false
  let told = false
  let lowest = Number.POSITIVE_INFINITY
  scene.traverse((object) => {
    const { kind, pascalId } = object.userData as { kind?: string; pascalId?: string }
    const { groundOpenings, groundOpeningsSiteId, siteGround, floorPlate, floorPlateSiteId } =
      extrasOf(object)
    if (isSiteObject(object)) {
      hasSite = true
      if (typeof pascalId === 'string') sitesById.set(pascalId, object)
      if (object.name) sitesById.set(object.name, object)
    }
    if (kind === 'level' || kind === 'site')
      lowest = Math.min(lowest, object.getWorldPosition(new Vector3()).y)
    if (siteGround !== undefined) told = true
    if (!isEffectivelyVisible(object)) return
    if (groundOpenings)
      allOpenings.push({
        object,
        outlines: groundOpenings,
        ancestorSite: owningSiteOf(object),
        ownerSiteId: groundOpeningsSiteId,
      })
    if (siteGround) pendingSites.push({ object, siteGround })
    if (floorPlate) pendingLevels.push({ object, outline: floorPlate, siteId: floorPlateSiteId })
  })
  for (const { object, siteGround } of pendingSites) {
    const { y, open, lot } = siteGround
    const openings = openingsForScope(allOpenings, object, scene, object.matrixWorld)
    const add = (height: number, holes: Ring[]) =>
      plates.push(
        groundPlate(center, height, [...holes, ...below(openings, height)], object.matrixWorld),
      )
    add(y, open)
    if (lot) add(0, [...open, lot])
  }
  const usableSite = (site: Object3D | null | undefined): Object3D | null => {
    if (!site || !isEffectivelyVisible(site)) return null
    if (told && !extrasOf(site).siteGround) return null
    return site
  }
  for (const { object, outline, siteId } of pendingLevels) {
    const scope =
      siteId === null
        ? null
        : typeof siteId === 'string'
          ? usableSite(sitesById.get(siteId))
          : (usableSite(owningSiteOf(object)) ?? (hasSite ? null : scene))
    const plate = levelPlate(object, outline, allOpenings, scope, scene)
    if (plate) plates.push(plate)
  }
  if (told) return plates

  const y = Number.isFinite(lowest) ? lowest : bounds.min.y
  const world = new Matrix4()
  return [
    ...plates,
    groundPlate(center, y, below(openingsForScope(allOpenings, scene, scene, world), y), world),
  ]
}
