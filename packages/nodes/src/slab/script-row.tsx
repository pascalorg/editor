import { type ParamValues, useScene } from '@pascal-app/core'
import { setSlabSurfaceScript } from '@pascal-app/core/agent-operations'
import { ScriptedFinishRow } from '@pascal-app/editor'
import type { SlabNode } from './schema'

/** The script a slab's surface is built by, with its code to read and a way to take it off. */
export function SlabScriptRow({ node }: { node: ParamValues }) {
  const slab = node as unknown as SlabNode
  const sha = slab.surfaceScript?.script
  if (!sha) return null
  return (
    <ScriptedFinishRow
      data-slab-surface-script={slab.id}
      remove={() =>
        setSlabSurfaceScript(
          useScene.getState().nodes,
          { slabId: slab.id, remove: true },
          { activeLevelId: null },
        ).changes
      }
      sha={sha}
    />
  )
}
