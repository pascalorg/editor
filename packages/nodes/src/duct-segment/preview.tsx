import { type AnyNodeId, type DuctSegmentNode, usePascalI18n } from '@pascal-app/core'
import { type DrawingLegExtension, useEditor } from '@pascal-app/editor'
import { RunCursor } from '@pascal-app/editor/distribution'
import { Vector3 } from 'three'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { ConnectionFeedback } from '../shared/connection-feedback'
import { isPortKind } from '../shared/linked-port'
import { DuctSegmentGhost, FittingGhost } from '../shared/mep-ghost'
import { RunHangerPreview } from '../shared/run-hanger-controls'
import { ductSegmentRenderDefinition } from './definition.render'
export const DuctPicture: NonNullable<DrawingLegExtension['Preview']> = ({ preview }) => {
  const { cursor, guide, reason, parentId } = preview
  const i18n = usePascalI18n()
  const prompt =
    cursor && preview.points[0]?.every((v, i) => v === cursor[i])
      ? i18n._({ id: 'node.pipeSegment.grade.chooseEndpoint', message: 'Choose an endpoint' })
      : undefined
  const profile = {
    ...ductSegmentRenderDefinition.defaults(),
    ...useEditor.getState().toolDefaults['duct-segment'],
  } as DuctSegmentNode
  const parts = [...preview.nodes, ...preview.drafts]
  const ghostFittings = parts.filter((n) => isPortKind(n, 'duct-fitting'))
  return (
    <>
      <RunCursor preview={preview} profile={profile} />
      <ConnectionFeedback
        point={cursor}
        profile={profile}
        target={guide?.port}
        screen={guide?.snap ?? guide?.screen}
        error={reason}
        detail={
          ghostFittings
            .filter((fitting) => ['reducer', 'transition'].includes(fitting.fittingType))
            .map((fitting) => {
              const size = (outlet: boolean) => {
                const shape = outlet
                  ? (fitting.outletShape ?? fitting.shape2)
                  : (fitting.inletShape ?? fitting.shape)
                return shape === 'round'
                  ? `Ø${Number(((outlet ? fitting.diameter2 : fitting.diameter) / 0.0254).toPrecision(12))} in`
                  : `${Number(((outlet ? fitting.width2 : fitting.width) / 0.0254).toPrecision(12))} × ${Number(((outlet ? fitting.height2 : fitting.height) / 0.0254).toPrecision(12))} in ${shape}`
              }
              const ports = getDuctFittingPorts(fitting)
              const length = new Vector3(...ports[0]!.position).distanceTo(
                new Vector3(...ports[1]!.position),
              )
              return `${size(false)} → ${size(true)} · ${length.toFixed(2)} m long`
            })
            .join('; ') || prompt
        }
      />
      {parts.map((n) =>
        isPortKind(n, 'duct-fitting') ? (
          <FittingGhost key={n.id} fitting={n} />
        ) : isPortKind(n, 'duct-segment') ? (
          <group key={n.id}>
            <DuctSegmentGhost duct={n} />
            {n.autoHangers && <RunHangerPreview run={n} levelId={parentId as AnyNodeId} />}
          </group>
        ) : null,
      )}
    </>
  )
}
