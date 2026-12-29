'use client'

import {
  createSceneApi,
  formatNumber,
  persistedTerrainFieldOf,
  type TerrainBreakNode,
  terrainBreakFacts,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { PanelSection, PanelWrapper } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { commitTerrainBreakEdit } from './edit'
import { TerrainBreakOptions } from './options'

export default function TerrainBreakPanel({ node }: { node: TerrainBreakNode }) {
  const i18n = usePascalI18n()
  const fixed = (value: number, digits: number) =>
    formatNumber(value, { locale: i18n.getLocale(), min: digits, max: digits })
  const sceneApi = useMemo(() => createSceneApi(useScene), [])
  const [error, setError] = useState<string | null>(null)
  const [line, setLine] = useState(JSON.stringify(node.line))
  useEffect(() => setLine(JSON.stringify(node.line)), [node.line])
  const nodes = useScene((state) => state.nodes)
  const site = node.parentId ? nodes[node.parentId as keyof typeof nodes] : null
  const field = site?.type === 'site' ? persistedTerrainFieldOf(site, nodes) : null
  const facts = field ? terrainBreakFacts(node, field) : null
  const commit = useCallback(
    (patch: Partial<TerrainBreakNode>) => {
      try {
        commitTerrainBreakEdit(sceneApi, node.id, patch)
        setError(null)
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error))
      }
    },
    [sceneApi, node.id],
  )
  return (
    <PanelWrapper
      onClose={() => useViewer.getState().setSelection({ selectedIds: [] })}
      title={i18n._({ id: 'node.terrainBreak.panel.title', message: 'Terrain break' })}
      width={320}
    >
      {error && (
        <p className="px-3 py-2 text-xs text-red-500" role="alert">
          {error}
        </p>
      )}
      <PanelSection
        title={i18n._({ id: 'node.terrainBreak.panel.boundary', message: 'Vertical boundary' })}
      >
        <TerrainBreakOptions onChange={commit} value={node} />
        <p className="py-1 text-xs text-muted-foreground">
          {i18n._({
            id: 'node.terrainBreak.panel.sides',
            message:
              'Absolute Site elevations in metres. Looking along the line, left is to your left. A closed counterclockwise ring has its inside on the left. Keep ground never blends across the boundary.',
          })}
        </p>
      </PanelSection>
      <PanelSection
        title={i18n._({ id: 'node.terrainBreak.panel.line', message: 'Line in Site metres' })}
      >
        <textarea
          aria-label={i18n._({
            id: 'node.terrainBreak.panel.points',
            message: 'Terrain boundary points',
          })}
          className="w-full rounded border border-border bg-background p-2 text-xs"
          onBlur={() => {
            try {
              const points = JSON.parse(line)
              commit({ line: points })
            } catch (error) {
              setError(error instanceof Error ? error.message : String(error))
            }
          }}
          onChange={(event) => setLine(event.target.value)}
          rows={4}
          value={line}
        />
        <p className="py-1 text-xs text-muted-foreground">
          {i18n._({
            id: 'node.terrainBreak.panel.pairs',
            message:
              'Use [x,z] pairs. Open lines must be straight and span the lot. Closed convex rings repeat the first point. Crossings and bent open lines are not supported.',
          })}
        </p>
      </PanelSection>
      {facts && (
        <PanelSection
          title={i18n._({ id: 'node.terrainBreak.panel.measured', message: 'Measured boundary' })}
        >
          <p className="text-xs">
            {i18n._({
              id: 'node.terrainBreak.panel.length',
              message: 'Length: {length} m',
              values: { length: fixed(facts.lengthM, 2) },
            })}
          </p>
          <p className="text-xs">
            {i18n._({
              id: 'node.terrainBreak.panel.drop',
              message: 'Drop: {least}–{most} m',
              values: { least: fixed(facts.dropMinM, 2), most: fixed(facts.dropMaxM, 2) },
            })}
          </p>
          <p className="text-xs">
            {i18n._({
              id: 'node.terrainBreak.panel.area',
              message: 'Vertical area: {area} m²',
              values: { area: fixed(facts.faceAreaM2, 2) },
            })}
          </p>
        </PanelSection>
      )}
    </PanelWrapper>
  )
}
