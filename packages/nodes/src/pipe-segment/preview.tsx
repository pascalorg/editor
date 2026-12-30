import { type AnyNodeId, formatFixed, type PipeSegmentNode, usePascalI18n } from '@pascal-app/core'
import { type DrawingLegExtension, EDITOR_LAYER, useEditor } from '@pascal-app/editor'
import { RUN_PREVIEW_OPACITY, RunCursor, type RunPoint } from '@pascal-app/editor/distribution'
import { Vector3 } from 'three'
import { ConnectionFeedback } from '../shared/connection-feedback'
import { isPortKind } from '../shared/linked-port'
import { PipeFittingGhost } from '../shared/mep-ghost'
import { RunHangerPreview } from '../shared/run-hanger-controls'
import { pipeSegmentRenderDefinition } from './definition.render'
import { pipeGradeLabel } from './grade-label'
export const PipePicture: NonNullable<DrawingLegExtension['Preview']> = ({ preview }) => {
  const { cursor, guide, reason, parentId, points } = preview
  const start = points[0]
  const i18n = usePascalI18n()
  const profile = {
    ...pipeSegmentRenderDefinition.defaults(),
    ...useEditor.getState().toolDefaults['pipe-segment'],
  } as PipeSegmentNode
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
          start && cursor
            ? i18n._({
                id: 'node.pipeSegment.tool.gradeDetail',
                message: '{grade} · {start} → {end} m',
                values: {
                  grade: pipeGradeLabel(start, cursor, i18n),
                  start: formatFixed(start[1], 2, i18n.getLocale()),
                  end: formatFixed(cursor[1], 2, i18n.getLocale()),
                },
              })
            : undefined
        }
      />
      {[...preview.nodes, ...preview.drafts].map((n) =>
        isPortKind(n, 'pipe-fitting') ? (
          <PipeFittingGhost key={n.id} fitting={n} />
        ) : isPortKind(n, 'pipe-segment') ? (
          <group key={n.id}>
            <PreviewPipe a={n.path[0]!} b={n.path.at(-1)!} diameterM={n.diameter} />
            {n.autoHangers && <RunHangerPreview run={n} levelId={parentId as AnyNodeId} />}
          </group>
        ) : null,
      )}
    </>
  )
}

function PreviewPipe({ a, b, diameterM }: { a: RunPoint; b: RunPoint; diameterM: number }) {
  const start = new Vector3(...a)
  const end = new Vector3(...b)
  const direction = new Vector3().subVectors(end, start)
  const length = direction.length()
  if (length < 1e-4) return null
  direction.normalize()
  const midpoint = new Vector3().addVectors(start, end).multiplyScalar(0.5)
  const radius = diameterM / 2
  return (
    <mesh
      layers={EDITOR_LAYER}
      position={midpoint.toArray()}
      ref={(mesh) => {
        if (mesh) mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction)
      }}
    >
      <cylinderGeometry args={[radius, radius, length, 20, 1, false]} />
      <meshBasicMaterial
        color="#818cf8"
        depthTest={false}
        opacity={RUN_PREVIEW_OPACITY}
        transparent
      />
    </mesh>
  )
}
