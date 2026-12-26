import { yieldTask } from '../lib/yield-task'

/** Synchronous boundaries drain exactly the same passes as the cooperative loader. */
export function finishSteps<T>(work: Generator<void, T>): T {
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}

let visits = 0
/**
 * Whether a pass that only looks at a record should offer to stop here. Resuming nested
 * generators costs more than such a visit, so these passes do it once for many records.
 */
export const pauseDue = () => (++visits & 63) === 0

export type LoadTasks = {
  onTask?: (milliseconds: number) => void
  signal?: AbortSignal
  check?: () => void
  yieldTask?: () => Promise<void>
}

export async function runLoadSteps<T>(work: Generator<void, T>, options: LoadTasks): Promise<T> {
  const pause = options.yieldTask ?? yieldTask
  for (;;) {
    options.signal?.throwIfAborted()
    options.check?.()
    const start = performance.now()
    let step = work.next()
    for (let i = 1; !step.done && i < 4096 && performance.now() - start < 4; i++) step = work.next()
    options.onTask?.(performance.now() - start)
    if (step.done) return step.value
    await pause()
  }
}

export function* copyRecord<T>(
  nodes: Readonly<Record<string, T>>,
): Generator<void, Record<string, T>> {
  const copy: Record<string, T> = {}
  for (const id in nodes) {
    if (Object.hasOwn(nodes, id)) copy[id] = nodes[id]!
    if (pauseDue()) yield
  }
  return copy
}
