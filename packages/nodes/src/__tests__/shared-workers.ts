import type { DocumentWorkerPort } from '@pascal-app/core/document'

// Starting a scene's geometry workers takes far longer than building a small scene with them, so
// the scenes of a test file share them. A pool feeds its workers its whole document before the
// first job, as when the app opens another project, so nothing of the scene before is left.

// Bun's workers hold the process open until they are told not to.
type Shared = {
  worker: Worker & { ref?(): void; unref?(): void }
  asked: number
  answered: number
  broken: boolean
}
const idle = new Map<string, Shared[]>()

function started(worker: Worker): Shared {
  const shared: Shared = { worker, asked: 0, answered: 0, broken: false }
  // First to hear each answer, so whoever has the worker sees the count that includes it.
  worker.addEventListener('message', ({ data }) => {
    if (data?.hello) shared.answered++
  })
  for (const type of ['error', 'messageerror'])
    worker.addEventListener(type, () => {
      shared.broken = true
    })
  return shared
}

/** A worker under one pool: what it still says to the pool before is dropped. */
class WorkerInUse implements DocumentWorkerPort {
  private readonly shared: Shared
  private readonly key: string
  private readonly listeners: [string, (event: Event) => void][] = []
  private over = false

  constructor(
    url: string | URL,
    start: () => Worker,
    private readonly scene: Scene,
  ) {
    this.key = String(url)
    this.shared = idle.get(this.key)?.pop() ?? started(start())
    this.shared.worker.ref?.()
    this.addEventListener('message', ({ data }: MessageEvent) => {
      if (data?.hello) return
      if (!data?.error) scene.answers++
      else if (data.errorName !== 'StaleWorkerResultError') scene.failures.push(String(data.error))
    })
    for (const type of ['error', 'messageerror'])
      this.addEventListener(type, () => scene.failures.push(`${this.key} raised ${type}`))
  }

  addEventListener(type: string, listener: (event: never) => void) {
    const heard = (event: Event) => {
      if (type !== 'message' || this.shared.answered === this.shared.asked) listener(event as never)
    }
    this.listeners.push([type, heard])
    this.shared.worker.addEventListener(type, heard)
  }

  postMessage(message: { kind?: string }, transfer: Transferable[] = []) {
    if (message.kind === 'hello') this.shared.asked++
    this.shared.worker.postMessage(message, transfer)
  }

  terminate() {
    if (this.over) return
    this.over = true
    // The app goes on without a pool that gave up. A test must not: it would check nothing of it.
    if (!this.scene.closing) this.scene.failures.push(`${this.key} was given up`)
    for (const [type, listener] of this.listeners)
      this.shared.worker.removeEventListener(type, listener)
    if (this.shared.broken) this.shared.worker.terminate()
    else {
      this.shared.worker.unref?.()
      idle.set(this.key, [...(idle.get(this.key) ?? []), this.shared])
    }
  }
}

/** Two scenes can be open at once: the second shares the real workers, not the first one's. */
const realOf = new Map<typeof Worker, typeof Worker>()

type Scene = { closing: boolean; answers: number; failures: string[] }

/** Until `release`, what starts a worker gets one that an earlier scene left. */
export function shareWorkers() {
  const Real = realOf.get(globalThis.Worker) ?? globalThis.Worker
  if (typeof Real === 'undefined') throw new Error('These tests need workers')
  const scene: Scene = { closing: false, answers: 0, failures: [] }
  const Shared = new Proxy(Real, {
    construct: (_, [url, options]: [string | URL, WorkerOptions?]) => {
      const start = () => new Real(url, options)
      // The loader's reads a single scene and is ended then, by the loader: nothing to share.
      return String(url).includes('/load.worker.') ? start() : new WorkerInUse(url, start, scene)
    },
  })
  realOf.set(Shared, Real)
  globalThis.Worker = Shared
  return {
    /** How many builds the workers answered. */
    answers: () => scene.answers,
    /** Throws when a worker failed or was given up, which the app hides by building without it. */
    check() {
      if (scene.failures.length)
        throw new Error(`Geometry workers failed:\n${scene.failures.join('\n')}`)
    },
    /** The scene goes: its workers may be given back from here on. */
    close() {
      scene.closing = true
    },
    release() {
      scene.closing = true
      if (globalThis.Worker === Shared) globalThis.Worker = Real
    },
  }
}
