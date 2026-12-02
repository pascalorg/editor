import type { MaterialSwatch } from '@pascal-app/core'
import type { CSSProperties } from 'react'

/**
 * The CSS that paints a material swatch: the image over its colour, and a tinted
 * albedo multiplied by the colour, as the 3D material tints its map. An image
 * also masks the swatch, so a cut-out thumbnail (a rendered sphere) shows
 * nothing around it.
 */
export function materialSwatchStyle({
  color,
  imageUrl,
  tinted,
}: Pick<MaterialSwatch, 'color' | 'imageUrl'> & { tinted?: boolean }): CSSProperties {
  if (!imageUrl) return { backgroundColor: color }
  const image = `url(${JSON.stringify(imageUrl)})`
  return {
    backgroundColor: color,
    backgroundImage: image,
    backgroundPosition: 'center',
    backgroundSize: 'cover',
    ...(tinted ? { backgroundBlendMode: 'multiply' } : {}),
    maskImage: image,
    maskPosition: 'center',
    maskSize: 'cover',
    maskRepeat: 'no-repeat',
  }
}
