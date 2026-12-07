import type { Object3D } from 'three'
import type { RenderCompiler } from './render-compiler'

const compilers = new Set<RenderCompiler>()
export function trackCompiledGeometry(compiler: RenderCompiler, active: boolean): void {
  if (active) compilers.add(compiler)
  else compilers.delete(compiler)
}

/** Semantic, unbatched geometry for tree consumers (export and bake). Shared buffers stay owned by the compiler. */
export function compiledSceneGeometry(source?: Object3D): Object3D[] {
  const roots: Object3D[] = []
  const top = (object: Object3D) => {
    while (object.parent) object = object.parent
    return object
  }
  const scene = source ? top(source) : undefined
  for (const compiler of compilers)
    for (const object of compiler.standIns.values()) {
      if (!object.userData.compilerStandIn || (scene && top(object) !== scene)) continue
      object.updateWorldMatrix(true, true)
      roots.push(object)
    }
  return roots
}
