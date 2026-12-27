import type { AnyNode } from '@pascal-app/core'

/**
 * `{ ...node, ...patch }`, for a node of any kind. Written out, the compiler makes a type of the
 * spread for every kind there is, which costs whatever checks these sources gigabytes.
 */
export const nodeWith = (
  node: AnyNode | null | undefined,
  ...patches: (object | null | undefined | false)[]
): AnyNode => Object.assign({}, node, ...patches)

/** The same for a patch of a node of any kind. */
export const patchWith = (...patches: (object | null | undefined | false)[]): Partial<AnyNode> =>
  Object.assign({}, ...patches)
