'use client'

import {
  type AnyNodeId,
  deriveZoneQuantityReport,
  formatAreaLabel,
  formatLinearMeasurement,
  formatVolumeLabel,
  type MultiPolygon,
  type UnitNode,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
  type ZoneNode,
  type ZoneQuantityValue,
} from '@pascal-app/core'
import { displayRoomName, PanelSection } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { PanelSelect } from '../shared/panel-fields'
import { buildingUnitsForZone } from './unit-membership'

type Point2D = readonly [number, number]

function ZonePlanSketch({
  edgeLengths,
  metricNotation,
  footprint,
  unit,
}: {
  edgeLengths: readonly number[]
  metricNotation: 'meters' | 'millimeters'
  footprint: MultiPolygon
  unit: 'metric' | 'imperial'
}) {
  const i18n = usePascalI18n()
  const rings = footprint.flatMap(({ outer, holes }) => [outer, ...holes])
  const polygon = rings.flat()
  if (polygon.length < 3) {
    return (
      <div className="flex h-28 items-center justify-center rounded-md border border-border/50 text-muted-foreground text-xs">
        {i18n._({
          id: 'node.zone.quantitiesPanel.zoneBoundaryUnavailable',
          message: 'Zone boundary unavailable',
        })}
      </div>
    )
  }

  const viewWidth = 276
  const viewHeight = 176
  const padding = 34
  const xs = polygon.map((point) => point[0])
  const ys = polygon.map((point) => point[1])
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const width = Math.max(maxX - minX, 1e-6)
  const height = Math.max(maxY - minY, 1e-6)
  const scale = Math.min((viewWidth - padding * 2) / width, (viewHeight - padding * 2) / height)
  const offsetX = (viewWidth - width * scale) / 2
  const offsetY = (viewHeight - height * scale) / 2
  const projected = rings.map((ring) =>
    ring.map(([x, y]) => [offsetX + (x - minX) * scale, offsetY + (maxY - y) * scale] as Point2D),
  )
  const center = projected
    .flat()
    .reduce(
      (sum, point) => [sum[0] + point[0] / polygon.length, sum[1] + point[1] / polygon.length],
      [0, 0] as [number, number],
    )

  return (
    <svg
      aria-label={i18n._({
        id: 'node.zone.quantitiesPanel.topViewWithZoneEdgeDimensions',
        message: 'Top view with zone edge dimensions',
      })}
      className="h-auto w-full rounded-md border border-cyan-950/20 bg-[#f8faf7]"
      role="img"
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
    >
      <defs>
        <pattern height="12" id="zone-quantity-grid" patternUnits="userSpaceOnUse" width="12">
          <path d="M 12 0 L 0 0 0 12" fill="none" stroke="#0891b2" strokeOpacity="0.08" />
        </pattern>
      </defs>
      <rect fill="url(#zone-quantity-grid)" height={viewHeight} width={viewWidth} />
      <path
        fillRule="evenodd"
        fill="#67e8f9"
        fillOpacity="0.12"
        d={projected.map((ring) => 'M' + ring.join('L') + 'Z').join(' ')}
        stroke="#0e7490"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      {projected
        .flatMap((ring) => ring.map((start, i) => [start, ring[(i + 1) % ring.length]!] as const))
        .map(([start, end], index) => {
          const midpoint: Point2D = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]
          const fromCenter = [midpoint[0] - center[0], midpoint[1] - center[1]] as const
          const directionLength = Math.hypot(fromCenter[0], fromCenter[1]) || 1
          const labelPoint: Point2D = [
            midpoint[0] + (fromCenter[0] / directionLength) * 15,
            midpoint[1] + (fromCenter[1] / directionLength) * 15,
          ]
          const label = formatLinearMeasurement(edgeLengths[index] ?? 0, unit, metricNotation)
          const labelWidth = Math.max(24, label.length * 5.5 + 8)

          return (
            <g key={`${start[0]}-${start[1]}-${index}`}>
              <circle cx={start[0]} cy={start[1]} fill="#f8faf7" r="2.5" stroke="#0e7490" />
              <rect
                fill="#f8faf7"
                height="13"
                rx="2"
                stroke="#0e7490"
                strokeOpacity="0.25"
                width={labelWidth}
                x={labelPoint[0] - labelWidth / 2}
                y={labelPoint[1] - 7}
              />
              <text
                dominantBaseline="middle"
                fill="#164e63"
                fontFamily="ui-monospace, SFMono-Regular, monospace"
                fontSize="7.5"
                textAnchor="middle"
                x={labelPoint[0]}
                y={labelPoint[1]}
              >
                {label}
              </text>
            </g>
          )
        })}
    </svg>
  )
}

