import type { TerrainBreakNode, ToolOption } from '@pascal-app/core'
import { create } from 'zustand'

/** The words of a break's options, the same in its tool and its inspector. */
export const BREAK_KINDS = {
  cliff: /* i18n */ { id: 'node.terrainBreak.cliff', message: 'Cliff' },
  retaining: /* i18n */ { id: 'node.terrainBreak.retaining', message: 'Retaining' },
  soil: /* i18n */ { id: 'node.terrainBreak.soil', message: 'Soil' },
}
export const SIDE_MODES = {
  ground: /* i18n */ { id: 'node.terrainBreak.keepGround', message: 'Keep ground' },
  height: /* i18n */ { id: 'node.terrainBreak.setHeight', message: 'Set height' },
}
export const SIDES = {
  left: {
    side: /* i18n */ { id: 'node.terrainBreak.leftSide', message: 'Left side' },
    elevation: /* i18n */ { id: 'node.terrainBreak.leftElevation', message: 'Left elevation' },
  },
  right: {
    side: /* i18n */ { id: 'node.terrainBreak.rightSide', message: 'Right side' },
    elevation: /* i18n */ { id: 'node.terrainBreak.rightElevation', message: 'Right elevation' },
  },
}
export const KIND_LABEL = /* i18n */ {
  id: 'node.terrainBreak.breakKind',
  message: 'Terrain break kind',
}

type Side = keyof typeof SIDES
type BreakDraft = Pick<TerrainBreakNode, 'kind'> & Record<Side, number | 'ground'>

/** What the next break is drawn with. Elevations are in the Site's frame. */
export const useTerrainBreakDraft = create<BreakDraft>(() => ({
  kind: 'cliff',
  left: 1,
  right: 'ground',
}))

const subscribe = (onChange: () => void) => useTerrainBreakDraft.subscribe(onChange)

const sideOptions = (side: Side): ToolOption[] => {
  const numeric = () => typeof useTerrainBreakDraft.getState()[side] === 'number'
  return [
    {
      id: `${side}Mode`,
      label: SIDES[side].side,
      subscribe,
      value: () => (numeric() ? 'height' : 'ground'),
      set: (mode) => useTerrainBreakDraft.setState({ [side]: mode === 'height' ? 0 : 'ground' }),
      choices: (['ground', 'height'] as const).map((value) => ({
        value,
        label: SIDE_MODES[value],
        description: /* i18n */ {
          id: 'node.terrainBreak.draft.elevations',
          message: 'Elevations are absolute Site metres.',
        },
      })),
    },
    {
      id: side,
      label: SIDES[side].elevation,
      choices: [],
      input: { step: 0.05, unit: 'm' },
      subscribe,
      visible: { subscribe, value: numeric },
      value: () => String(useTerrainBreakDraft.getState()[side]),
      set: (value) => {
        const height = Number(value)
        if (Number.isFinite(height)) useTerrainBreakDraft.setState({ [side]: height })
      },
    },
  ]
}

export const terrainBreakToolOptions: readonly ToolOption[] = [
  {
    id: 'kind',
    label: KIND_LABEL,
    subscribe,
    value: () => useTerrainBreakDraft.getState().kind,
    set: (kind) => {
      if (kind in BREAK_KINDS)
        useTerrainBreakDraft.setState({ kind: kind as TerrainBreakNode['kind'] })
    },
    choices: (Object.keys(BREAK_KINDS) as TerrainBreakNode['kind'][]).map((value) => ({
      value,
      label: BREAK_KINDS[value],
      description: /* i18n */ {
        id: 'node.terrainBreak.draft.help',
        message:
          'Click two points to set the direction. The straight boundary extends across the lot. Left and right follow that direction.',
      },
    })),
  },
  ...sideOptions('left'),
  ...sideOptions('right'),
]
