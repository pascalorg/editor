/**
 * Macrotask continuations for budgeted main-thread work. Unlike a frame wait, a task resumes as
 * soon as the thread is free; the browser still renders between tasks when a frame is due.
 * Unlike `setTimeout(0)`, a message is not clamped to 4 ms once nested.
 */
const channel = typeof MessageChannel === 'undefined' ? undefined : new MessageChannel()
const queue: (() => void)[] = []
let running = false
if (channel) {
  channel.port1.onmessage = () => {
    running = true
    const task = queue.shift()
    try {
      task?.()
    } finally {
      running = false
      if (queue.length) channel.port2.postMessage(null)
    }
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
  if (!running && queue.length === 1) channel.port2.postMessage(null)
}

export function yieldTask(): Promise<void> {
  return new Promise((resolve) => postTask(resolve))
}