function QuantityRow({
  abbreviation,
  format,
  label,
  quantity,
}: {
  abbreviation: string
  format: (value: number) => string
  label: string
  quantity: ZoneQuantityValue
}) {
  const i18n = usePascalI18n()
  return (
    <div className="rounded-md border border-border/50 bg-background/35 px-2.5 py-2">
      <div className="flex items-baseline gap-2">
        <span className="font-mono font-semibold text-cyan-600 text-[10px]">{abbreviation}</span>
        <span className="text-muted-foreground text-xs">{label}</span>
        <span className="ml-auto font-mono font-medium text-foreground text-xs tabular-nums">
          {quantity.status === 'available'
            ? format(quantity.value)
            : i18n._({ id: 'node.zone.quantitiesPanel.notProven', message: 'Not proven' })}
        </span>
      </div>
      <div className="mt-1 text-[10px] text-muted-foreground leading-snug">
        {quantity.status === 'available' ? quantity.note : quantity.reason}
      </div>
    </div>
  )
}

function ZoneUnitPanel({ zone }: { zone: ZoneNode }) {
  const i18n = usePascalI18n()
  const units = useScene(useShallow((state) => buildingUnitsForZone(zone, (id) => state.nodes[id])))
  if (units.length === 0) return null

  const current = units.find((unit) => unit.members.includes(zone.id))

  const handleChange = (nextId: string) => {
    const { nodes, updateNodes } = useScene.getState()
    const updates: { id: AnyNodeId; data: Partial<UnitNode> }[] = []
    for (const unit of Object.values(nodes)) {
      if (unit.type !== 'unit') continue
      const isMember = unit.members.includes(zone.id)
      if (unit.id === nextId && !isMember) {
        updates.push({ id: unit.id, data: { members: [...unit.members, zone.id] } })
      } else if (unit.id !== nextId && isMember) {
        updates.push({
          id: unit.id,
          data: { members: unit.members.filter((id) => id !== zone.id) },
        })
      }
    }
    if (updates.length > 0) updateNodes(updates)
  }

  return (
    <PanelSection title={i18n._({ id: 'node.zone.quantitiesPanel.unit', message: 'Unit' })}>
      <PanelSelect
        label={i18n._({ id: 'node.zone.quantitiesPanel.unit', message: 'Unit' })}
        onChange={handleChange}
        options={[
          { label: i18n._({ id: 'node.zone.quantitiesPanel.none', message: 'None' }), value: '' },
          ...units.map((unit) => ({
            label: unit.name || i18n._({ id: 'node.zone.quantitiesPanel.unit', message: 'Unit' }),
            value: unit.id,
          })),
        ]}
        value={current?.id ?? ''}
      />
    </PanelSection>
  )
}

