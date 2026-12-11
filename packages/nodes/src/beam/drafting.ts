import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  beamTopReferencePatch,
  createBeam,
} from '@pascal-app/core'
import type { WallPlanPoint } from '@pascal-app/editor'
import { type BeamDraftChoices, useBeamDraft } from './draft-settings'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>

/**
 * The beam a draft makes from `start` to `end` on `levelId` with the tool's choices, its top set
 * from the chosen reference; `seed` (a preset the host armed the tool with) overrides them.
 */
export function draftBeam(
  start: WallPlanPoint,
  end: WallPlanPoint,
  levelId: string,
  nodes: Nodes,
  choices: BeamDraftChoices = useBeamDraft.getState(),
  seed?: Readonly<Record<string, unknown>> | null,
  fields: Partial<BeamNode> = {},
): BeamNode {
  const base = createBeam({
    start,
    end,
    preset: choices.preset,
    material: choices.material,
    levelId,
  })
  const placed = { ...base, ...beamTopReferencePatch(nodes, base, choices.top) }
  return BeamNode.parse({
    ...placed,
    ...(seed ?? {}),
    ...fields,
    id: base.id,
    type: 'beam',
    start,
    end,
    parentId: levelId,
  })
}
