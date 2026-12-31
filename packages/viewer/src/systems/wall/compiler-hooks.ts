import {
  type AnyNode,
  type GeometryScriptSource,
  nodeRegistry,
  type WallMiterData,
  type WallNode,
} from '@pascal-app/core'
import type { MaterialSlotDescriptor } from '@pascal-app/core/geometry'
import type { AnimationClip, Object3D } from 'three'
import type { WallMaterialsResolver } from './wall-materials'

export type ScriptModel = { scene: Object3D; animations: AnimationClip[] }

/** Host callbacks stay on the compiler definition. Only their resolved data crosses to a worker. */
export interface WallCompilerHooks {
  /** The model, or while it is still on its way a promise of it. */
  readScriptAsset: (
    source: GeometryScriptSource,
    renderer: unknown,
  ) => ScriptModel | Promise<ScriptModel>
  /** Opt in to immutable local opening templates. Resolve the current placement's paint anew. */
  openingTemplate?: (
    node: AnyNode,
  ) => { shape: unknown; slots: Map<string, MaterialSlotDescriptor> } | undefined
  /** Allow exact replay of a recent cut, including all host and band inputs. */
  reuseCut?: (wall: WallNode, inputs: unknown) => boolean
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
