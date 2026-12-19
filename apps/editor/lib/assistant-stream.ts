/**
 * Passes the stream through and calls `done` once it ends, however it ends: read to the end,
 * failed, or cancelled by the client. The turn lock is released there, so no outcome can hold it.
 */
export function releasedWhenDone<T>(
  source: ReadableStream<T>,
  done: () => void,
): ReadableStream<T> {
  const reader = source.getReader()
  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const { done: ended, value } = await reader.read()
        if (ended) {
          done()
          controller.close()
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        done()
        controller.error(error)
      }
    },
    cancel(reason) {
      done()
      return reader.cancel(reason)
    },
  })
}
