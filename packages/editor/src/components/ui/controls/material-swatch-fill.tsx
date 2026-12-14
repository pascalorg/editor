'use client'

import type { MaterialSwatch } from '@pascal-app/core'
import { type CSSProperties, type HTMLAttributes, useMemo, useSyncExternalStore } from 'react'
import {
  materialSwatchStyle,
  type SwatchImageState,
  subscribeSwatchImages,
  swatchImageCandidates,
  swatchImageSource,
} from '../../../lib/material-swatch-style'

type SwatchLike = Pick<MaterialSwatch, 'color' | 'imageUrl'> & { tinted?: boolean }

/** Where `imageUrl` actually loads from (host, then asset base), once one has. */
export function useSwatchImage(imageUrl: string | null | undefined): {
  state: SwatchImageState
  url: string | null
} {
  const candidates = useMemo(() => (imageUrl ? swatchImageCandidates(imageUrl) : []), [imageUrl])
  // A string snapshot, so React sees a stable value between changes.
  const snapshot = useSyncExternalStore(
    subscribeSwatchImages,
    () => {
      if (candidates.length === 0) return 'failed|'
      const { state, url } = swatchImageSource(candidates)
      return `${state}|${url ?? ''}`
    },
    () => 'loading|',
  )
  const split = snapshot.indexOf('|')
  return {
    state: snapshot.slice(0, split) as SwatchImageState,
    url: snapshot.slice(split + 1) || null,
  }
}

/** The swatch's style once its image has loaded; its flat colour before, or if it fails. */
export function useMaterialSwatchStyle(swatch: SwatchLike): CSSProperties {
  const { state, url } = useSwatchImage(swatch.imageUrl)
  return materialSwatchStyle({ ...swatch, imageUrl: url }, state)
}

/** A swatch surface (`div` or `span`), for lists that cannot call the hook per item. */
export function MaterialSwatchFill({
  swatch,
  as: Tag = 'div',
  style,
  ...props
}: HTMLAttributes<HTMLElement> & { swatch: SwatchLike; as?: 'div' | 'span' }) {
  const swatchStyle = useMaterialSwatchStyle(swatch)
  return <Tag {...props} style={{ ...swatchStyle, ...style }} />
}
