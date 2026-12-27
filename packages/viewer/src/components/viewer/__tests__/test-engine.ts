import { createTestRenderer, testEngineOptions } from '../../../../../../fixtures/test-renderer'
import { ViewerEngine, type ViewerEngineOptions } from '../../../engine'

export { createTestRenderer, type TestRenderer } from '../../../../../../fixtures/test-renderer'

/** A WebGL engine with a counting renderer and no GPU. */
export function constructTestEngine(options: Partial<ViewerEngineOptions> = {}) {
  const renderer = createTestRenderer()
  const engine = new ViewerEngine({ ...testEngineOptions(renderer), ...options })
  return { engine, renderer }
}

/** A ready test engine (see `constructTestEngine`). */
export async function createTestEngine(options: Partial<ViewerEngineOptions> = {}) {
  const created = constructTestEngine(options)
  await created.engine.ready
  return created
}
