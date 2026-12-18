type Interval = [number, number]

/**
 * Keep short rows disjoint. A triangle can bridge several earlier spans, so
 * absorb all of them before deciding the row is too fragmented to scan.
 * For grilles and other long rows leave the rest to the final sort.
 */
export function addSpan(row: Interval[], lo: number, hi: number, epsilon: number) {
  if (row.length <= 8) {
    for (let i = 0; i < row.length; i++) {
      const current = row[i]!
      if (current[0] > hi + epsilon || lo > current[1] + epsilon) continue
      if (lo >= current[0] && hi <= current[1]) return
      current[0] = Math.min(lo, current[0])
      current[1] = Math.max(hi, current[1])
      // Earlier spans were disjoint, so only the incoming span can bridge them.
      // Walk backwards so the tail swapped into j has already been checked.
      for (let j = row.length - 1; j > i; j--) {
        const other = row[j]!
        if (other[0] > hi + epsilon || lo > other[1] + epsilon) continue
        current[0] = Math.min(current[0], other[0])
        current[1] = Math.max(current[1], other[1])
        row[j] = row[row.length - 1]!
        row.pop()
      }
      return
    }
  }
  row.push([lo, hi])
}

/** A span may bridge previously separate intervals, or arrive out of order. */
export function mergeSpans(row: Interval[], epsilon: number) {
  if (row.length < 2) return
  row.sort((a, b) => a[0] - b[0])
  let last = 0
  for (let i = 1; i < row.length; i++) {
    const current = row[i]!
    const prev = row[last]!
    if (current[0] <= prev[1] + epsilon) {
      prev[1] = Math.max(prev[1], current[1])
    } else {
      row[++last] = current
    }
  }
  row.length = last + 1
}
