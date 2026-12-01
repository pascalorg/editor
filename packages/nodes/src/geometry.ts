import type { PlainGeometryRegistry } from '@pascal-app/core/geometry'
import { buildPlainBeamGeometry } from './beam/plain-geometry'
import { buildPlainPipeSegmentGeometry } from './pipe-segment/plain-geometry'

export { type BeamGeometryDeps, buildPlainBeamGeometry } from './beam/plain-geometry'
export {
  buildPlainPipeSegmentGeometry,
  type PipeSegmentGeometryDeps,
} from './pipe-segment/plain-geometry'

/** Explicit opt-in; does not change the plugin manifest or any active renderer. */
export function registerPlainGeometryBuilders(registry: PlainGeometryRegistry): () => void {
  const removeBeam = registry.register('beam', buildPlainBeamGeometry)
  try {
    const removePipe = registry.register('pipe-segment', buildPlainPipeSegmentGeometry)
    return () => {
      removePipe()
      removeBeam()
    }
  } catch (error) {
    removeBeam()
    throw error
  }
}
