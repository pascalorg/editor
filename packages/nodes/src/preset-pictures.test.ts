import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AnyNode, ParametricDescriptor, ParamField } from '@pascal-app/core'
import { builtinPlugin } from './index'

const PUBLIC = join(import.meta.dir, '../../../apps/editor/public')
const ICONS = join(PUBLIC, 'icons')

const attempt = <T>(make: () => T): T | null => {
  try {
    return make()
  } catch {
    return null
  }
}

/** A new thing of every kind; one that is only ever drawn has no thing to start from. */
const things = (builtinPlugin.nodes ?? []).flatMap(({ schema, defaults, parametrics }) => {
  const node = attempt(() => schema.parse(defaults()) as AnyNode)
  return node ? [{ node, parametrics: parametrics as ParametricDescriptor<AnyNode> }] : []
})

/** The pictures of every preset gallery the panels of those things show, by kind and field. */
function galleries() {
  const found: Record<string, (string | undefined)[]> = {}
  for (const { node, parametrics } of things) {
    // What a panel offers can depend on what the thing is part of: each is tried under every other.
    for (const parent of [null, ...things.map(({ node }) => node)]) {
      if (parent === node) continue
      const child = { ...node, parentId: parent?.id ?? null } as AnyNode
      const nodes = {
        ...(parent && { [parent.id]: { ...parent, children: [child.id] } as AnyNode }),
        [child.id]: child,
      }
      const sceneApi = { nodes: () => nodes, get: (id: string) => nodes[id] }
      const groups =
        attempt(() => parametrics?.target?.groups?.(child as never, { sceneApi } as never)) ??
        parametrics?.groups ??
        []
      for (const field of groups.flatMap((group) => group.fields as ParamField<AnyNode>[]))
        if (field.kind === 'preset' && field.presets.some(({ image }) => image))
          found[`${node.type}.${String(field.key)}`] = field.presets.map(({ image }) => image)
    }
  }
  return found
}

test('every preset of a gallery with pictures has one, and the file is there', () => {
  const found = galleries()
  const missing = Object.entries(found).flatMap(([gallery, images]) =>
    images.flatMap((image) =>
      image?.startsWith('data:image/') || (image && existsSync(join(PUBLIC, image)))
        ? []
        : [`${gallery}: ${image}`],
    ),
  )
  expect(missing).toEqual([])
  // A folder of pictures no gallery shows: its panel lost them. `fittings` are the MEP tool's tiles.
  const shown = new Set(
    Object.values(found)
      .flat()
      .flatMap((image) => (image?.startsWith('/icons/') ? [dirname(join(PUBLIC, image))] : [])),
  )
  const folders = readdirSync(ICONS, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  expect(folders.map(({ name }) => name).filter((name) => !shown.has(join(ICONS, name)))).toEqual([
    'fittings',
  ])
})
