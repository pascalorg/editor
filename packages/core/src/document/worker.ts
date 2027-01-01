import { yieldTask as nextTask } from '../lib/yield-task'
import { isElementNode } from '../schema/element-classes'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { SceneDocument } from './scene-document'
import { sameRevision } from './serialization'
import type { DocumentCommit, DocumentPatch, Revision } from './types'

export interface DocumentWorkerPort {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void
  terminate(): void
}
export type DocumentWorkerMessage<I> =
  | { kind: 'hello' }
  | { kind: 'begin'; snapshot: Omit<SceneSnapshot, 'nodes'>; generation: number }
  | { kind: 'nodes'; nodes: AnyNode[] }
  | {
      kind: 'rows'
      id: AnyNodeId
      rows: NonNullable<import('../schema/nodes/element').ElementNode['placements']>['rows']
    }
  | { kind: 'ready'; revision: Revision }
  | { kind: 'patch'; load?: boolean; base: Revision; revision: Revision; patch: DocumentPatch }
  | { kind: 'job'; id: number; revision: Revision; input: I }
export type DocumentWorkerResult<O> = {
  id: number
  revision: Revision
  output?: O
  /** Worker time spent building the output, for pool stats. */
  ms?: number
  error?: string
  errorName?: string
  generation?: number
  reseed?: boolean
  /** Answers `hello`: the worker script evaluated and its handler is listening. */
  hello?: true
}

export class StaleWorkerResultError extends Error {
  constructor() {
    super('Document changed while the worker was building')
    this.name = 'StaleWorkerResultError'
  }
}

/**
 * A worker whose script fails to evaluate may never report an `error` event (a bundler can run
 * the entry inside a promise). After seeding, two unanswered probes allow main-thread fallback.
 */
export const DOCUMENT_WORKER_HANDSHAKE_MS = 10_000

export const documentWorkerCount = (cores = 4): number =>
  Math.max(2, Math.min(4, Math.floor(cores / 2)))

