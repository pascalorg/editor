// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { type AnyNode, SiteNode, TreeNode, useLiveNodeOverrides } from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { resolveMaterialRef } from '../../lib/materials'
import {
  buildGeometryContext,
  disposeGeometryChildren,
  type GeometryBuildCacheEntry,
  markGeometryBuildOutput,
  shouldReuseGeometryBuild,
} from './geometry-system'

test('geometry contexts resolve same-kind siblings once, on demand, with live overrides', () => {
  const site = SiteNode.parse({ id: 'site_lazy' })
  const tree = TreeNode.parse({ id: 'tree_self', parentId: site.id, heightM: 8 })
  const peer = TreeNode.parse({ id: 'tree_peer', parentId: site.id, heightM: 5 })
  let reads = 0
  const nodes: Record<string, AnyNode> = {
    [site.id]: { ...site, children: [tree.id, peer.id] },
    [tree.id]: tree,
    get [peer.id]() {
      reads++
      return peer
    },
  }
  const ctx = buildGeometryContext(tree, nodes, undefined, {})
  expect(reads).toBe(0)
  useLiveNodeOverrides.getState().set(peer.id, { heightM: 12 })
  try {
    expect(ctx.siblings).toMatchObject([{ id: peer.id, heightM: 12 }])
    expect(ctx.siblings).toBe(ctx.siblings)
    expect(reads).toBe(1)
  } finally {
    useLiveNodeOverrides.getState().clear(peer.id)
  }
})

describe('markGeometryBuildOutput', () => {
  test('glass slots in a geometry build stop casting without changing receiving', () => {
    const root = new Group()
    const panel = new Mesh(
      new BoxGeometry(),
      resolveMaterialRef('library:preset-glass', undefined)!,
    )
    const opaque = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    panel.castShadow = opaque.castShadow = true
    panel.receiveShadow = true
    opaque.receiveShadow = false
    root.add(panel, opaque)
    markGeometryBuildOutput(root)
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)
    expect(opaque.castShadow).toBe(true)
    expect(opaque.receiveShadow).toBe(false)
  })

  test('marks nested builder meshes for slot paint preview', () => {
    const root = new Group()
    const nested = new Group()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
    mesh.userData.slotId = 'appliance'
    nested.add(mesh)
    root.add(nested)

    markGeometryBuildOutput(root)

    expect(root.userData.__fromGeometry).toBe(true)
    expect(nested.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.slotId).toBe('appliance')
  })
})

describe('shouldReuseGeometryBuild', () => {
  test('rebuilds when the same node id remounts into a new group with the same key', () => {
    const cache = new Map<string, GeometryBuildCacheEntry>()
    const firstGroup = new Group()
    const remountedGroup = new Group()

    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(true)
    disposeGeometryChildren(firstGroup)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', remountedGroup, 'same-key')).toBe(false)
  })
})