export default function ZoneQuantitiesPanel() {
  const i18n = usePascalI18n()
  const selectedZoneId = useViewer((state) => state.selection.zoneId)
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)
  const nodes = useScene((state) => state.nodes)
  const zone = selectedZoneId ? (nodes[selectedZoneId] as ZoneNode | undefined) : undefined
  const liveZone = useLiveNodeOverrides((state) =>
    selectedZoneId ? state.overrides.get(selectedZoneId) : undefined,
  ) as Partial<ZoneNode> | undefined
  const boundaryWallIds = zone?.autoFromWalls ? zone.boundaryWallIds : []
  const boundaryOverrides = useLiveNodeOverrides(
    useShallow((state) => boundaryWallIds.map((id) => state.overrides.get(id))),
  )
  const effectiveZone = zone ? { ...zone, ...liveZone } : undefined
  const effectiveNodes = useMemo(() => {
    if (boundaryOverrides.every((override) => !override)) return nodes
    const merged = { ...nodes }
    boundaryWallIds.forEach((id, index) => {
      const dependency = nodes[id]
      const override = boundaryOverrides[index]
      if (dependency && override) merged[id] = { ...dependency, ...override }
    })
    return merged
  }, [boundaryOverrides, boundaryWallIds, nodes])
  const report = useMemo(
    () => (effectiveZone ? deriveZoneQuantityReport(effectiveZone, effectiveNodes) : null),
    [effectiveNodes, effectiveZone],
  )

  if (!effectiveZone || !report) return null

  return (
    <>
      <ZoneUnitPanel zone={effectiveZone} />
      <PanelSection
        title={
          effectiveZone.spaceRole === 'room'
            ? i18n._({ id: 'node.zone.quantitiesPanel.roomQuantities', message: 'Room quantities' })
            : i18n._({ id: 'node.zone.quantitiesPanel.zoneQuantities', message: 'Zone quantities' })
        }
      >
        <div className="overflow-hidden rounded-md border border-cyan-950/20 bg-[#f8faf7] text-slate-950">
          <div className="flex items-center border-cyan-950/15 border-b px-2.5 py-2">
            <span className="font-semibold text-[11px]">
              {displayRoomName(effectiveZone.name ?? '', i18n)}
            </span>
            <span className="ml-auto rounded-full border border-cyan-800/25 bg-cyan-50 px-2 py-0.5 text-cyan-900 text-[9px]">
              {report.classification === 'enclosed-room'
                ? i18n._({ id: 'node.zone.quantitiesPanel.enclosedRoom', message: 'Enclosed room' })
                : i18n._({
                    id: 'node.zone.quantitiesPanel.footprintOnly',
                    message: 'Footprint only',
                  })}
            </span>
          </div>
          <div className="flex items-baseline gap-2 px-2.5 py-2 font-mono text-[10px]">
            <span className="text-cyan-800">A</span>
            <span>{formatAreaLabel(report.footprintArea, unit, 2)}</span>
            <span className="ml-auto text-slate-600">P</span>
            <span>{formatLinearMeasurement(report.perimeter, unit, metricNotation)}</span>
          </div>
        </div>

        <ZonePlanSketch
          edgeLengths={report.edgeLengths}
          metricNotation={metricNotation}
          footprint={report.footprint}
          unit={unit}
        />

        <div className="flex flex-col gap-1.5">
          <QuantityRow
            abbreviation="Aw"
            format={(value) => formatAreaLabel(value, unit, 2)}
            label={i18n._({ id: 'node.zone.quantitiesPanel.wallSurface', message: 'Wall surface' })}
            quantity={report.wallSurface}
          />
          <QuantityRow
            abbreviation="Af"
            format={(value) => formatAreaLabel(value, unit, 2)}
            label={i18n._({
              id: 'node.zone.quantitiesPanel.floorSurface',
              message: 'Floor surface',
            })}
            quantity={report.floorSurface}
          />
          <QuantityRow
            abbreviation="V"
            format={(value) => formatVolumeLabel(value, unit, 2)}
            label={i18n._({ id: 'node.zone.quantitiesPanel.volume', message: 'Volume' })}
            quantity={report.volume}
          />
        </div>
      </PanelSection>
    </>
  )
}
