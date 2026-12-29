'use client'

import {
  createSceneApi,
  formatNumber,
  type RampNode,
  rampFacts,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { PanelSection, PanelWrapper } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useMemo, useState } from 'react'
import { CommittedSlider } from '../shared/committed-slider'
import { moveRampPoint } from './centreline'
import { RampCentrelineEditor } from './centreline-editor'
import { commitRampEdit } from './edit'

export default function RampPanel({ node }: { node: RampNode }) {
  return <RampPanelContent key={node.id} node={node} />
}

function RampPanelContent({ node }: { node: RampNode }) {
  const i18n = usePascalI18n()
  const fixed = (value: number, digits: number) =>
    formatNumber(value, { locale: i18n.getLocale(), min: digits, max: digits })
  const sceneApi = useMemo(() => createSceneApi(useScene), [])
  const [error, setError] = useState<string | null>(null)
  const nodes = useScene((state) => state.nodes)
  const facts = rampFacts(node, nodes)
  const commit = useCallback(
    (patch: Partial<RampNode>) => {
      try {
        commitRampEdit(sceneApi, node.id, patch)
        setError(null)
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error))
      }
    },
    [node.id, sceneApi],
  )
  return (
    <PanelWrapper
      onClose={() => useViewer.getState().setSelection({ selectedIds: [] })}
      title={i18n._({ id: 'node.element.class.ramp', message: 'Ramp' })}
      width={320}
    >
      {error && (
        <p className="px-3 py-2 text-xs text-red-500" role="alert">
          {error}
        </p>
      )}
      <PanelSection title={i18n._({ id: 'node.ramp.panel.profile', message: 'Profile' })}>
        <CommittedSlider
          label={i18n._({ id: 'node.item.panel.width', message: 'Width' })}
          min={0}
          onCommit={(width) => commit({ width })}
          value={node.width}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.startHeight', message: 'Start height' })}
          onCommit={(startHeight) => commit({ startHeight })}
          value={node.startHeight}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.endHeight', message: 'End height' })}
          onCommit={(endHeight) => commit({ endHeight })}
          value={node.endHeight}
        />
        <p className="text-xs text-muted-foreground">
          {i18n._({
            id: 'node.ramp.panel.heights',
            message:
              'Heights are absolute in the Site frame. Terrain regrades with each edit when cut and fill is on.',
          })}
        </p>
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.startTransition', message: 'Start transition' })}
          min={0}
          onCommit={(startTransition) => commit({ startTransition })}
          value={node.startTransition}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.endTransition', message: 'End transition' })}
          min={0}
          onCommit={(endTransition) => commit({ endTransition })}
          value={node.endTransition}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.wall.panel.thickness', message: 'Thickness' })}
          min={0}
          onCommit={(thickness) => commit({ thickness })}
          value={node.thickness}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.retainingHeight', message: 'Retaining height' })}
          min={0}
          onCommit={(retainingHeight) => commit({ retainingHeight })}
          value={node.retainingHeight}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.slopeLimit', message: 'Slope limit' })}
          min={0}
          onCommit={(maxSlopePercent) => commit({ maxSlopePercent })}
          unit="%"
          value={node.maxSlopePercent}
        />
        <label className="flex items-center justify-between py-1 text-xs">
          {i18n._({ id: 'node.ramp.panel.use', message: 'Use' })}
          <select
            aria-label={i18n._({ id: 'node.ramp.panel.rampUse', message: 'Ramp use' })}
            className="rounded border border-border bg-background px-2 py-1"
            onChange={(event) => commit({ use: event.target.value as RampNode['use'] })}
            value={node.use}
          >
            <option value="vehicle">
              {i18n._({ id: 'node.ramp.panel.vehicle', message: 'Vehicle' })}
            </option>
            <option value="pedestrian">
              {i18n._({ id: 'node.ramp.panel.pedestrian', message: 'Pedestrian' })}
            </option>
          </select>
        </label>
        <label className="flex items-center justify-between py-1 text-xs">
          {i18n._({ id: 'node.site.panel.terrain', message: 'Terrain' })}
          <select
            aria-label={i18n._({ id: 'node.ramp.panel.terrainMode', message: 'Ramp terrain mode' })}
            className="rounded border border-border bg-background px-2 py-1"
            onChange={(event) =>
              commit({ terrainMode: event.target.value as RampNode['terrainMode'] })
            }
            value={node.terrainMode}
          >
            <option value="cut-fill">
              {i18n._({ id: 'node.ramp.panel.cutFill', message: 'Cut and fill' })}
            </option>
            <option value="none">
              {i18n._({ id: 'node.ramp.panel.leaveTerrain', message: 'Leave terrain' })}
            </option>
          </select>
        </label>
      </PanelSection>
      <PanelSection title={i18n._({ id: 'node.ramp.panel.measured', message: 'Measured profile' })}>
        <p className="text-xs">
          {i18n._({
            id: 'node.ramp.panel.lengthRise',
            message: 'Length {length} m · Rise {rise} m',
            values: { length: fixed(facts.lengthM, 2), rise: fixed(facts.riseM, 2) },
          })}
        </p>
        <p className="text-xs">
          {i18n._({
            id: 'node.ramp.panel.slopes',
            message: 'Average slope {average}% · Maximum {maximum}%',
            values: {
              average: fixed(facts.averageSlopePercent, 1),
              maximum: fixed(facts.maximumSlopePercent, 1),
            },
          })}
        </p>
        {facts.warnings.map((warning, index) => (
          <p className="py-1 text-xs text-amber-600" key={`${warning.code}-${index}`}>
            {warning.message}
          </p>
        ))}
      </PanelSection>
      <PanelSection title={i18n._({ id: 'node.ramp.panel.centreline', message: 'Centreline' })}>
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.startX', message: 'Start X' })}
          onCommit={(x) => commit(moveRampPoint(node, 0, [x, node.start[1]]))}
          value={node.start[0]}
        />
        <CommittedSlider
          label={i18n._({ id: 'node.ramp.panel.startZ', message: 'Start Z' })}
          onCommit={(z) => commit(moveRampPoint(node, 0, [node.start[0], z]))}
          value={node.start[1]}
        />
        <RampCentrelineEditor commit={commit} node={node} report={setError} />
      </PanelSection>
    </PanelWrapper>
  )
}
