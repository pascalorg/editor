import type { Object3D } from 'three'
import type { RenderCompiler } from './render-compiler'

const compilers = new Set<RenderCompiler>()
export function trackCompiledGeometry(compiler: RenderCompiler, active: boolean): void {
  if (active) compilers.add(compiler)
  else compilers.delete(compiler)
}

export function sceneCompilers(
  source?: Object3D,
  registry?: RenderCompiler['registry'],
): RenderCompiler[] {
  const top = (object: Object3D) => {
    while (object.parent) object = object.parent
    return object
  }
  return [...compilers].filter(
    (compiler) =>
      !source ||
      top(compiler.root) === top(source) ||
      (!!registry && !compiler.root.parent && compiler.registry === registry),
  )
}

/** Semantic, unbatched geometry for tree consumers (export and bake). Shared buffers stay owned by the compiler. */
export function compiledSceneGeometry(source?: Object3D): Object3D[] {
  const roots: Object3D[] = []
  for (const compiler of sceneCompilers(source))
    for (const object of compiler.standIns.values()) {
      object.materialize()
      object.updateWorldMatrix(true, true)
      roots.push(object)
    }
  return roots
}
