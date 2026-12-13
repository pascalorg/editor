'use client'

import { useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { memo, useLayoutEffect, useMemo } from 'react'
import { BoxGeometry, Mesh, Vector3 } from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../lib/constants'
import useOpeningGuides, {
  type OpeningGuide3D,
  type OpeningGuideVec3,
} from '../../store/use-opening-guides'
import { formatMeasurement } from './measurement-pill'

const DIMENSION_COLOR = 0x4f_46_e5 // indigo-600 — a neutral measurement, dark enough for pale walls
const ALIGN_COLOR = 0xef_44_44 // red — a snapped alignment (matches the 2D guide accent)
const DIMENSION_PILL = '#4f46e5'
const BADGE_PILL = '#ec4899' // pink — matches the 2D equal-spacing badge

// Shared depth-test-off materials so the guides read on top of the wall and
// don't rebuild GPU buffers as guides churn during a drag.
const dimensionMaterial = new MeshBasicNodeMaterial({
  color: DIMENSION_COLOR,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
  transparent: true,
})
const alignMaterial = new MeshBasicNodeMaterial({
  color: ALIGN_COLOR,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
  transparent: true,
})

const ROD_GEOMETRY = new BoxGeometry(1, 1, 1)
const ROD_WIDTH = 0.018 // metres
const X_AXIS = new Vector3(1, 0, 0)

const mid = (a: OpeningGuideVec3, b: OpeningGuideVec3): OpeningGuideVec3 => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
  (a[2] + b[2]) / 2,
]

/**
 * Wall-plane proximity / alignment guides for the 3D editor — the spatial twin
 * of the floor-plan placement dimensions + equal-spacing badges. Subscribes to
 * `useOpeningGuides` (published by the door/window move, placement, and resize
 * interactions each drag tick) and draws sill/head + edge-proximity dimensions, a sill-alignment line, and
 * equal-spacing badges. Coordinates are already in the move tool's render frame
 * (the producer reuses the cursor's `wallLocalToWorld`, so they share the cursor's
 * building-local frame), so this layer mounts beside `Alignment3DGuideLayer` and
 * renders them as-is.
 */
export const OpeningGuides3DLayer = memo(function OpeningGuides3DLayer() {
  const guides = useOpeningGuides((s) => s.guides)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  if (guides.length === 0) return null
  return (
    <>
      {guides.map((guide) => (
        <OpeningGuide guide={guide} key={guide.id} metricNotation={metricNotation} unit={unit} />
      ))}
    </>
  )
})

function OpeningGuide({
  guide,
  metricNotation,
  unit,
}: {
  guide: OpeningGuide3D
  metricNotation: 'meters' | 'millimeters'
  unit: 'metric' | 'imperial'
}) {
  if (guide.kind === 'badge') {
    return (
      <Html
        center
        position={guide.at}
        style={{ pointerEvents: 'none', userSelect: 'none' }}
        zIndexRange={[20, 0]}
      >
        <div
          className="whitespace-nowrap rounded-[3px] px-[5px] py-[2px] font-sans font-semibold text-[11px] text-white"
          style={{ backgroundColor: BADGE_PILL }}
        >
          {`= ${formatMeasurement(guide.value, unit, metricNotation)}`}
        </div>
      </Html>
    )
  }

  const material = guide.kind === 'align-line' ? alignMaterial : dimensionMaterial
  return (
    <>
      <GuideSegment from={guide.from} material={material} to={guide.to} />
      {guide.kind === 'dimension' ? (
        <Html
          center
          position={mid(guide.from, guide.to)}
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          zIndexRange={[20, 0]}
        >
          <div
            className="whitespace-nowrap rounded-[3px] px-[5px] py-[2px] font-medium font-sans text-[11px] text-white"
            style={{ backgroundColor: DIMENSION_PILL }}
          >
            {formatMeasurement(guide.value, unit, metricNotation)}
          </div>
        </Html>
      ) : null}
    </>
  )
}

function GuideSegment({
  from,
  to,
  material,
}: {
  from: OpeningGuideVec3
  to: OpeningGuideVec3
  material: MeshBasicNodeMaterial
}) {
  // A thin rod rather than a 1 px line (WebGPU ignores line widths), so the guide reads
  // against textured walls at any zoom. One mesh per slot; drag ticks only move it.
  const mesh = useMemo(() => {
    const rod = new Mesh(ROD_GEOMETRY, material)
    rod.frustumCulled = false
    rod.layers.set(EDITOR_LAYER)
    rod.renderOrder = 1000
    return rod
  }, [material])

  const [fx, fy, fz] = from
  const [tx, ty, tz] = to
  useLayoutEffect(() => {
    const direction = new Vector3(tx - fx, ty - fy, tz - fz)
    const length = direction.length()
    mesh.position.set((fx + tx) / 2, (fy + ty) / 2, (fz + tz) / 2)
    mesh.quaternion.setFromUnitVectors(
      X_AXIS,
      length > 1e-9 ? direction.divideScalar(length) : X_AXIS,
    )
    mesh.scale.set(Math.max(length, 1e-6), ROD_WIDTH, ROD_WIDTH)
  }, [mesh, fx, fy, fz, tx, ty, tz])

  return <primitive object={mesh} />
}
