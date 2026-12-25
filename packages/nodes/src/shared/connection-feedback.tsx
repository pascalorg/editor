'use client'

import { type AnyNodeId, TUNING, usePascalI18n } from '@pascal-app/core'
import {
  EDITOR_LAYER,
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
  useEditor,
} from '@pascal-app/editor'
import {
  type ConnectionProfile,
  collectScenePorts,
  connectionCompatibility,
  findNearestPort3D,
  type PortScreenPoint,
  type ScenePort,
} from '@pascal-app/editor/distribution'
import { Html } from '@react-three/drei'
import { createPortal } from 'react-dom'

const COLORS = { match: '#16a34a', adapter: '#d97706', incompatible: '#dc2626', unknown: '#d97706' }
const CURSOR_OFFSET_STYLE = {
  transform: 'translate(18px, calc(-100% - 14px))',
  pointerEvents: 'none',
} as const

export function ConnectionFeedback({
  point,
  profile,
  levelId,
  target,
  screen,
  detail,
  error,
}: {
  point: [number, number, number] | null
  profile: ConnectionProfile
  levelId: AnyNodeId
  detail?: string
  error?: string | null
  screen?: PortScreenPoint | null
  target?: ScenePort | null
}) {
  const i18n = usePascalI18n()
  useEditor((state) => state.snappingModeByContext)
  if (
    !point ||
    (!error && !detail && !(isGridSnapActive() || isMagneticSnapActive() || isAngleSnapActive()))
  )
    return null
  const port =
    target === undefined
      ? findNearestPort3D(point, collectScenePorts({ levelId }), TUNING.run.connectionMove)
      : target
  if (!port && !detail && !error) return null
  const feedback = port
    ? connectionCompatibility(profile, port)
    : {
        status: 'adapter' as const,
        label: i18n._({
          id: 'node.shared.connectionFeedback.routePreview',
          message: 'Route preview',
        }),
      }
  const color = COLORS[error ? 'incompatible' : feedback.status]
  const text = error
    ? error
    : port && detail
      ? `${feedback.label} · ${detail}`
      : port
        ? feedback.label
        : (detail ?? feedback.label)
  const label = (
    <div
      role="status"
      data-connection-feedback
      className="inline-flex items-center whitespace-nowrap rounded-full border bg-background/95 px-2.5 py-0.5 text-[11px] leading-tight shadow-sm backdrop-blur"
      style={{ borderColor: color }}
    >
      {text}
    </div>
  )
  return (
    <group position={[...(port?.position ?? point)]}>
      <Html position={[0, 0, 0]} style={{ pointerEvents: 'none' }}>
        {screen ? (
          createPortal(
            <div
              data-connection-feedback-offset
              style={{
                position: 'fixed',
                left: screen.x,
                top: screen.y,
                ...CURSOR_OFFSET_STYLE,
                zIndex: 110,
              }}
            >
              {label}
            </div>,
            document.body,
          )
        ) : (
          <div data-connection-feedback-offset style={CURSOR_OFFSET_STYLE}>
            {label}
          </div>
        )}
      </Html>
      {(port || error) && (
        <mesh layers={EDITOR_LAYER} raycast={() => {}}>
          <sphereGeometry args={[0.12, 16, 12]} />
          <meshBasicMaterial color={color} depthTest={false} transparent opacity={0.55} />
        </mesh>
      )}
    </group>
  )
}
