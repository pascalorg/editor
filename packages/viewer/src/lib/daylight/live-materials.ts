import type { Material } from 'three'

/**
 * Materials for as long as they live: one that is disposed of leaves by itself, so the set never
 * keeps it in memory. It listens to each of them until it leaves or the set is cleared.
 */
export class LiveMaterials extends Set<Material> {
  private readonly listeners = new Map<Material, () => void>()

  constructor(private readonly onDispose?: (material: Material) => void) {
    super()
  }

  override add(material: Material): this {
    if (this.has(material)) return this
    const listener = () => {
      this.delete(material)
      this.onDispose?.(material)
    }
    this.listeners.set(material, listener)
    material.addEventListener('dispose', listener)
    return super.add(material)
  }

  override delete(material: Material): boolean {
    const listener = this.listeners.get(material)
    if (listener) material.removeEventListener('dispose', listener)
    this.listeners.delete(material)
    return super.delete(material)
  }

  override clear(): void {
    for (const material of [...this]) this.delete(material)
  }
}
