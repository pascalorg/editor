'use client'

import { formatNumber, type MessageDescriptor, usePascalI18n } from '@pascal-app/core'
import { GRADE_AROUND_HOUSE_LIMITS } from '@pascal-app/core/agent-tools'
import { Button } from '@pascal-app/viewer/ui'
import { useState } from 'react'
import { type GradeAroundHouseOutcome, gradeSiteAroundHouse } from '../../../lib/terrain-grade'
import { SegmentedControl } from './segmented-control'
import { SliderControl } from './slider-control'

type TerraceChoice = 'off' | '0.4' | '0.5' | '0.6'
type GradeEdge = 'ring' | 'rear' | 'front' | 'left' | 'right'

const WALL_KIND_OPTIONS = [
  { value: 'step', label: /* i18n */ { id: 'editor.terrainGrade.earthStep', message: 'Earth step' } },
  { value: 'built', label: /* i18n */ { id: 'editor.terrainGrade.builtWall', message: 'Built wall' } },
]
const LAWN_OPTIONS = [
  { value: 'off', label: /* i18n */ { id: 'editor.terrainGrade.noLawn', message: 'No lawn' } },
  { value: 'on', label: /* i18n */ { id: 'editor.terrainGrade.flatLawn', message: 'Flat lawn' } },
]
const EDGE_OPTIONS: Array<{ value: GradeEdge; label: MessageDescriptor }> = [
  { value: 'ring', label: /* i18n */ { id: 'editor.terrainGrade.around', message: 'Around' } },
  { value: 'rear', label: /* i18n */ { id: 'node.site.setback.rear', message: 'Rear' } },
  { value: 'front', label: /* i18n */ { id: 'node.site.setback.front', message: 'Front' } },
  { value: 'left', label: /* i18n */ { id: 'editor.paint.view.left', message: 'Left' } },
  { value: 'right', label: /* i18n */ { id: 'editor.paint.view.right', message: 'Right' } },
]
const PAD_OPTIONS = [
  { value: 'one', label: /* i18n */ { id: 'editor.terrainGrade.onePad', message: 'One pad' } },
  { value: 'levels', label: /* i18n */ { id: 'editor.terrainGrade.padPerLevel', message: 'Pad per level' } },
]

const TERRACE_OPTIONS: Array<{ value: TerraceChoice; label: MessageDescriptor | string }> = [
  { value: 'off', label: /* i18n */ { id: 'editor.terrainGrade.noTerraces', message: 'No terraces' } },
  { value: '0.4', label: '0.4 m' },
  { value: '0.5', label: '0.5 m' },
  { value: '0.6', label: '0.6 m' },
]

const GRADED = /* i18n */ { id: 'editor.terrainGrade.graded', message: 'Pad at {height} m: cut {cut} m³, fill {fill} m³.' }
const GRADED_SHORT = /* i18n */ { id: 'editor.terrainGrade.gradedShort', message: 'Pad at {height} m: cut {cut} m³, fill {fill} m³; the batter has not met the ground within its reach.' }

