export function createGeometryWorker(): Worker {
  return new Worker(new URL('./geometry.worker.js', import.meta.url), { type: 'module' })
}
