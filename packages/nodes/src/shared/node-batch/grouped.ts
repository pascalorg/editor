import { acquirePlainGeometryBuffers } from '@pascal-app/viewer'
import { groupedGeometryToPlain, plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import type { BufferGeometry } from 'three'

const splits = new WeakMap<BufferGeometry, Map<number, BufferGeometry>>()

/** Draw-only splits retain the original grouped source for hits, paint and export. */
export function splitGroupedGeometry(source: BufferGeometry): Map<number, BufferGeometry> {
  const previous = splits.get(source)
  if (previous) return previous
  const slots = Array.from(
    { length: 1 + Math.max(0, ...source.groups.map((group) => group.materialIndex ?? 0)) },
    (_, i) => ({ slotId: String(i) }),
  )
  const input = {
    node: { type: 'grouped' },
    deps: {},
    detail: 'high' as const,
    depsVersion: 'batch',
  }
  const plain = groupedGeometryToPlain(source, input, slots)
  const result = new Map<number, BufferGeometry>()
  const releases: (() => void)[] = []
  for (let i = 0; i < slots.length; i++) {
    const parts = plain.parts.filter((part) => part.materialSlot === String(i))
    if (!parts.length) continue
    const merged = plainToGroupedGeometry({ ...plain, parts })
    merged.clearGroups()
    const combined = groupedGeometryToPlain(merged, input, [{ slotId: 'body' }])
    merged.dispose()
    const lease = acquirePlainGeometryBuffers(combined.parts[0]!)
    releases.push(lease.release)
    result.set(i, lease.geometry)
  }
  const dispose = () => {
    source.removeEventListener('dispose', dispose)
    splits.delete(source)
    for (const release of releases) release()
  }
  source.addEventListener('dispose', dispose)
  splits.set(source, result)
  return result
}
