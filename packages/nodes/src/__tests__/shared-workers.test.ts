import { expect, test } from 'bun:test'
import { createGeometryWorker } from '../shared/geometry-worker'
import { shareWorkers } from './shared-workers'

const answer = (worker: Worker) =>
  new Promise((resolve, reject) => {
    worker.addEventListener('message', ({ data }) => resolve(data))
    worker.addEventListener('error', reject)
    worker.postMessage({ kind: 'hello' })
  })

test('a scene gets a geometry worker that answers, and the next scene the same one', async () => {
  const Real = globalThis.Worker
  let made = 0
  globalThis.Worker = class extends Real {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      made++
    }
  }
  try {
    let first = 0
    for (let scene = 0; scene < 2; scene++) {
      const workers = shareWorkers()
      const worker = createGeometryWorker()
      expect(await answer(worker)).toMatchObject({ hello: true })
      workers.close()
      worker.terminate()
      workers.check()
      workers.release()
      if (!scene) first = made
    }
    // The first may have been left by an earlier file of the run.
    expect(first).toBeLessThanOrEqual(1)
    expect(made).toBe(first)
  } finally {
    globalThis.Worker = Real
  }
})

test('two scenes at once each get a worker they can give back', async () => {
  const Real = globalThis.Worker
  const scenes = [shareWorkers(), shareWorkers()]
  const workers = scenes.map(() => createGeometryWorker())
  for (const worker of workers) expect(await answer(worker)).toMatchObject({ hello: true })
  for (const scene of scenes) scene.close()
  for (const worker of workers) worker.terminate()
  for (const scene of scenes) {
    scene.check()
    scene.release()
  }
  expect(globalThis.Worker).toBe(Real)
})

test('a worker left for the next scene does not keep the process open', async () => {
  const from = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { createGeometryWorker } from ${from('../shared/geometry-worker.ts')}
       import { shareWorkers } from ${from('./shared-workers.ts')}
       const scene = shareWorkers()
       const worker = createGeometryWorker()
       await new Promise((answered) => {
         worker.addEventListener('message', answered)
         worker.postMessage({ kind: 'hello' })
       })
       scene.close()
       worker.terminate()
       scene.release()`,
    ],
    { stdout: 'ignore', stderr: 'inherit', timeout: 20_000 },
  )
  expect(await child.exited).toBe(0)
}, 120_000)

test('a worker that fails, is given up or cannot build fails the test', () => {
  const Real = globalThis.Worker
  const scene = (happens: (worker: Worker) => void) => {
    const listeners = new Map<string, ((event: unknown) => void)[]>()
    globalThis.Worker = function Fake() {
      return {
        addEventListener: (type: string, listener: (event: unknown) => void) =>
          listeners.set(type, [...(listeners.get(type) ?? []), listener]),
        removeEventListener() {},
        postMessage() {},
        terminate() {},
      }
    } as unknown as typeof Worker
    const workers = shareWorkers()
    try {
      const made = new Worker(`fake:${Math.random()}`)
      happens({
        terminate: () => made.terminate(),
        dispatchEvent: (event: Event) =>
          listeners.get(event.type)?.forEach((listener) => {
            listener(event)
          }),
      } as never)
      workers.check()
    } finally {
      workers.release()
      globalThis.Worker = Real
    }
  }
  expect(() => scene(() => {})).not.toThrow()
  expect(() => scene((worker) => worker.terminate())).toThrow('given up')
  expect(() => scene((worker) => worker.dispatchEvent(new Event('error')))).toThrow('raised error')
  const answer = (data: object) => new MessageEvent('message', { data })
  expect(() => scene((w) => w.dispatchEvent(answer({ id: 1, error: 'no wall' })))).toThrow(
    'no wall',
  )
  const stale = { id: 1, error: 'stale', errorName: 'StaleWorkerResultError' }
  expect(() => scene((w) => w.dispatchEvent(answer(stale)))).not.toThrow()
})
