import { expect, test } from 'bun:test'
import {
  type AnyNode,
  FenceNode,
  nodeRegistry,
  registerNode,
  resolveNodeSurfacePose,
  type SurfaceBinding,
  WallNode,
} from '@pascal-app/core'
import { placeHostedOpening } from '@pascal-app/editor'
import { ductTerminalRenderDefinition } from '../duct-terminal/definition.render'
import { fenceGateDefinition, fenceOpeningDefinition } from '../fence-feature/definition'
import { itemRenderDefinition } from '../item/definition.render'
import { proceduralItemRenderDefinition } from '../procedural-item/definition.render'

// A definition's geometry conventions must also work under a plugin's kind name.
for (const definition of [
  itemRenderDefinition,
  proceduralItemRenderDefinition,
  ductTerminalRenderDefinition,
]) {
  test(`${definition.kind}: surface pose travels with the definition`, () => {
    nodeRegistry._reset()
    const host = WallNode.parse({ id: 'wall_pose', start: [0, 0], end: [4, 4] })
    const binding: SurfaceBinding = {
      target: host.id,
      feature: 'a',
      u: 2,
      v: 1,
      offset: 0.2,
      pose: 'normal',
    }
    const defaults = definition.defaults()
    const node = definition.schema.parse({
      ...defaults,
      ...('recipe' in defaults
        ? {
            recipe: {
              ...defaults.recipe,
              mounting: { attachTo: 'wall-side', reference: 'mount' },
              surfaces: [
                {
                  id: 'mount',
                  label: 'Mount',
                  rotation: [-Math.PI / 2, 0, 0],
                  position: [0, 0, 0],
                  size: [1, 1],
                },
              ],
            },
          }
        : {}),
    }) as AnyNode
    registerNode(definition as never)
    const expected = resolveNodeSurfacePose(node, binding, host.id, { [host.id]: host }, 0.7)
    const kind = `test:${definition.kind}`
    registerNode({ ...definition, kind, elementBase: false } as never)
    const actual = resolveNodeSurfacePose(
      { ...node, type: kind } as AnyNode,
      binding,
      host.id,
      { [host.id]: host },
      0.7,
    )
    expect(actual).toEqual(expected)
    if (definition.kind === 'duct-terminal') expect(actual.rotation).toBeCloseTo(0)
    else {
      expect(actual.rotation).toBeArray()
      const rotation = actual.rotation as number[]
      expect(rotation[0]).toBeCloseTo(0)
      expect(rotation[1]).toBeCloseTo(0)
      expect(rotation[2]).toBeCloseTo(definition.kind === 'item' ? 0.7 : 0)
    }
    if (definition.kind === 'procedural-item') expect(actual.position).toEqual([2, 1, 0.2])
  })
}

for (const definition of [fenceGateDefinition, fenceOpeningDefinition]) {
  test(`${definition.kind}: opening placement dispatches the definition's host hook`, () => {
    const host = FenceNode.parse({ id: 'fence_hook', start: [0, 0], end: [10, 0] })
    const node = definition.schema.parse(definition.defaults())
    const placement = definition.placement!
    // Overriding the definition must affect the actual family solver, including rejection.
    const proposal = placeHostedOpening(
      node,
      {
        ...placement,
        placeOnHost: (draft, context) => ({
          node: { ...draft, parentId: context.host.id, center: 7 },
          valid: false,
        }),
      } as never,
      { host, point: [2.13, 0, 0], parentId: host.id, gridStep: 0.25, view: '3d' },
      { [host.id]: host },
    )
    expect(proposal).toMatchObject({ node: { center: 7, parentId: host.id }, valid: false })
  })
}
