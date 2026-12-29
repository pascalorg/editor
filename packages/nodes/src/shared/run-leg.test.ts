import { expect, test } from 'bun:test'
import {
  DuctSegmentNode,
  LevelNode,
  PipeSegmentNode,
  placementEditChanges,
  withPortPlacementLinks,
} from '@pascal-app/core'
import type { RunPoint, RunSurfaceTarget } from '@pascal-app/editor/distribution'
import { planDuctLeg } from '../duct-segment/draw-plan'
import { planPipeLeg } from '../pipe-segment/draw-plan'
import { createDuctRunEndCap, createPipeRunEndCap } from './automatic-run-end-cap'

const parent = LevelNode.parse({})
const surface: RunSurfaceTarget = {
  kind: 'floor',
  levelId: parent.id,
  frame: { origin: [0, 0, 0], tangent: [1, 0, 0], bitangent: [0, 0, 1], normal: [0, 1, 0] },
}
const free = (point: RunPoint) => ({ point, port: null, body: null })

const settings = {
  autoHangers: true,
  hangerSpacing: 1.25,
  hangerMaxReach: 4,
  hangerStyle: 'double',
}
const source = {
  parentId: parent.id,
  path: [
    [-3, 0, 0],
    [3, 0, 0],
  ],
  ...settings,
}
const pipe = PipeSegmentNode.parse(source)
const duct = DuctSegmentNode.parse(source)
for (const [trunk, cap] of [
  [pipe, createPipeRunEndCap(pipe)!],
  [duct, createDuctRunEndCap(duct)!],
] as const) {
  test(`${trunk.type} crossing uses only the snapshot and keeps the far cap and hangers on retry`, () => {
    cap.parentId = parent.id
    cap.links = [{ port: 'inlet', target: trunk.id, targetPort: 'end', mode: 'linked' }]
    trunk.links = [{ port: 'end', target: cap.id, targetPort: 'inlet', mode: 'linked' }]
    cap.metadata.note = 'keep'
    const nodes = { [parent.id]: parent, [trunk.id]: trunk, [cap.id]: cap }
    const before = structuredClone(nodes)
    const input = {
      nodes,
      parentId: parent.id,
      surface,
      start: free([0, 0, -3]),
      sample: free([0, 0, 3]),
      id: (kind: string, role: string) => `${kind}_${role}`,
    }
    const propose = () =>
      trunk === pipe
        ? planPipeLeg({
            ...input,
            options: { diameter: 0.0508, pipeMaterial: 'pvc', system: 'waste', grade: null },
          })
        : planDuctLeg({
            ...input,
            options: { shape: 'round', diameter: 0.1524, width: 0.3048, height: 0.2032 },
          })
    const plan = propose()
    expect(propose()).toEqual(plan)
    expect(nodes).toEqual(before)
    const edit = placementEditChanges(plan.edit!)
    const tail = edit.create.find(
      ({ node }) => 'path' in node && node.path?.at(-1)?.[0] === 3,
    )!.node
    expect(tail).toMatchObject({ ...settings, links: [] })
    expect(edit.update.find((change) => change.id === cap.id)?.data.metadata).toEqual({
      ...cap.metadata,
      automaticRunEndCapOwnerId: tail.id,
    })
    expect(plan.next?.point).toEqual(input.sample.point)
    expect(plan.next?.port?.nodeId).toBe(plan.runs[1]!.id)
    const linked = withPortPlacementLinks(nodes, edit)
    expect(linked.delete).toEqual([])
    expect(linked.update.find((change) => change.id === cap.id)?.data).toMatchObject({
      links: [{ port: 'inlet', target: tail.id, targetPort: 'end', mode: 'linked' }],
      metadata: { ...cap.metadata, automaticRunEndCapOwnerId: tail.id },
    })
  })
}
