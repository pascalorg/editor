// New kind-specific modules belong in nodes. Keep viewer independent of nodes.
// The compiled presentation and capture remain viewer-owned.
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  getEffectiveNode,
  isNativeWall,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { type Camera, type Material, type Object3D, Vector3 } from 'three'
import type { RenderCompiler } from '../../engine/compiler/render-compiler'
import { getMaterialTextureVersion } from '../../lib/materials'
import useViewer, { type WallMode } from '../../store/use-viewer'
import { wallCompilerHooks } from './compiler-hooks'
import type { WallFinishGeometryData } from './wall-finish-data'
import { resolveWallMaterialVariant, type WallMaterialVariant } from './wall-material-variant'
import {
  getHoverHighlightMaterials,
  getMaterialsForWall,
  getSelectionHighlightMaterials,
  normalizeWallMaterialsForUnderpinning,
  type WallMaterials,
  type WallMaterialsResolver,
} from './wall-materials'

/** Materialize a resolved variant from the wall's cached material set. */
export function materialsForVariant(variant: WallMaterialVariant, materials: WallMaterials) {
  switch (variant) {
    case 'visible':
      return materials.visible
    case 'invisible':
      return materials.invisible
    case 'translucent':
      return materials.translucent
    case 'delete-visible':
      return materials.deleteVisible
    case 'delete-invisible':
      return materials.deleteInvisible
    case 'delete-translucent':
      return materials.deleteTranslucent
    case 'selection-visible':
      return getSelectionHighlightMaterials(materials.visible)
    case 'selection-invisible':
      return getSelectionHighlightMaterials(materials.invisible)
    case 'selection-translucent':
      return getSelectionHighlightMaterials(materials.translucent)
    case 'hover-invisible':
      return getHoverHighlightMaterials(materials.invisible)
    default: {
      const exhaustive: never = variant
      return exhaustive
    }
  }
}

export const WALL_FACING_HYSTERESIS = 0.001

export function wallHiddenFromFacing(
  node: Pick<WallNode, 'frontSide' | 'backSide'>,
  mode: WallMode,
  negativeFacing: boolean,
): boolean {
  if (mode === 'up') return false
  if (mode === 'down') return true
  if (node.frontSide === 'interior' && node.backSide === 'interior') return true
  return negativeFacing
    ? node.frontSide === 'exterior' && node.backSide !== 'exterior'
    : node.backSide === 'exterior' && node.frontSide !== 'exterior'
}

export function wallFacingNegative(dot: number, previous: boolean | undefined): boolean {
  if (previous === undefined) return dot < 0
  return previous ? dot < WALL_FACING_HYSTERESIS : dot < -WALL_FACING_HYSTERESIS
}

/**
 * The walls the cutaway must leave in view because something on them is playing: a wall that is
 * moving in, going out or being edited, a wall that hosts an opening that is, and the walls under a
 * node that is (a facade part). The person's wall mode is not touched: these are stamped visible
 * for as long as they play, and the next frame after hides them again as the view wants.
 */
export function wallsInPlay(
  nodes: ReturnType<typeof useScene.getState>['nodes'],
  revealing: readonly string[],
): Set<string> {
  const walls = new Set<string>()
  if (revealing.length === 0) return walls
  const down = (id: string, depth: number) => {
    const node = nodes[id as AnyNodeId]
    if (!node) return
    if (isNativeWall(node)) walls.add(id)
    if (depth >= 4) return
    for (const child of (node as { children?: readonly string[] }).children ?? [])
      down(child, depth + 1)
  }
  for (const id of revealing) {
    // The wall itself, or an opening in it: the host stands visible while the opening plays.
    for (
      let node = nodes[id as AnyNodeId], guard = 0;
      node && guard < 16;
      node = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined, guard += 1
    )
      if (isNativeWall(node)) walls.add(node.id)
    // What stands under a node that plays rides with it.
    down(id, 0)
  }
  return walls
}

/**
 * The visible variant of a mesh's materials, kept on the object by the system that cuts it away, for
 * whoever must draw a copy of the mesh while the cutaway hides it (a deleted wall's ghost). Not in
 * `userData`: `Object3D.clone` copies that through JSON, which would serialize every material.
 */
export const visibleMaterialsOf = new WeakMap<Object3D, Material[]>()

const v = new Vector3()
export function getWallHideState(
  wallNode: WallNode,
  wallMesh: Object3D,
  wallMode: WallMode,
  cameraDir: Vector3,
): boolean {
  if (wallMode === 'up') return false
  if (wallMode === 'down') return true
  wallMesh.getWorldDirection(v)
  return wallHiddenFromFacing(wallNode, wallMode, v.dot(cameraDir) < 0)
}

