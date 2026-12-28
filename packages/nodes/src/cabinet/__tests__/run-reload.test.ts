import { expect, test } from 'bun:test'
import { LevelNode } from '@pascal-app/core'
import {
  BASELINE_FAMILY_VERSIONS,
  familyVersionFields,
  normalizeScene,
  upgradeFamilies,
} from '@pascal-app/core/scene-migrations'
import { applyCabinetModuleInsertion } from '../insertion'
import { planRunModuleInsertion } from '../run-layout'
import { CabinetModuleNode, CabinetNode } from '../schema'
import { stageSceneEdit } from '../stage-edit'

test('a long run keeps its full span and all modules after insertion and reload', () => {
  const level = LevelNode.parse({})
  const run = CabinetNode.parse({ parentId: level.id })
  const modules = Array.from({ length: 8 }, (_, i) =>
    CabinetModuleNode.parse({
      parentId: run.id,
      position: [i * 0.5 + 0.25, 0.1, 0],
    }),
  )
  level.children = [run.id]
  run.children = modules.map((m) => m.id)
  const inserted = CabinetModuleNode.parse({ position: [2, 0.1, 0] })
  const plan = planRunModuleInsertion({ modules, insertion: inserted })
  if (!plan.ok) throw new Error('Could not plan insertion')
  const nodes = Object.fromEntries([level, run, ...modules].map((n) => [n.id, n]))
  const rootNodeIds = [level.id]
  const edited = stageSceneEdit(nodes, (sceneApi) => {
    applyCabinetModuleInsertion({ run, module: inserted, plan, sceneApi })
  })
  const saved = JSON.parse(
    JSON.stringify({ ...familyVersionFields(), nodes: edited.nodes, rootNodeIds }),
  )
  const loaded = normalizeScene(saved, { strict: false })
  expect(loaded.report.quarantined).toEqual([])
  expect(loaded.scene.nodes[run.id].width).toBeCloseTo(4.5)
  expect(loaded.scene.nodes[run.id].children).toHaveLength(9)
  expect(loaded.scene.nodes[inserted.id].parentId).toBe(run.id)
  expect(upgradeFamilies(saved).nodes).toEqual(saved.nodes)
  expect(CabinetModuleNode.safeParse({ width: 4.5 }).success).toBe(false)

  // A file saved after the previous loader hid this subtree retains its
  // records separately, with links back to the original child slots.
  const held = { ...saved.nodes }
  delete held[level.id]
  const ids = Object.keys(held)
  const recovered = normalizeScene(
    {
      ...saved,
      nodes: { [level.id]: { ...saved.nodes[level.id], children: [] } },
      quarantine: {
        nodes: held,
        rootNodeIds: [],
        versions: Object.fromEntries(
          ids.map((id) => [
            id,
            saved.familyVersions[held[id].type] ??
              BASELINE_FAMILY_VERSIONS[held[id].type as keyof typeof BASELINE_FAMILY_VERSIONS],
          ]),
        ),
        links: Object.fromEntries(
          ids.map((id) => {
            const parentId = held[id].parentId
            return [id, { parentId, index: saved.nodes[parentId].children.indexOf(id) }]
          }),
        ),
      },
    },
    { strict: false },
  )
  expect(recovered.report.quarantined).toEqual([])
  expect(recovered.scene.nodes).toEqual(loaded.scene.nodes)
})
