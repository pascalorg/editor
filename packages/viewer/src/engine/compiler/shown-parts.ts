import { type BufferGeometry, Color, type Material, type Matrix4 } from 'three'
import { markHighlight, tintEmissive } from '../../lib/editor-highlight'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import type { Page } from './page-mesh'
import type { CompilerPrimitive } from './types'

export type DrawPreview = {
  geometry?: BufferGeometry
  material?: Material | Material[]
  castShadow?: boolean
  dispose?(): void
}

/** What is shown of a part instead of what its page was built with. Outlives the page. */
export class ShownParts {
  readonly nodeVisibility = new Map<string, { visible?: boolean; mask?: number }>()
  readonly storeyVisibility = new Map<string, { visible?: boolean; mask?: number }>()
  readonly inspectionMaterials = new Map<string, Material>()
  readonly overrides = new Map<string, Material>()
  readonly displayMaterials = new Map<string, Material>()
  readonly tints = new Map<string, { color: number; amount: number }>()
  private readonly tintMaterials = new WeakMap<Material, Map<string, Material>>()
  readonly previews = new Map<string, Matrix4>()
  readonly partMotions = new Map<string, Matrix4>()
  readonly drawPreviews = new Map<string, DrawPreview>()
  readonly presentation = new Map<string, Matrix4>()
  lifts?: ReadonlyMap<string, number>

  /** Whether a slot shows anything but what `buildPage` made of its part. */
  presented(key: string, entry: CompilerPrimitive, page: Page): boolean {
    return (
      entry.part.visible === false ||
      this.previews.has(key) ||
      this.partMotions.has(key) ||
      this.drawPreviews.has(key) ||
      this.overrides.has(key) ||
      this.displayMaterials.has(key) ||
      this.tints.has(key) ||
      this.inspectionMaterials.has(entry.nodeId) ||
      this.presentation.has(entry.nodeId) ||
      !!this.lifts?.has(entry.nodeId) ||
      this.nodeVisibility.has(entry.nodeId) ||
      this.mask(entry) !== page.mesh.layers.mask
    )
  }

  pose(entry: CompilerPrimitive) {
    const base = this.previews.get(entry.key) ?? entry.matrix
    const motion = this.partMotions.get(entry.key)
    const oriented = motion ? base.clone().multiply(motion) : base
    const presentation = this.presentation.get(entry.nodeId)
    const shown = presentation ? oriented.clone().premultiply(presentation) : oriented
    return this.lifted(entry.nodeId, shown)
  }

  lifted(nodeId: string, matrix: Matrix4): Matrix4 {
    const dy = this.lifts?.get(nodeId)
    if (!dy) return matrix
    const pose = matrix.clone()
    pose.elements[13]! += dy
    return pose
  }

  private tintedMaterial(base: Material, tint: { color: number; amount: number }): Material {
    let byKey = this.tintMaterials.get(base)
    if (!byKey) {
      byKey = new Map()
      this.tintMaterials.set(base, byKey)
    }
    const cacheKey = `${tint.color}:${tint.amount}`
    let cached = byKey.get(cacheKey)
    if (!cached) {
      cached = markHighlight(base.clone(), base)
      tintEmissive(cached, new Color(tint.color), tint.amount)
      byKey.set(cacheKey, cached)
    }
    return cached
  }

  resolveSlotMaterial(key: string, baseMaterial: Material): Material {
    const base = this.overrides.get(key) ?? this.displayMaterials.get(key) ?? baseMaterial
    const tint = this.tints.get(key)
    return tint ? this.tintedMaterial(base, tint) : base
  }

  mask(entry: CompilerPrimitive): number {
    const storey = this.storeyVisibility.get(entry.storeyId)?.mask ?? 1 << SCENE_LAYER
    const node = this.nodeVisibility.get(entry.nodeId)?.mask
    if (entry.part.metadata?.shadowOnly && storey && (node === undefined || node))
      return 1 << SHADOW_ONLY_LAYER
    if (node === undefined || node & (1 << SCENE_LAYER)) return storey
    if (storey & (1 << SCENE_LAYER)) return node
    return node & storey
  }
}
