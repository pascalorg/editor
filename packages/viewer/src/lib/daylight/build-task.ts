/** One cancellable event-loop turn; never uses a render callback or a microtask loop. */
export function scheduleDaylightTask(callback: () => void, delay = 0): () => void {
  delay = Math.max(1, delay)
  const scheduler = (
    globalThis as typeof globalThis & {
      scheduler?: {
        postTask: (
          callback: () => void,
          options: { priority: 'user-visible'; signal: AbortSignal; delay: number },
        ) => Promise<void>
      }
    }
  ).scheduler
  if (scheduler?.postTask) {
    const controller = new AbortController()
    void scheduler
      .postTask(callback, { priority: 'user-visible', signal: controller.signal, delay })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) console.error('[daylight] Task failed', error)
      })
    return () => controller.abort()
  }
  const channel = new MessageChannel()
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    clearTimeout(timer)
    channel.port1.onmessage = null
    channel.port1.close()
    channel.port2.close()
  }
  channel.port1.onmessage = () => {
    cancel()
    callback()
  }
  timer = setTimeout(() => channel.port2.postMessage(null), delay)
  return cancel
}
