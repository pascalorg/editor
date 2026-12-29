'use client'

import { type TerrainBreakNode, usePascalI18n } from '@pascal-app/core'
import { CommittedSlider } from '../shared/committed-slider'

type Options = Pick<TerrainBreakNode, 'kind' | 'left' | 'right'>

const SIDES = {
  left: {
    side: /* i18n */ { id: 'node.terrainBreak.leftSide', message: 'Left side' },
    mode: /* i18n */ { id: 'node.terrainBreak.leftMode', message: 'Left height mode' },
    elevation: /* i18n */ { id: 'node.terrainBreak.leftElevation', message: 'Left elevation' },
  },
  right: {
    side: /* i18n */ { id: 'node.terrainBreak.rightSide', message: 'Right side' },
    mode: /* i18n */ { id: 'node.terrainBreak.rightMode', message: 'Right height mode' },
    elevation: /* i18n */ { id: 'node.terrainBreak.rightElevation', message: 'Right elevation' },
  },
}

export function TerrainBreakOptions({
  value,
  onChange,
}: {
  value: Options
  onChange: (patch: Partial<Options>) => void
}) {
  const i18n = usePascalI18n()
  return (
    <div className="space-y-2 text-xs">
      <label className="flex items-center justify-between">
        {i18n._({ id: 'node.terrainBreak.kind', message: 'Kind' })}
        <select
          aria-label={i18n._({ id: 'node.terrainBreak.breakKind', message: 'Terrain break kind' })}
          className="rounded border border-border bg-background px-2 py-1"
          onChange={(event) => onChange({ kind: event.target.value as Options['kind'] })}
          value={value.kind}
        >
          <option value="cliff">
            {i18n._({ id: 'node.terrainBreak.cliff', message: 'Cliff' })}
          </option>
          <option value="retaining">
            {i18n._({ id: 'node.terrainBreak.retaining', message: 'Retaining' })}
          </option>
          <option value="soil">{i18n._({ id: 'node.terrainBreak.soil', message: 'Soil' })}</option>
        </select>
      </label>
      {(['left', 'right'] as const).map((side) => (
        <div className="space-y-1" key={side}>
          <label className="flex items-center justify-between">
            {i18n._(SIDES[side].side)}
            <select
              aria-label={i18n._(SIDES[side].mode)}
              className="rounded border border-border bg-background px-2 py-1"
              onChange={(event) =>
                onChange({ [side]: event.target.value === 'ground' ? 'ground' : 0 })
              }
              value={value[side] === 'ground' ? 'ground' : 'height'}
            >
              <option value="ground">
                {i18n._({ id: 'node.terrainBreak.keepGround', message: 'Keep ground' })}
              </option>
              <option value="height">
                {i18n._({ id: 'node.terrainBreak.setHeight', message: 'Set height' })}
              </option>
            </select>
          </label>
          {typeof value[side] === 'number' && (
            <CommittedSlider
              label={i18n._(SIDES[side].elevation)}
              onCommit={(height) => onChange({ [side]: height })}
              value={value[side] as number}
            />
          )}
        </div>
      ))}
    </div>
  )
}