/** Runs inside a worker. The document is fed once, then only exact committed writes cross over. */
export function createDocumentWorkerHandler<I, O>(
  build: (document: SceneDocument, input: I) => O,
  deliver: (result: DocumentWorkerResult<O>, transfer: Transferable[]) => void,
  transfer: (output: O) => Transferable[] = () => [],
): (message: DocumentWorkerMessage<I>) => void {
  const document = new SceneDocument(undefined, { replica: true })
  let snapshot: SceneSnapshot | undefined
  let revision: Revision | undefined
  let failure: string | undefined
  let generation = 0
  let reseedRequested = false
  const send = (result: DocumentWorkerResult<O>, transfers: Transferable[]) =>
    deliver({ ...result, generation }, transfers)
  const requestReseed = (revision: Revision, error: string) => {
    if (reseedRequested) return
    reseedRequested = true
    send({ id: 0, revision, error, reseed: true }, [])
  }
  return (message) => {
    try {
      switch (message.kind) {
        case 'hello':
          send({ id: 0, revision: revision ?? { epoch: '', sequence: 0 }, hello: true }, [])
          break
        case 'begin':
          generation = message.generation
          reseedRequested = false
          snapshot = { ...message.snapshot, nodes: {} }
          revision = undefined
          failure = undefined
          break
        case 'nodes':
          if (!snapshot) throw new Error('Worker snapshot has not started')
          for (const node of message.nodes) snapshot.nodes[node.id] = node
          break
        case 'rows': {
          const node = snapshot?.nodes[message.id]
          if (!isElementNode(node) || !node.placements)
            throw new Error('Missing placement table during worker hydration')
          node.placements.rows.push(...message.rows)
          break
        }
        case 'ready':
          if (!snapshot) throw new Error('Worker snapshot has not started')
          document.load(snapshot)
          snapshot = undefined
          revision = message.revision
          break
        case 'patch':
          if (failure) throw new Error(failure)
          if (!revision || !sameRevision(revision, message.base)) throw new StaleWorkerResultError()
          document.apply(message.patch, document.revision(), {
            origin: message.load ? 'load' : 'host',
            history: 'ignore',
          })
          revision = message.revision
          break
        case 'job': {
          if (failure || !revision || !sameRevision(revision, message.revision)) {
            requestReseed(message.revision, failure ?? 'Missed document patch')
            throw new StaleWorkerResultError()
          }
          const start = performance.now()
          const output = build(document, message.input)
          const transfers = transfer(output)
          send({ id: message.id, revision, output, ms: performance.now() - start }, transfers)
          break
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (message.kind === 'job')
        send(
          {
            id: message.id,
            revision: message.revision,
            error: reason,
            errorName: error instanceof Error ? error.name : undefined,
          },
          [],
        )
      else {
        failure = reason
        if (message.kind === 'patch') requestReseed(revision ?? { epoch: '', sequence: 0 }, reason)
        else
          send(
            {
              id: 0,
              revision: revision ?? { epoch: '', sequence: 0 },
              error: reason,
            },
            [],
          )
      }
    }
  }
}

type Job<I, O> = {
  id: number
  input: I
  revision: Revision
  /** What the scene was when the job was handed to a worker, which answers with the same. */
  postedAt?: Revision
  /** Sent a second time, after an answer for another scene. The caller builds it after that. */
  again?: boolean
  /** The output holds while a load only appends records; the caller checks what it read. */
  acrossAppends: boolean
  /** Told how long the worker built, in milliseconds. */
  spent?: (ms: number) => void
  resolve: (output: O) => void
  reject: (error: Error) => void
  posted: number
  bytes: number
}

/**
 * Each worker holds a short pipeline of jobs, so it keeps building while the main thread is busy
 * receiving earlier results; one job at a time left workers idle for a whole main-thread task.
 * Queued jobs never clone a scene graph.
 */
const WORKER_PIPELINE = 16
/** Main-thread time a snapshot stream may take before yielding. */
const SEED_TASK_MS = 4

// Independent builder factories share the same document. Limit outstanding
// structured-clone buffers across their ports, counting aliased views once.
const MAX_POSTED_JOBS = 64
const MAX_POSTED_BYTES = 32 * 1024 * 1024
type Pressure = { jobs: number; bytes: number; waiting: Set<() => void> }
const pressureByDocument = new WeakMap<SceneDocument, Pressure>()

function inputBytes(input: unknown): number {
  const seen = new Set<object>()
  let total = 0
  function visit(value: unknown) {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (ArrayBuffer.isView(value)) visit(value.buffer)
    else if (value instanceof ArrayBuffer) total += value.byteLength
    else for (const child of Object.values(value)) visit(child)
  }
  visit(input)
  return total
}

export class DocumentWorkerPool<I, O> {
  private readonly slots: {
    port: DocumentWorkerPort
    jobs: Map<number, Job<I, O>>
    ready?: boolean
  }[] = []
  private readonly pressure: Pressure
  private readonly resume = () => this.pump()
  private readonly queue: Job<I, O>[] = []
  private nextId = 0
  private generation = 0
  private seeded = false
  private disposed = false
  private stop: () => void = () => {}
  private restarts = 0
  private failure?: Error
  private handshake?: ReturnType<typeof setTimeout>
  private readonly commits: DocumentCommit[] = []
  /** Revision of the last commit that was more than an append. */
  private lastEdit = 0
  readonly stats = {
    postedPatches: 0,
    postedBytes: 0,
    peakPostedBytes: 0,
    rejectedResults: 0,
    failedJobs: 0,
    completedJobs: 0,
    workerMs: 0,
    roundTripMs: 0,
    maxPostMs: 0,
  }

  constructor(
    private readonly document: SceneDocument,
    private readonly createWorker: () => DocumentWorkerPort,
    private readonly count = documentWorkerCount(
      typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency,
    ),
    private readonly yieldTask = nextTask,
    private readonly handshakeMs = DOCUMENT_WORKER_HANDSHAKE_MS,
  ) {
    this.pressure = pressureByDocument.get(document) ?? { jobs: 0, bytes: 0, waiting: new Set() }
    pressureByDocument.set(document, this.pressure)
    this.stop = document.subscribe((commit) => {
      // A later packet of a load keeps its epoch: it adds records and rewrites nothing derived.
      const load = commit.kind === 'load'
      const appended = load && commit.base.epoch === commit.revision.epoch
      if (!appended) this.lastEdit = commit.revision.sequence
      if (this.failure || this.disposed) return
      if (load && !appended) void this.seed()
      else if (!this.seeded) this.commits.push(commit)
      else {
        try {
          this.patch(commit)
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
    this.start()
  }

  get available(): boolean {
    return !this.disposed && !this.failure
  }

  /**
   * Seeded, with every worker answering. Until then a job only waits for start-up (chunk load,
   * handshake, snapshot), so callers with a main-thread build use it instead of queueing.
   */
  get ready(): boolean {
    return (
      this.available &&
      this.seeded &&
      this.slots.length > 0 &&
      this.slots.every((slot) => slot.ready)
    )
  }

  private start(): void {
    try {
      for (let i = 0; i < this.count; i++) {
        const slot: (typeof this.slots)[number] = { port: this.createWorker(), jobs: new Map() }
        this.slots.push(slot)
        slot.port.addEventListener('message', (event: MessageEvent<DocumentWorkerResult<O>>) => {
          if (!this.slots.includes(slot)) return
          const result = event.data
          if (result.id === 0 && result.hello) {
            slot.ready = true
            if (this.slots.every((other) => other.ready)) clearTimeout(this.handshake)
            this.pump()
            return
          }
          if (result.id === 0) {
            if (result.generation !== this.generation) return
            if (result.reseed) void this.seed()
            else this.fail(new Error(result.error ?? 'Worker hydration failed'))
            return
          }
          const job = slot.jobs.get(result.id)
          if (!job) return
          slot.jobs.delete(result.id)
          this.releaseJob(job)
          this.finish(job, result)
          this.pump()
        })
        const fail = () => {
          if (this.slots.includes(slot)) this.fail(new Error('Document worker failed'))
        }
        slot.port.addEventListener('error', fail)
        slot.port.addEventListener('messageerror', fail)
        slot.port.postMessage({ kind: 'hello' } satisfies DocumentWorkerMessage<I>)
      }
      void this.seed()
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** Whatever came back, the job ends here, or is sent once more. */
  private finish(job: Job<I, O>, result: DocumentWorkerResult<O>): void {
    try {
      if (!this.holds(job)) throw new StaleWorkerResultError()
      const answered =
        result.errorName !== 'StaleWorkerResultError' &&
        !!result.revision &&
        sameRevision(result.revision, job.postedAt!)
      if (!answered && !job.again) {
        job.again = true
        this.stats.rejectedResults++
        this.queue.unshift(job)
        return
      }
      if (!answered) throw new Error('Document worker answers for another scene')
      if (result.error) throw new Error(result.error)
      this.stats.completedJobs++
      this.stats.workerMs += result.ms ?? 0
      this.stats.roundTripMs += performance.now() - job.posted
      job.resolve(result.output!)
      if (result.ms !== undefined) job.spent?.(result.ms)
    } catch (error) {
      if (error instanceof StaleWorkerResultError) this.stats.rejectedResults++
      else this.stats.failedJobs++
      job.reject(error as Error)
    }
  }

  private armHandshake(confirmingSilence = false): void {
    clearTimeout(this.handshake)
    if (this.slots.every((slot) => slot.ready)) return
    const deadline = performance.now() + this.handshakeMs
    this.handshake = setTimeout(() => {
      // A delayed timer and a queued hello can become runnable together after a long task.
      // Give unanswered ports a fresh round trip on a responsive event loop before failing.
      if (confirmingSilence && performance.now() - deadline < this.handshakeMs) {
        this.fail(new Error('Document worker did not answer'), false)
        return
      }
      try {
        for (const slot of this.slots)
          if (!slot.ready)
            slot.port.postMessage({ kind: 'hello' } satisfies DocumentWorkerMessage<I>)
        this.armHandshake(true)
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
      }
    }, this.handshakeMs)
  }

  private broadcast(message: DocumentWorkerMessage<I>): void {
    const start = performance.now()
    for (const { port } of this.slots) port.postMessage(message)
    this.stats.maxPostMs = Math.max(this.stats.maxPostMs, performance.now() - start)
  }

  private patch(commit: DocumentCommit): void {
    this.broadcast({
      kind: 'patch',
      load: commit.kind === 'load',
      base: commit.base,
      revision: commit.revision,
      patch: commit.patch,
    })
    this.stats.postedPatches++
  }

  private async seed(): Promise<void> {
    if (!this.available) return
    clearTimeout(this.handshake)
    const generation = ++this.generation
    this.seeded = false
    for (const slot of this.slots) {
      for (const job of slot.jobs.values()) {
        this.releaseJob(job)
        this.stats.rejectedResults++
        job.reject(new StaleWorkerResultError())
      }
      slot.jobs.clear()
    }
    this.commits.length = 0
    const revision = this.document.revision()
    const snapshot = this.document.snapshot()
    const { nodes, ...metadata } = snapshot
    // Messages stay bounded; yields follow time, not a fixed count of messages.
    let started = performance.now()
    const yieldIfDue = async () => {
      if (performance.now() - started < SEED_TASK_MS) return true
      await this.yieldTask()
      started = performance.now()
      return !this.disposed && generation === this.generation
    }
    try {
      this.broadcast({ kind: 'begin', snapshot: metadata, generation })
      let chunk: AnyNode[] = []
      for (const id in nodes) {
        const node = nodes[id as AnyNodeId]!
        if (isElementNode(node) && node.placements && node.placements.rows.length > 256) {
          if (chunk.length) {
            this.broadcast({ kind: 'nodes', nodes: chunk })
            chunk = []
          }
          this.broadcast({
            kind: 'nodes',
            nodes: [{ ...node, placements: { ...node.placements, rows: [] } }],
          })
          for (let offset = 0; offset < node.placements.rows.length; offset += 256) {
            this.broadcast({
              kind: 'rows',
              id: node.id,
              rows: node.placements.rows.slice(offset, offset + 256),
            })
            if (!(await yieldIfDue())) return
          }
          continue
        }
        chunk.push(node)
        if (chunk.length < 64) continue
        this.broadcast({ kind: 'nodes', nodes: chunk })
        chunk = []
        if (!(await yieldIfDue())) return
      }
      if (chunk.length) this.broadcast({ kind: 'nodes', nodes: chunk })
      this.broadcast({ kind: 'ready', revision })
      for (const commit of this.commits) this.patch(commit)
      this.commits.length = 0
      this.seeded = true
      this.armHandshake()
      this.pump()
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * A result is refused once the scene has moved on. `acrossAppends` keeps it while a progressive
   * load only adds records, for inputs that carry everything they read or whose caller checks it.
   */
  run(
    input: I,
    { acrossAppends = false, spent }: Partial<Pick<Job<I, O>, 'acrossAppends' | 'spent'>> = {},
  ): Promise<O> {
    if (this.disposed || this.failure)
      return Promise.reject(this.failure ?? new Error('Worker pool disposed'))
    return new Promise((resolve, reject) => {
      this.queue.push({
        id: ++this.nextId,
        input,
        revision: this.document.revision(),
        acrossAppends,
        spent,
        resolve,
        reject,
        posted: 0,
        bytes: inputBytes(input),
      })
      this.pump()
    })
  }

  private holds({ revision, acrossAppends }: Job<I, O>): boolean {
    const current = this.document.revision()
    return acrossAppends
      ? revision.epoch === current.epoch &&
          revision.sequence >= this.lastEdit &&
          revision.sequence <= current.sequence
      : sameRevision(revision, current)
  }

  private releaseJob(job: Job<I, O>): void {
    this.pressure.jobs--
    this.pressure.bytes -= job.bytes
    this.stats.postedBytes -= job.bytes
    for (const resume of this.pressure.waiting) queueMicrotask(resume)
    this.pressure.waiting.clear()
  }

  private pump(): void {
    if (!this.seeded || this.disposed || this.failure) return
    // Round-robin by depth, so a short queue still spreads across workers.
    for (let depth = 1; depth <= WORKER_PIPELINE; depth++) {
      for (const slot of this.slots) {
        if (!slot.ready || slot.jobs.size >= depth) continue
        let job = this.queue.shift()
        while (job && !this.holds(job)) {
          this.stats.rejectedResults++
          job.reject(new StaleWorkerResultError())
          job = this.queue.shift()
        }
        if (!job) return
        if (
          this.pressure.jobs >= MAX_POSTED_JOBS ||
          (this.pressure.jobs && this.pressure.bytes + job.bytes > MAX_POSTED_BYTES)
        ) {
          this.queue.unshift(job)
          this.pressure.waiting.add(this.resume)
          return
        }
        this.pressure.jobs++
        this.pressure.bytes += job.bytes
        this.stats.postedBytes += job.bytes
        this.stats.peakPostedBytes = Math.max(this.stats.peakPostedBytes, this.stats.postedBytes)
        slot.jobs.set(job.id, job)
        job.posted = performance.now()
        job.postedAt = this.document.revision()
        try {
          slot.port.postMessage({
            kind: 'job',
            id: job.id,
            revision: job.postedAt,
            input: job.input,
          })
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)))
          return
        }
      }
    }
  }

  private fail(error: Error, restart = true): void {
    clearTimeout(this.handshake)
    this.failure = error
    this.seeded = false
    this.generation++
    this.commits.length = 0
    this.pressure.waiting.delete(this.resume)
    for (const slot of this.slots) {
      for (const job of slot.jobs.values()) {
        this.releaseJob(job)
        job.reject(error)
      }
      slot.jobs.clear()
      slot.port.terminate()
    }
    this.slots.length = 0
    for (const job of this.queue.splice(0)) job.reject(error)
    if (restart && !this.disposed && this.restarts++ === 0) {
      this.failure = undefined
      this.start()
    } else this.stop()
  }

  get pending(): number {
    let posted = 0
    for (const slot of this.slots) posted += slot.jobs.size
    return this.queue.length + posted
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.stop()
    this.fail(new Error('Worker pool disposed'))
  }
}