/** A pad at the house's floor and the bank down or up to the ground round it, by the agents' own rule. */
export function TerrainGradeSection({ disabled }: { disabled: boolean }) {
  const i18n = usePascalI18n()
  const fixed = (value: number, digits: number) =>
    formatNumber(value, { locale: i18n.getLocale(), min: digits, max: digits })
  const [grade, setGrade] = useState({
    run: 2,
    marginM: 1,
    riser: 'off' as TerraceChoice,
    wallM: 0,
    exactWall: false,
    flatLawn: false,
    lawnM: 2,
    edge: 'ring' as GradeEdge,
    perLevel: false,
  })
  const labelled = <V extends string>(options: readonly { value: V; label: MessageDescriptor | string }[]) =>
    options.map(({ value, label }) => ({ value, label: typeof label === 'string' ? label : i18n._(label) }))
  const [gradeOutcome, setGradeOutcome] = useState<GradeAroundHouseOutcome | null>(null)

  return (
    <div className="flex flex-col gap-1.5 border-border/60 border-t pt-3">
      <p className="px-0.5 text-muted-foreground text-xs">
        {i18n._({ id: 'editor.terrainGrade.help', message: 'Grade around the house: a pad at its floor, then a batter down or up to the ground, following its outline.' })}
      </p>
      <SliderControl
        label={i18n._({ id: 'editor.terrainGrade.batter', message: 'Batter 1 :' })}
        {...GRADE_AROUND_HOUSE_LIMITS.run}
        onChange={(run) => setGrade((current) => ({ ...current, run }))}
        precision={2}
        step={0.5}
        value={grade.run}
      />
      <SliderControl
        label={i18n._({ id: 'editor.terrainGrade.padMargin', message: 'Pad margin' })}
        {...GRADE_AROUND_HOUSE_LIMITS.marginM}
        onChange={(marginM) => setGrade((current) => ({ ...current, marginM }))}
        precision={2}
        step={0.5}
        unit="m"
        value={grade.marginM}
      />
      <SliderControl
        label={i18n._({ id: 'editor.terrainGrade.retainingStep', message: 'Retaining step' })}
        {...GRADE_AROUND_HOUSE_LIMITS.wallM}
        onChange={(wallM) => setGrade((current) => ({ ...current, wallM }))}
        precision={2}
        step={0.1}
        unit="m"
        value={grade.wallM}
      />
      <SegmentedControl
        aria-label={i18n._({ id: 'editor.terrainGrade.wallKind', message: 'Retaining wall kind' })}
        onChange={(kind) => setGrade((current) => ({ ...current, exactWall: kind === 'built' }))}
        options={labelled(WALL_KIND_OPTIONS)}
        value={grade.exactWall ? 'built' : 'step'}
      />
      <SegmentedControl
        aria-label={i18n._({ id: 'editor.terrainGrade.terraceRiser', message: 'Terrace riser' })}
        onChange={(riser) => setGrade((current) => ({ ...current, riser }))}
        options={labelled(TERRACE_OPTIONS)}
        value={grade.riser}
      />
      <SegmentedControl
        aria-label={i18n._({ id: 'editor.terrainGrade.lawnAfterBank', message: 'Lawn after the bank' })}
        onChange={(lawn) => setGrade((current) => ({ ...current, flatLawn: lawn === 'on' }))}
        options={labelled(LAWN_OPTIONS)}
        value={grade.flatLawn ? 'on' : 'off'}
      />
      {grade.flatLawn && (
        <SliderControl
          label={i18n._({ id: 'editor.terrainGrade.lawnHeight', message: 'Lawn height' })}
          onChange={(lawnM) => setGrade((current) => ({ ...current, lawnM }))}
          precision={2}
          step={0.05}
          unit="m"
          value={grade.lawnM}
        />
      )}
      <SegmentedControl
        aria-label={i18n._({ id: 'editor.terrainGrade.edge', message: 'Grade around the outline or across the lot along one side' })}
        onChange={(edge) => setGrade((current) => ({ ...current, edge }))}
        options={labelled(EDGE_OPTIONS)}
        value={grade.edge}
      />
      <SegmentedControl
        aria-label={i18n._({ id: 'editor.terrainGrade.pads', message: 'One pad or one pad per level' })}
        onChange={(pads) => setGrade((current) => ({ ...current, perLevel: pads === 'levels' }))}
        options={labelled(PAD_OPTIONS)}
        value={grade.perLevel ? 'levels' : 'one'}
      />
      <Button
        disabled={disabled}
        onClick={() =>
          setGradeOutcome(
            gradeSiteAroundHouse({
              run: grade.run,
              marginM: grade.marginM,
              ...(grade.riser === 'off' ? {} : { terraceRiserM: Number(grade.riser) }),
              ...(grade.wallM > 0 ? { wallM: grade.wallM, exactWall: grade.exactWall } : {}),
              ...(grade.flatLawn ? { upperLevelM: grade.lawnM } : {}),
              ...(grade.edge === 'ring' ? {} : { edgeFacing: grade.edge }),
              ...(grade.perLevel ? { padPerLevel: true } : {}),
            }),
          )
        }
        size="sm"
        type="button"
        variant="outline"
      >
        {i18n._({ id: 'editor.terrainGrade.grade', message: 'Grade around house' })}
      </Button>
      {gradeOutcome && (
        <p className="px-0.5 text-muted-foreground text-xs" role="status">
          {gradeOutcome.ok
            ? i18n._({ ...(gradeOutcome.daylightReached ? GRADED : GRADED_SHORT), values: { height: fixed(gradeOutcome.padHeightM, 2), cut: fixed(gradeOutcome.cutVolumeM3, 1), fill: fixed(gradeOutcome.fillVolumeM3, 1) } })
            : gradeOutcome.message}
        </p>
      )}
    </div>
  )
}
