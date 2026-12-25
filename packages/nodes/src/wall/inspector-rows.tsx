import {
  type AnyNodeId,
  type ParamValues,
  usePascalI18n,
  useScene,
  wallAssemblyPatch,
} from '@pascal-app/core'
import { setWallFaceScript } from '@pascal-app/core/agent-operations'
import {
  editByHand,
  ScriptedFinishRow,
  WallPaintRegionList,
  WallTypeMenu,
} from '@pascal-app/editor'
import type { WallNode } from './schema'

// The wall rows that are more than a field, each counted as a custom row: the project's wall types
// open their own dialog, a scripted finish shows its code, and a paint region its swatch.

type RowProps = { node: ParamValues }

export function WallTypesRow({ node }: RowProps) {
  const i18n = usePascalI18n()
  const wall = node as unknown as WallNode
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-1">
      <span className="text-foreground/80 text-xs">
        {i18n._({ id: 'node.wall.panel.wallTypes', message: 'Wall types' })}
      </span>
      <WallTypeMenu
        assembly={wall.assembly}
        onApply={(type) =>
          editByHand([
            {
              id: wall.id as AnyNodeId,
              data: wallAssemblyPatch(structuredClone(type.assembly)),
            },
          ])
        }
        placement={
          wall.frontSide === 'exterior' || wall.backSide === 'exterior' ? 'exterior' : 'interior'
        }
      />
    </div>
  )
}

export function WallFaceScriptRows({ node }: RowProps) {
  const i18n = usePascalI18n()
  const wall = node as unknown as WallNode
  return (['a', 'b'] as const).map((face) => {
    const sha = wall.finishScripts?.[face]?.script
    return sha ? (
      <ScriptedFinishRow
        data-wall-face-script={face}
        key={face}
        label={i18n._({
          id: 'node.wall.panel.sideFace',
          message: 'Side {face}',
          values: { face: face.toUpperCase() },
        })}
        remove={() =>
          setWallFaceScript(
            useScene.getState().nodes,
            { wallId: wall.id, face, remove: true },
            { activeLevelId: null },
          ).changes
        }
        sha={sha}
      />
    ) : null
  })
}

export function WallPaintRegionRows({ node }: RowProps) {
  return <WallPaintRegionList wallId={(node as unknown as WallNode).id} />
}
