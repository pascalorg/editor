import type { Claim, StoreyBucket } from './static-render-cross-storey'

/** Originals stay resident next to their merged copy, so every copied byte is an extra upload. */
const MAX_DYNAMIC_TOTAL_BYTES = 18 * 1024 * 1024
/** Shares of the above, so neither the transversals nor the storeys can crowd out the other. */
const MAX_TRANSVERSAL_COPY_BYTES = 10 * 1024 * 1024
const MAX_STOREY_COPY_BYTES = 10 * 1024 * 1024
/**
 * For the batched pages, which cost a draw for each part. A copy holds a repeated part once per
 * instance, so a page of dense parts can cost far more than it saves.
 */
const MAX_PAGE_COPY_BYTES = 64 * 1024 * 1024

export function groupClaims(claims: readonly Claim[]): Map<string, StoreyBucket[]> {
  const groups = new Map<string, StoreyBucket[]>()
  for (const entry of claims.flatMap(({ entries }) => entries)) {
    const key = entry.copy!.group
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  return groups
}

/** Drops the claims a merged draw would not pay for, until those left all share one. */
function keepShared(claims: Claim[]): Claim[] {
  const shared = new Set<string>()
  for (const [key, entries] of groupClaims(claims)) {
    const meshes = new Set(entries.map(({ bucket }) => bucket.sources[0]!.sourceMesh))
    if (meshes.size > 1) shared.add(key)
  }
  const isShared = ({ copy }: StoreyBucket) => shared.has(copy!.group)
  // A transversal has no storey to cull with, so one shared material already saves a draw.
  const kept = claims.filter(
    ({ batched, candidate, entries }) =>
      batched || (candidate.transversal ? entries.some(isShared) : entries.every(isShared)),
  )
  return kept.length === claims.length ? kept : keepShared(kept)
}

/** Only what will be merged may spend the budget, smallest first: each source saves its draws. */
export function affordClaims(claims: Claim[]): Claim[] {
  let total = MAX_DYNAMIC_TOTAL_BYTES
  const left = {
    page: MAX_PAGE_COPY_BYTES,
    storey: MAX_STOREY_COPY_BYTES,
    transversal: MAX_TRANSVERSAL_COPY_BYTES,
  }
  const affordable = keepShared(claims)
    .sort((a, b) => a.bytes - b.bytes)
    .filter(({ batched, candidate, bytes }) => {
      const share = batched ? 'page' : candidate.transversal ? 'transversal' : 'storey'
      if (bytes > left[share] || (!batched && bytes > total)) return false
      left[share] -= bytes
      if (!batched) total -= bytes
      return true
    })
  return keepShared(affordable)
}
