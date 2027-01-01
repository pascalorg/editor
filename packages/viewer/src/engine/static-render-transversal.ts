import type { InstancedMesh, Matrix4, Mesh, Object3D } from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { pageContents } from './compiler/page-contents'
import { isLiveSubtree } from './static-render-dynamic-consolidate'
import type { FrameView } from './static-render-steady'
import {
  type BakedSlice,
  COLOR_LAYERS,
  type DisabledClip,
  type LiveEntry,
  MOVING_PART,
  ROOT_SLICE,
} from './static-render-types'

const DRAWN_LAYERS = COLOR_LAYERS | (1 << SHADOW_ONLY_LAYER)

/**
 * A mesh with a copy in a cross-storey mesh: a compiled page, an item batch, a
 * linked template, or an opaque part of a transversal. Its owner keeps rewriting the original,
 * which draws again whenever it stops reading as it did when copied.
 */
export type DynamicSource = {
  mesh: Mesh
  levelId: string
  compiled: boolean
  world: Matrix4
  state: unknown[]
}

/** Where `readState` puts the layer mask. */
const MASK_AT = 3

/** Lists everything an owner can rewrite in place. `out` is reused, so checking never allocates. */
function readState(mesh: Mesh, compiled: boolean, out: unknown[]): unknown[] {
  const { geometry, material, parent } = mesh
  const { index, attributes, drawRange, groups } = geometry
  const page = pageContents(mesh)
  // The parts a page hands to draws of their own change its version. Others only gain a sibling.
  const siblings = compiled && !page ? parent?.children.length : 0
  out.length = 0
  out.push(parent, siblings, mesh.children.length, mesh.layers.mask)
  out.push(mesh.castShadow, mesh.receiveShadow, mesh.renderOrder)
  out.push(geometry, index, index?.version, drawRange.start, drawRange.count)
  for (const name in attributes) {
    const attribute = attributes[name]!
    out.push(attribute, 'data' in attribute ? attribute.data.version : attribute.version)
  }
  if (Array.isArray(material)) {
    for (let i = 0; i < material.length; i++) out.push(material[i])
    for (let i = 0; i < groups.length; i++) {
      out.push(groups[i]!.start, groups[i]!.count, groups[i]!.materialIndex)
    }
  } else out.push(material)
  if ('isInstancedMesh' in mesh) {
    const { count, instanceMatrix, instanceColor } = mesh as InstancedMesh
    out.push(count, instanceMatrix, instanceMatrix.version, instanceColor)
  }
  if (page) out.push(page, page.version)
  return out
}

export function createDynamicSource(mesh: Mesh, levelId: string, compiled: boolean): DynamicSource {
  const world = mesh.matrixWorld.clone()
  return { mesh, levelId, compiled, world, state: readState(mesh, compiled, []) }
}

const _state: unknown[] = []

export function isIntact(source: DynamicSource, evenHeld = false): boolean {
  const { mesh, compiled, world, state } = source
  if (mesh.matrixWorldNeedsUpdate) mesh.updateWorldMatrix(true, false)
  if (!mesh.matrixWorld.equals(world)) return false
  readState(mesh, compiled, _state)
  if (_state.length !== state.length) return false
  for (let i = 0; i < state.length; i++) {
    if (_state[i] !== state[i] && !(evenHeld && i === MASK_AT)) return false
  }
  return true
}

/** Whether the copy of `source` fits again as soon as its owner reveals it. */
export function willBeIntact(source: DynamicSource): boolean {
  let top: Object3D = source.mesh
  while (top.parent) top = top.parent
  return 'isScene' in top && isIntact(source, true)
}

/**
 * Replaces `out` with the storey sources whose merged copy stands in for them this frame.
 * `collectTransversal` adds those of the transversals, which belong to no storey. The batched pages
 * of the compiler say themselves what a publication has changed.
 */
