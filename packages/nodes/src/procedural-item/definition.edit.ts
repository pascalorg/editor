import type { CanonicalHandleDescriptor as HandleDescriptor } from '@pascal-app/core'

import {
  resolveNodeSurfacePose,
  surfaceLinks,
  toggleMechanism,
  useInteractive,
  useScene,
} from '@pascal-app/core'

import {
  boundsOf,
  boxCorners,
  evaluateRecipe,
  frame,
  operableParts,
  type ProceduralItemNode,
  previewParameterPatch,
  setProceduralMaterial,
  snapParameters,
  transformPoint,
  validateProceduralPlacement,
} from '@pascal-app/core/procedural-items'

import { useFloorplanMode } from '@pascal-app/editor'
import { decorateProceduralEmission } from '@pascal-app/viewer'
import type { NodeEditContribution } from '../definition-contributions'
import { itemPaint } from '../item/paint'
import { attachmentNeeds } from '../shared/attachment-needs'
import { proceduralMechanism, toggleItemLights } from '../shared/item-interactions'
import { restingFloorplanAffectedIds } from '../shared/resting-surface-plan'

function handleBounds(node: ProceduralItemNode, part?: string) {
  const e = evaluateRecipe(node.recipe, node.parameters)
  const shapes = part ? e.shapes.filter((shape) => shape.partId === part) : []
  return shapes.length
    ? boundsOf(
        shapes.flatMap((shape) =>
          shape.primitive === 'ellipsoid'
            ? (() => {
                const axes = frame(shape.position, shape.rotation).axes
                const extent = [0, 1, 2].map((i) =>
                  Math.hypot(...axes.map((axis, j) => (axis[i]! * shape.size[j]!) / 2)),
                ) as [number, number, number]
                return boxCorners(
                  shape.position.map((v, i) => v - extent[i]!) as [number, number, number],
                  shape.position.map((v, i) => v + extent[i]!) as [number, number, number],
                )
              })()
            : boxCorners(
                shape.size.map((v) => -v / 2) as [number, number, number],
                shape.size.map((v) => v / 2) as [number, number, number],
              ).map((point) => transformPoint(frame(shape.position, shape.rotation), point)),
        ),
      )
    : e
}

export const proceduralItemEditContribution: NodeEditContribution<typeof ProceduralItemNode> = {
  snapProfile: 'item',
  extensions: {
    'pascal:editor/floorplan': {
      directDrag: true,
      actionMenu: { actions: () => import('../shared/item-interaction-actions') },
    },
  },
  capabilities: {
    paint: {
      ...itemPaint,
      commit: ({ node, role, material, materialPreset }) =>
        setProceduralMaterial(node.id, role, materialPreset, material),
      applyPreview: (args) => {
        const restore = itemPaint.applyPreview?.(args)
        if (!restore) return restore
        const node = args.node
        if (node?.type !== 'procedural-item') return restore
        const lights = evaluateRecipe(node.recipe, node.parameters).lights
        const restoreEmission = decorateProceduralEmission(
          args.root,
          lights,
          useInteractive.getState().procedural[node.id]?.lightsOn ??
            useInteractive.getState().lampDefault,
        )
        return () => {
          restoreEmission()
          restore()
        }
      },
    },
  },
  parametrics: { groups: [], customPanel: () => import('@pascal-app/editor/procedural-items') },
  placement: {
    goesOn: (node) => attachmentNeeds(node.recipe.mounting?.attachTo),
    pose: 'vertical',
    snapTo: ['back'],
    fit: (node, { host, surface }) => {
      const hung = node.recipe.mounting?.attachTo === 'wall-side' && node.surfaceBinding && surface
      const { wallId } = hung ? surfaceLinks(host, surface.id) : {}
      return {
        node: {
          ...node,
          wallId,
          side: wallId ? (surface?.id === 'b' ? 'back' : 'front') : undefined,
        },
      }
    },
    plan: (node, nodes) => {
      try {
        validateProceduralPlacement(node, nodes)
        return { node }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { node, refused: { reason, alt: true } }
      }
    },
  },
  floorplanAffectedIds: restingFloorplanAffectedIds,
  keyboardActions: {
    r: {
      verb: 'flip',
      appliesTo: (value) => {
        const node = value as ProceduralItemNode
        return !!node.wallId || node.recipe.mounting?.attachTo === 'wall-side'
      },
      run: (value) => {
        const node = value as ProceduralItemNode
        const binding = node.surfaceBinding
        const flipped =
          binding && ['a', 'b'].includes(binding.feature)
            ? { ...binding, feature: binding.feature === 'a' ? 'b' : 'a' }
            : undefined
        const patch = {
          side: node.side === 'back' ? 'front' : 'back',
          ...(flipped
            ? {
                surfaceBinding: flipped,
                ...resolveNodeSurfacePose(node, flipped, node.parentId, useScene.getState().nodes),
              }
            : {}),
        } as Partial<ProceduralItemNode>
        const scene = useScene.getState()
        try {
          validateProceduralPlacement({ ...node, ...patch }, scene.nodes)
        } catch (error) {
          useFloorplanMode
            .getState()
            .showNotice(error instanceof Error ? error.message : String(error))
          return
        }
        scene.updateNode(node.id, patch)
      },
    },
    e: {
      appliesTo: (n) => {
        const recipe = (n as unknown as ProceduralItemNode).recipe
        return operableParts(recipe).length > 0 || recipe.parts.some((part) => part.light)
      },
      run: (n) =>
        proceduralMechanism.has(n) ? toggleMechanism(proceduralMechanism, n) : toggleItemLights(n),
    },
  },
  handles: (node) => {
    const result: HandleDescriptor<ProceduralItemNode>[] = []
    for (const p of node.recipe.parameters) {
      if (!p.axis) continue
      const axis = p.axis,
        index = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
      const downward = axis === 'y' && node.recipe.mounting?.attachTo === 'ceiling'
      result.push({
        kind: 'extent',
        latchGroup: p.part,
        faceNormal: Boolean(node.wallId),
        portal: node.recipe.mounting ? 'grandparent' : 'self',
        axis,
        direction: downward ? -1 : undefined,
        anchor: axis === 'y' ? (downward ? 'max' : 'min') : 'center',
        min: p.min,
        max: p.max,
        currentValue: (n) => n.parameters[p.id] ?? p.default,
        apply: (n, v, scene) =>
          previewParameterPatch(n, p.id, Math.min(p.max, Math.max(p.min, v)), () =>
            scene.nodes(),
          ) ?? {},
        commit: (n, patch, scene) => {
          const parameters = snapParameters(n.recipe, patch.parameters ?? n.parameters)
          validateProceduralPlacement({ ...n, parameters }, scene.nodes())
          scene.update(n.id as never, { parameters } as never)
        },
        placement: {
          clearance: {
            edge: (n) => handleBounds(n, p.part)[downward ? 'min' : 'max'][index],
            distance: 0.4,
          },
          position: (n) => {
            const b = handleBounds(n, p.part)
            const pos = b.max.map((v, i) => (i === index ? v + 0.15 : (b.min[i]! + v) / 2)) as [
              number,
              number,
              number,
            ]
            if (downward) pos[index] = b.min[index] - 0.15
            return pos
          },
        },
      })
    }
    return result
  },
  preview: () => import('./preview'),
}