export function resolveWallPalette(
  node: WallNode,
  finish?: WallFinishGeometryData,
  state: Pick<
    ReturnType<typeof useViewer.getState>,
    'shading' | 'textures' | 'colorPreset' | 'sceneTheme'
  > = useViewer.getState(),
  resolver?: WallMaterialsResolver,
) {
  const extension = wallCompilerHooks(node.type)
  const resolve = resolver ?? extension?.getWallMaterialsResolver?.() ?? getMaterialsForWall
  return normalizeWallMaterialsForUnderpinning(
    resolve(
      node,
      state.shading,
      state.textures,
      state.colorPreset,
      state.sceneTheme,
      useScene.getState().materials,
      finish?.refs,
      finish?.underpinning,
    ),
    finish?.refs.length ?? 0,
    finish?.underpinning,
  )
}

type Facing = { normal: Vector3; ids: Set<string>; negative: boolean; key: string }
type DisplayWall = {
  node: WallNode
  normal: Vector3
  negative?: boolean
  variant?: WallMaterialVariant
  palette: WallMaterials
  bands: Map<string, WallMaterials>
  stop: () => void
  facing?: Facing
}

/** Publication supplies the normal and palette once. Orbits only toggle draw instances. */
export class WallPresentation {
  private readonly records = new Map<string, DisplayWall>()
  private readonly changedIds = new Set<string>()
  private direction = new Vector3()
  private previous = useViewer.getState()
  private capture: boolean | undefined
  private force = false
  private readonly facings = new Map<string, Facing>()
  private textureVersion = getMaterialTextureVersion()
  private lastOrbit = -Infinity
  private timer?: ReturnType<typeof setTimeout>
  private wake?: () => void
  constructor(
    private readonly compiler: RenderCompiler,
    private readonly resolver?: WallMaterialsResolver,
  ) {}
  private remove(id: string) {
    const record = this.records.get(id)
    record?.stop()
    const facing = record?.facing
    if (facing?.ids.delete(id) && !facing.ids.size) this.facings.delete(facing.key)
    this.records.delete(id)
  }
  private orient(id: string, record: DisplayWall) {
    const root = this.compiler.standIns.get(id)
    if (root) record.normal.setFromMatrixColumn(root.matrixWorld, 2).normalize()
    const key = record.normal.toArray().join(',')
    if (record.facing?.key === key) return
    if (record.facing?.ids.delete(id) && !record.facing.ids.size)
      this.facings.delete(record.facing.key)
    let facing = this.facings.get(key)
    if (!facing) {
      facing = {
        key,
        ids: new Set(),
        normal: record.normal.clone(),
        negative: wallFacingNegative(record.normal.dot(this.direction), record.negative),
      }
      this.facings.set(key, facing)
    }
    record.facing = facing
    facing.ids.add(id)
  }
  reset() {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const id of this.records.keys()) this.remove(id)
    this.records.clear()
    this.changedIds.clear()
  }
  connect(requestFrame: () => void) {
    const before = (event?: { wholeWalls?: boolean }) => {
      this.capture = !!event?.wholeWalls
      this.force = true
      this.update()
    }
    const after = () => {
      this.capture = undefined
      this.force = true
      this.update()
    }
    const disconnectPalette = wallCompilerHooks('wall')?.subscribeWallMaterialsResolver?.(() => {
      for (const [id, record] of [...this.records]) this.changed(id, record.node)
      this.update()
      requestFrame()
    })
    emitter.on('thumbnail:before-capture', before)
    emitter.on('thumbnail:after-capture', after)
    this.wake = requestFrame
    return () => {
      disconnectPalette?.()
      emitter.off('thumbnail:before-capture', before)
      emitter.off('thumbnail:after-capture', after)
      this.reset()
    }
  }
  changed(id: string, node?: AnyNode) {
    if (!isNativeWall(node)) {
      this.remove(id)
      return
    }
    const key = this.compiler.identity.nodes.get(id)?.values().next().value
    const primitive = key ? this.compiler.identity.slots.get(key)?.primitive : undefined
    if (!primitive?.frame) {
      this.remove(id)
      return
    }
    const wall = getEffectiveNode(node)
    const finish = primitive.part.metadata?.wallFinish as WallFinishGeometryData | undefined
    const negative = this.records.get(id)?.negative
    this.remove(id)
    const palette = resolveWallPalette(wall, finish, undefined, this.resolver)
    const bands = new Map([[primitive.storeyId, palette]])
    for (const key of this.compiler.identity.nodes.get(id) ?? []) {
      const part = this.compiler.identity.slots.get(key)!.primitive
      if (!bands.has(part.storeyId))
        bands.set(
          part.storeyId,
          resolveWallPalette(
            wall,
            part.part.metadata?.wallFinish as WallFinishGeometryData | undefined,
            undefined,
            this.resolver,
          ),
        )
    }
    const record: DisplayWall = {
      node: wall,
      normal: new Vector3().setFromMatrixColumn(primitive.frame, 2).normalize(),
      negative,
      palette,
      bands,
      stop: this.compiler.onFrameChange(id, () => this.changedIds.add(id)),
    }
    this.records.set(id, record)
    this.changedIds.add(id)
    const root = this.compiler.standIns.get(id)
    if (root) {
      root.userData.wallFinish = finish
      // Other renderers can restore an old stamp after a preview. Queue that frame
      // for repair without rescanning every wall on a same-facing orbit.
      let stamp = root.userData.wallHidden
      Object.defineProperty(root.userData, 'wallHidden', {
        configurable: true,
        enumerable: true,
        get: () => stamp,
        set: (value: boolean) => {
          if (stamp !== value) this.changedIds.add(id)
          stamp = value
        },
      })
      visibleMaterialsOf.set(root, palette.visible)
    }
  }
  update(camera?: Camera) {
    const state = useViewer.getState(),
      previous = this.previous
    this.previous = state
    let all = this.force || state.wallMode !== previous.wallMode
    this.force = false
    if (camera && state.wallMode === 'cutaway') {
      const dir = camera.getWorldDirection(v)
      const now = performance.now()
      if (!this.direction.equals(dir)) {
        const remaining = 100 - (now - this.lastOrbit)
        if (!all && remaining > 0) {
          this.timer ??= setTimeout(() => {
            this.timer = undefined
            this.wake?.()
          }, remaining)
        } else {
          this.lastOrbit = now
          this.direction.copy(dir)
          // Parallel walls cross the silhouette together. An orbit visits normals,
          // then just the members of buckets that actually crossed.
          for (const facing of this.facings.values()) {
            const negative = wallFacingNegative(facing.normal.dot(dir), facing.negative)
            if (negative === facing.negative) continue
            facing.negative = negative
            for (const id of facing.ids) this.changedIds.add(id)
          }
        }
      }
    }
    const textureVersion = getMaterialTextureVersion()
    const texturesChanged = textureVersion !== this.textureVersion
    this.textureVersion = textureVersion
    if (
      texturesChanged ||
      state.selection.selectedIds !== previous.selection.selectedIds ||
      state.previewSelectedIds !== previous.previewSelectedIds ||
      state.hoveredId !== previous.hoveredId ||
      state.hoverHighlightMode !== previous.hoverHighlightMode
    ) {
      for (const snapshot of [state, previous]) {
        for (const id of snapshot.selection.selectedIds) this.changedIds.add(id)
        for (const id of snapshot.previewSelectedIds) this.changedIds.add(id)
        if (snapshot.hoveredId) this.changedIds.add(snapshot.hoveredId)
      }
    }
    if (state.nodesRevealing !== previous.nodesRevealing) all = true
    if (!all && !this.changedIds.size) return
    const selected = new Set([...state.selection.selectedIds, ...state.previewSelectedIds])
    const playing = wallsInPlay(useScene.document.retainedView().nodes, state.nodesRevealing)
    for (const id of all ? this.records.keys() : this.changedIds) {
      const record = this.records.get(id)
      if (!record) continue
      const root = this.compiler.standIns.get(id)
      const { node } = record
      if (!record.facing || this.changedIds.has(id)) this.orient(id, record)
      if (state.wallMode === 'cutaway') record.negative = record.facing!.negative
      const hidden =
        !this.capture &&
        wallHiddenFromFacing(node, state.wallMode, !!record.negative) &&
        !(state.wallMode === 'cutaway' && playing.has(id))
      const stamp = hidden && state.wallMode !== 'translucent'
      const repair = root && root.userData.wallHidden !== stamp
      if (repair) root.userData.wallHidden = stamp
      const variant = resolveWallMaterialVariant({
        hidden,
        translucentMode: !this.capture && state.wallMode === 'translucent',
        deleteHighlighted:
          this.capture === undefined &&
          state.hoverHighlightMode === 'delete' &&
          state.hoveredId === id,
        selectionHighlighted:
          this.capture === undefined && selected.has(node.id) && !node.faceRegions?.length,
        hoverHighlighted:
          this.capture === undefined &&
          state.hoverHighlightMode === 'default' &&
          state.hoveredId === id,
      })
      if (variant === record.variant && !texturesChanged && !repair) continue
      record.variant = variant
      const byBand = new Map<string, Material[]>()
      for (const key of this.compiler.identity.nodes.get(id) ?? []) {
        const entry = this.compiler.identity.slots.get(key)!.primitive
        let materials = byBand.get(entry.storeyId)
        if (!materials) {
          materials = materialsForVariant(
            variant,
            record.bands.get(entry.storeyId) ?? record.palette,
          )
          byBand.set(entry.storeyId, materials)
        }
        const index = entry.part.metadata?.paletteIndex
        if (typeof index === 'number')
          this.compiler.setDisplayMaterial(key, materials[index] ?? null)
        else if (!entry.part.metadata?.shadowOnly) {
          // Authored finishes and the trim solids share the host's cutaway film.
          const face = entry.part.materialSlot.startsWith('b') ? 2 : 1
          this.compiler.setDisplayMaterial(
            key,
            variant.endsWith('invisible') || variant.endsWith('translucent')
              ? (materials[face] ?? materials[0] ?? null)
              : variant === 'selection-visible'
                ? getSelectionHighlightMaterials([entry.material])[0]!
                : variant === 'delete-visible'
                  ? (materials[face] ?? null)
                  : null,
          )
        }
      }
    }
    this.changedIds.clear()
  }
}
