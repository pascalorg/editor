import {
  type AnyNode,
  defaultI18n,
  formatLinearMeasurement,
  type LevelNode,
  openingsOwnedBy,
  type ParametricTargetContext,
  type ParamField,
  type ParamListItem,
  type ParamText,
  type ParamValues,
} from '@pascal-app/core'
import { localizedLevelName } from '@pascal-app/editor'

/** A name a person gave (a level, a deck) as inspector copy: shown as written, never translated. */
export function namedText(name: string): ParamText {
  return /* i18n */ { id: 'node.panel.name', message: '{name}', values: { name } }
}

/** A level as the rest of the editor names it: its own name, else "Floor 2" in the UI language. */
export const levelText = (
  level: LevelNode,
  { display }: Pick<ParametricTargetContext, 'display'>,
) => namedText(localizedLevelName(level, display?.i18n ?? defaultI18n, display?.locale ?? 'en'))

/** A measure as the viewer shows it. */
export const lengthText = (meters: number, { display }: Pick<ParametricTargetContext, 'display'>) =>
  formatLinearMeasurement(meters, display?.unit ?? 'metric', display?.metricNotation)

/** The switch for the opening of a stair or a lift. */
export const openingField = (label: ParamText): ParamField<ParamValues> => ({
  key: 'slabOpeningMode',
  kind: 'enum',
  display: 'segmented',
  label,
  options: ['none', 'destination'],
  optionLabels: {
    none: /* i18n */ { id: 'node.stair.panel.none', message: 'None' },
    destination: /* i18n */ { id: 'node.stair.panel.openingAuto', message: 'Automatic' },
  },
})

type Nodes = Readonly<Record<string, AnyNode>>

/** What that switch shows: an opening that is there is on, also where an old file says off. */
export const openingSwitch = (id: string, nodes: Nodes, stored: string) =>
  openingsOwnedBy(nodes, id).length ? 'destination' : stored

/** The openings that go with a change of that switch. */
export const openingsTurnedOff = (id: string, nodes: Nodes, patch: ParamValues) =>
  patch.slabOpeningMode === 'none' ? openingsOwnedBy(nodes, id).map((opening) => opening.id) : []

/** What a node has to say about itself (a check that fails, a limit it is over), one line each. */
export const noticesField = (
  key: string,
  notices: readonly { key: string; label: ParamText }[],
): ParamField<ParamValues>[] =>
  notices.length ? [{ key, kind: 'list', items: notices satisfies readonly ParamListItem[] }] : []
