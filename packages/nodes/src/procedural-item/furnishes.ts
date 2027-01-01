import type { Furnishing } from '@pascal-app/core'

/**
 * A recipe can build anything, a facade as well as a chair, and neither its size nor its material
 * tells which. So it claims nothing, and is furniture only where its author gave it such a role.
 */
export const proceduralItemFurnishes = (): Furnishing => ({})
