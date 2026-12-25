import {
  type AnyNode,
  type GeometryScriptSource,
  nodeRegistry,
  type WallMiterData,
  type WallNode,
} from '@pascal-app/core'
import type { AnimationClip, Object3D } from 'three'
import type { WallMaterialsResolver } from './wall-materials'

/** Host callbacks stay on the compiler definition. Only their resolved data crosses to a worker. */
export interface WallCompilerHooks {
  readScriptAsset: (
    source: GeometryScriptSource,
    renderer: unknown,
  ) => Promise<{ scene: Object3D; animations: AnimationClip[] }>
  resolveLevelSolution?: (
    wall: WallNode,
    nodes: Readonly<Record<string, AnyNode>>,
    revision: object,
  ) => { miters: Map<number, WallMiterData> }
  getWallMaterialsResolver?: () => WallMaterialsResolver
  subscribeWallMaterialsResolver?: (listener: () => void) => () => void
  suppress?: (id: string, event: unknown, root: object, mode: string) => boolean
}

export function wallCompilerHooks(kind: string) {
  const geometry = nodeRegistry.get(kind)?.compiledGeometry as
    | { wall?: WallCompilerHooks }
    | undefined
  return geometry?.wall
}
