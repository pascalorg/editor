import {
  type AnyNode,
  computeRoomVolume,
  type IntentTopConfig,
  polygonInteriorPoint,
  type ZoneNode,
} from '@pascal-app/core'

export const zoneTopIntent: IntentTopConfig<ZoneNode> = {
  handlePlacement: {
    position: (zone, api) => {
      const [x, z] = polygonInteriorPoint(zone)
      const top = computeRoomVolume(zone, api.nodes() as Record<string, AnyNode>)?.maxTopY
      return [x, (top ?? zone.ceilingHeight) + 0.15, z]
    },
  },
  gridSnap: true,
  heightText: (zone, nodes, length) => {
    const volume = computeRoomVolume(zone, nodes as Record<string, AnyNode>)
    if (!volume?.sloped) return null
    return /* i18n */ {
      id: 'node.zone.panel.slopedHeight',
      message: '{average} average, {highest} highest',
      values: { average: length(volume.meanClearHeight), highest: length(volume.maxClearHeight) },
    }
  },
  resetToDefault: (zone) => {
    if (!zone.top) return null
    return {
      label: /* i18n */ { id: 'node.zone.panel.useStoreyHeight', message: 'Use storey height' },
      patch: { top: undefined },
    }
  },
}
