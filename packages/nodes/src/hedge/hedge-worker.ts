/** A worker that builds hedges' arrays on its replica of the scene (`def.geometryOffThread`). */
export function createHedgeWorker(): Worker {
  return new Worker(new URL('./hedge.worker.js', import.meta.url), { type: 'module' })
}
