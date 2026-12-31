import { type AnyNode, keyLabel, TUNING, useScene } from '@pascal-app/core'
import { DRAWING_LEG_EXTENSION_KEY, type DrawingLegExtension } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { ductBodyPaint } from '../shared/duct-body-paint'
import { isPortKind } from '../shared/linked-port'
import { ductHandles } from '../shared/run-handles'
import { createRunHangerToolHint } from '../shared/run-hanger-mode'
import { ductRunToolOptions } from '../shared/run-tool-options'
import { drawDuct } from './draw-plan'
import { ductMoveHandle } from './move'
import { ductSegmentParametrics } from './parametrics'
import { DuctPicture } from './preview'
import type { DuctSegmentNode } from './schema'

/**
 * R / T roll a selected rect / oval run's cross-section ±45° around its
 * drawn line, so a rectangular trunk can be turned on its side after
 * placement. Round runs look identical at any roll, so the action gates
 * itself off for them (`appliesTo`) and the editor's default rotation —
 * a no-op for a node with no `rotation` field — takes over harmlessly.
 */
function rollDuctSegment(node: AnyNode, steps: 1 | -1): void {
  const duct = node as DuctSegmentNode
  useScene.getState().updateNode(duct.id, { roll: duct.roll + steps * TUNING.turn.key })
}

export const ductSegmentEditContribution: NodeEditContribution<typeof DuctSegmentNode> = {
  drafting: { surfaceQuery: true, cancelOnHistoryJump: true },
  // Directional run: like a wall, drafting sets a direction, so it takes the
  // structural snapping context (grid / lines / angles / off) with a 15° angle
  // lock available as a cyclable mode.
  snapProfile: 'structural',
  capabilities: {
    paint: ductBodyPaint,
  },
  parametrics: ductSegmentParametrics,
  // R / T roll a selected rect / oval run ±45° around its drawn line.
  // `appliesTo` lets round runs fall through to the editor's default
  // (harmless — duct-segment has no `rotation` field).
  keyboardActions: {
    r: {
      appliesTo: (node) => isPortKind(node, 'duct-segment') && node.shape !== 'round',
      run: (node) => rollDuctSegment(node, 1),
    },
    t: {
      appliesTo: (node) => isPortKind(node, 'duct-segment') && node.shape !== 'round',
      run: (node) => rollDuctSegment(node, -1),
    },
  },
  handles: (duct, sceneApi) => [ductMoveHandle(duct), ...ductHandles(duct, sceneApi)],
  floorplanDependsOnSiblings: true,
  extensions: {
    [DRAWING_LEG_EXTENSION_KEY]: {
      recipe: drawDuct,
      Preview: DuctPicture,
    } satisfies DrawingLegExtension,
  },
  toolChoices: [
    {
      key: keyLabel('system'),
      patches: [{ shape: 'oval' }, { shape: 'round' }, { shape: 'rect' }],
    },
    { key: keyLabel('hangers'), patches: [{ autoHangers: true }, { autoHangers: false }] },
  ],
  toolOptions: ductRunToolOptions,
  toolHints: [
    { key: 'Click', label: 'Start segment' },
    { key: 'Click again', label: 'Place and continue' },
    { key: keyLabel('vertical'), label: 'Place one vertical leg' },
    { key: 'Alt', label: 'Draw freely' },
    { key: keyLabel('smaller', 'larger'), label: 'Duct diameter down / up' },
    { key: keyLabel('system'), label: 'Round / rectangular / oval' },
    createRunHangerToolHint('duct-segment'),
    { key: 'Esc', label: 'End run, then leave drawing' },
  ],
}
