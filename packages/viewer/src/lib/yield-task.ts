/**
 * Macrotask continuations for budgeted main-thread work. Unlike a frame wait, a task resumes as
 * soon as the thread is free; the browser still renders between tasks when a frame is due.
 * Unlike `setTimeout(0)`, a message is not clamped to 4 ms once nested.
 */
const channel = typeof MessageChannel === 'undefined' ? undefined : new MessageChannel()
const queue: (() => void)[] = []
if (channel) {
  channel.port1.onmessage = () => {
    for (const task of queue.splice(0)) task()
  }
  // A waiting port must not keep a test process alive.
  ;(channel.port1 as { unref?: () => void }).unref?.()
}

export function postTask(task: () => void): void {
  if (!channel) {
    setTimeout(task, 0)
    return
  }
  queue.push(task)
  if (queue.length === 1) channel.port2.postMessage(null)
}

export function yieldTask(): Promise<void> {
  return new Promise((resolve) => postTask(resolve))
}
