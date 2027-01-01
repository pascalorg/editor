import type { BufferGeometry } from 'three'

/** What the dense grounds of far clusters may keep on the GPU while their coarse tier is drawn. */
const MAX_RESTING_BYTES = 32 * 1024 ** 2

function bytesOf({ index, attributes }: BufferGeometry): number {
  let bytes = index?.array.byteLength ?? 0
  for (const { array } of Object.values(attributes)) bytes += array.byteLength
  return bytes
}

/**
 * The dense geometry of the clusters that show their coarse tier. A camera that comes back finds
 * the same ground already on the GPU, instead of merging and copying megabytes again. Whoever
 * changes a tile drops its cluster here first.
 */
export class RestingGeometry {
  private readonly resting = new Map<string, BufferGeometry>()
  private bytes = 0

  /** Returns false when there is no room: the geometry stays with the caller, to dispose. */
  keep(key: string, geometry: BufferGeometry): boolean {
    this.drop(key)
    const bytes = bytesOf(geometry)
    if (this.bytes + bytes > MAX_RESTING_BYTES) return false
    this.bytes += bytes
    this.resting.set(key, geometry)
    return true
  }

  /** Hands the geometry back to the caller, who owns it from here. */
  take(key: string): BufferGeometry | undefined {
    const geometry = this.resting.get(key)
    if (geometry) {
      this.resting.delete(key)
      this.bytes -= bytesOf(geometry)
    }
    return geometry
  }

  drop(key: string): void {
    this.take(key)?.dispose()
  }

  clear(): void {
    for (const key of [...this.resting.keys()]) this.drop(key)
  }
}
