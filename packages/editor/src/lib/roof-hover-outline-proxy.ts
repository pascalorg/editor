import type { Object3D } from 'three'

/** What to outline while a node that draws nothing of its own is hovered, by its id. */
export const hoverOutlineProxies = new Map<string, Object3D>()
