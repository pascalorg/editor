import type { Object3D } from 'three'

/**
 * Tracks version stamps for `linked-level-system.tsx`-owned proxy roots so
 * `scene-matrices` can safely fold and skip idle proxy subtrees without
 * affecting standalone `linkedLevelProxy` test groups.
 */
export const managedLinkedProxyVersions = new WeakMap<Object3D, number>()

let nextManagedProxyVersion = 0

/** Bumps the version of a managed linked-level proxy root after subtree mutations. */
export function bumpManagedLinkedProxy(proxyRoot: Object3D): number {
  const version = ++nextManagedProxyVersion
  managedLinkedProxyVersions.set(proxyRoot, version)
  return version
}

/** Stops tracking a disposed or detached linked-level proxy root. */
export function clearManagedLinkedProxy(proxyRoot: Object3D): void {
  managedLinkedProxyVersions.delete(proxyRoot)
}
