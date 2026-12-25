/** Synchronous boundaries drain exactly the same passes as the cooperative loader. */
export function finishSteps<T>(work: Generator<void, T>): T {
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}

export type LoadTasks = {
  onTask?: (milliseconds: number) => void
  signal?: AbortSignal
  check?: () => void
  yieldTask?: () => Promise<void>
}

export async function runLoadSteps<T>(work: Generator<void, T>, options: LoadTasks): Promise<T> {
  const pause = options.yieldTask ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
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
    yield
  }
  return copy
}
