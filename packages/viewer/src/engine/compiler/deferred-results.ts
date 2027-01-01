import type { Revision } from '@pascal-app/core/document'

type Host = {
  revision(): Revision
  /** Whether what was made for that revision still counts. */
  accepts(revision: Revision): boolean
  /** Whether results are taken as they come, however many there are. */
  immediate(): boolean
  /** Runs it on a frame that has room for it, unless the signal aborts first. */
  enqueue(signal: AbortSignal, run: () => void): void
}

/**
 * What is left to do on this thread once a worker has answered. Answers can arrive together in one
 * task, and expanding all of them there would hold up the frame.
 */
export class DeferredResults {
  private readonly waiting = new Map<() => void, AbortController>()

  constructor(private readonly host: Host) {}

  get size() {
    return this.waiting.size
  }

  admit<T>(run: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.host.immediate()) {
        resolve(run())
        return
      }
      const revision = this.host.revision()
      const finish = () => {
        const queued = this.waiting.get(finish)
        if (!queued) return
        this.waiting.delete(finish)
        queued.abort()
        if (!this.host.accepts(revision)) {
          const stale = new Error('Compiler result superseded')
          stale.name = 'StaleWorkerResultError'
          reject(stale)
          return
        }
        try {
          resolve(run())
        } catch (error) {
          reject(error)
        }
      }
      this.queue(finish)
    })
  }

  private queue(finish: () => void): void {
    const controller = new AbortController()
    this.waiting.set(finish, controller)
    this.host.enqueue(controller.signal, finish)
  }

  /** Queues again, in the same order: the frame queue drops what an earlier revision queued. */
  requeue(): void {
    for (const [finish, queued] of [...this.waiting]) {
      queued.abort()
      this.queue(finish)
    }
  }

  /** Ends the wait of all of them, those no longer accepted with an error. */
  settle(): void {
    for (const finish of [...this.waiting.keys()]) finish()
  }
}
