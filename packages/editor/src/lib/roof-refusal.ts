import { defaultI18n as i18n, type RoofHostRefusal } from '@pascal-app/core'

/** Why a roof cannot go up where it was put down, as the person is told. */
export const roofRefusalWords = ({ code }: RoofHostRefusal): string =>
  code === 'storey_above'
    ? i18n._({
        id: 'editor.roof.refusedStoreyAbove',
        message: 'A storey above is in the way of this roof, so nothing was changed.',
      })
    : i18n._({
        id: 'editor.roof.refusedNoBuilding',
        message: 'A roof needs a storey in a building, so nothing was changed.',
      })