export function findIntactSources(
  sources: readonly DynamicSource[],
  view: FrameView,
  visibleLevels: ReadonlySet<string>,
  compilerChanged: boolean,
  out: Set<Object3D>,
): void {
  out.clear()
  for (const source of sources) {
    const { mesh, levelId } = source
    if (levelId !== ROOT_SLICE && !visibleLevels.has(levelId)) continue
    const page = pageContents(mesh)
    if ((source.compiled && compilerChanged && !page) || !view.shows(mesh)) continue
    if (isIntact(source)) {
      out.add(mesh)
      view.copies.push(source)
    } else if (!page) view.uncopied++
  }
}

const clipOf = (root: Object3D) => root.userData.transversalClipGroup as DisabledClip | undefined

const isDrawable = (node: Object3D) =>
  'isMesh' in node ||
  'isLine' in node ||
  'isPoints' in node ||
  'isSprite' in node ||
  'isLight' in node

/**
 * Splits the visible content of a transversal into the meshes `take` accepts and the subtrees that
 * must be submitted whole. Every drawable lands in exactly one of them, whatever its owner
 * attached, detached or recreated since the bake.
 */
function partition(
  node: Object3D,
  clip: Object3D,
  shows: (node: Object3D) => boolean,
  take: (mesh: Object3D) => boolean,
  native: (node: Object3D, whole: boolean) => void,
): void {
  if (!shows(node)) return
  // Three resets the group order at every group, so only a plain one can be opened.
  const whole =
    (node === clip ? node.renderOrder !== 0 : isLiveSubtree(node)) ||
    node.userData.linkedVisual === true ||
    MOVING_PART.test(node.name)
  const drawn = (node.layers.mask & DRAWN_LAYERS) !== 0
  // A storey display hides the mesh it slices and hangs the slices under it.
  if (whole || (drawn && isDrawable(node))) {
    if (!whole && take(node)) return
    if (drawn || node.children.length > 0) native(node, whole || node.children.length > 0)
    return
  }
  for (const child of node.children) partition(child, clip, shows, take, native)
}

export type TransversalMesh = { mesh: Mesh; entry: LiveEntry }

/** Lists the still meshes under the live transversal roots of `slice`. */
export function listTransversalMeshes({ liveObjects }: BakedSlice): TransversalMesh[] {
  const found: TransversalMesh[] = []
  for (const entry of liveObjects) {
    const clip = clipOf(entry.object)
    if (!clip?.isClippingGroup || entry.object !== entry.source) continue
    const take = (node: Object3D) => {
      if ('isMesh' in node) found.push({ mesh: node as Mesh, entry })
      return true
    }
    partition(
      entry.object,
      clip,
      (node) => node.visible,
      take,
      () => {},
    )
  }
  return found
}

/**
 * Submits what a transversal still draws itself and marks the rest intact. Returns false when the
 * caller must submit the root as it is: a merged copy ignores the clipping planes of its source.
 */
export function collectTransversal(
  { object: root, merged }: LiveEntry,
  view: FrameView,
  intact: Set<Object3D>,
  submit: (object: Object3D) => void,
): boolean {
  const clip = clipOf(root)
  if (!clip) return false
  const cut = () => Boolean(clip.enabled && clip.clippingPlanes?.length)
  if (view.read(cut)) return false
  // Owners pose nested parts without flagging the root.
  root.updateWorldMatrix(true, true)
  const native: Object3D[] = []
  let found = 0
  const take = (node: Object3D) => {
    const source = merged?.get(node)
    if (!source || !isIntact(source)) return false
    intact.add(node)
    view.copies.push(source)
    found++
    return true
  }
  partition(
    root,
    clip,
    (node) => view.shows(node),
    take,
    (node, whole) => {
      native.push(node)
      if (whole) view.moves(node)
      else {
        view.natives.add(node)
        view.uncopy(node)
      }
    },
  )
  if (found === 0) return false
  for (const node of native) submit(node)
  return true
}
