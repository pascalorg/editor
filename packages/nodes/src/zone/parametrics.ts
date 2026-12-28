import {
  type AnyNode,
  computeRoomVolume,
  formatAreaLabel,
  formatVolumeLabel,
  type ParametricDescriptor,
  type ParamGroup,
  type ParamValues,
  type ZoneNode,
} from '@pascal-app/core'

function zoneVolumeGroups(): ParamGroup<ParamValues>[] {
  return [
    {
      label: 'Volume',
      fields: [
        {
          key: 'volume',
          kind: 'text',
          readOnly: true,
          label: /* i18n */ { id: 'node.zone.panel.volume', message: 'Volume' },
        },
        {
          key: 'wallArea',
          kind: 'text',
          readOnly: true,
          label: /* i18n */ { id: 'node.zone.panel.wallArea', message: 'Wall surface' },
        },
        {
          key: 'ceilingArea',
          kind: 'text',
          readOnly: true,
          label: /* i18n */ { id: 'node.zone.panel.ceilingArea', message: 'Ceiling surface' },
        },
      ],
    },
  ]
}

export const zoneParametrics: ParametricDescriptor<ZoneNode> = {
  groups: [],
  target: {
    groups: () => zoneVolumeGroups(),
    value: (zone, key, { sceneApi, display }) => {
      const vol = computeRoomVolume(zone, sceneApi.nodes() as Readonly<Record<string, AnyNode>>)
      if (!vol) return '—'
      const unit = display?.unit ?? 'metric'
      switch (key) {
        case 'volume':
          return formatVolumeLabel(vol.volume, unit, 2)
        case 'wallArea':
          return formatAreaLabel(vol.wallArea, unit, 2)
        case 'ceilingArea':
          return formatAreaLabel(vol.ceilingArea, unit, 2)
        default:
          return undefined
      }
    },
    preview: () => null,
    commit: () => {},
  },
  trailingSection: () => import('./quantities-panel'),
}
