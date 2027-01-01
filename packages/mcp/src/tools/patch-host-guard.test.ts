import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import type { AgentToolContract, DesignBrief } from '@pascal-app/core/agent-tools'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  WallNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { SceneBridge } from '../bridge/scene-bridge'
import { registerAddColumn } from './add-column'
import { ADDITIVE_TOOL_ANNOTATIONS } from './annotations'
import { registerApplyPatch } from './apply-patch'
import { registerConstructionTools } from './construction-tools'
import { registerRoomTools } from './room-tools'
import { registerSetZone } from './set-zone'
import { registerOperationTool, registerSharedTools } from './shared-tools'

// What a client may put on a linked level, a building or a site, whichever tool it writes with.

const study = [
  [0, 0],
  [6, 0],
  [6, 4],
  [0, 4],
]
const beside = study.map(([x, z]) => [x! + 6, z!])

/** An object built from a script, as add_object stores it. */
const scripted = (id: string, name: string, category: string, height: number) =>
  ItemNode.parse({
    id,
    name,
    asset: {
      id: `script_${id}`,
      name,
      category,
      thumbnail: '',
      src: `asset://${id}.glb`,
      dimensions: [1, height, 1],
    },
    source: {
      kind: 'script',
      language: 'three',
      script: 'b'.repeat(64),
      artifact: 'a'.repeat(64),
      params: {},
      manifest: {
        bounds: { min: [-0.5, 0, -0.5], max: [0.5, height, 0.5] },
        params: [],
        parts: [],
        surfaces: [],
        slots: [],
        anchors: [],
        lights: [],
        animations: [],
        cutout: false,
        triangles: 12,
      },
    },
  })

type Placed = { node: AnyNode; parentId: string }

const screen = (id: string, parentId: string): Placed => ({
  node: WallNode.parse({ id, start: [8, 0], end: [8, 4] }),
  parentId,
})

describe('hosts of written nodes', () => {
  let client: Client
  let bridge: SceneBridge & { allowedTransversals?: () => object }
  let levelId: string
  let buildingId: string

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    return {
      isError: Boolean(result.isError),
      body: JSON.parse((result.content as { text: string }[])[0]!.text),
    }
  }
  const onLevel = (type: AnyNode['type'], id: string) =>
    Object.values(bridge.getNodes()).filter((node) => node.type === type && node.parentId === id)
  const reload = () => {
    const saved = bridge.exportJSON()
    bridge.setScene({}, [])
    bridge.loadJSON(saved)
    bridge.clearHistory()
  }

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const level = bridge.findNodes({ type: 'level' })[0]!
    levelId = level.id
    buildingId = level.parentId!
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerSharedTools(server, bridge)
    registerApplyPatch(server, bridge)
    registerConstructionTools(server, bridge)
    registerRoomTools(server, bridge)
    registerSetZone(server, bridge)
    registerAddColumn(server, bridge)
    // A plugin's tool that knows none of the rules: it places what it is given where it is told,
    // at once and, for `late`, after the host has reconciled.
    registerOperationTool(server, bridge, {
      contract: {
        name: 'plugin_place',
        title: 'Place',
        description: 'Places nodes.',
        input: { now: z.array(z.any()), late: z.array(z.any()).optional() },
        runsIn: 'operation',
      } as unknown as AgentToolContract,
      operation: (_nodes, { now, late }: { now: Placed[]; late?: Placed[] }) => ({
        result: { ok: true },
        ...(now.length && { changes: { create: now } }),
        ...(late && {
          afterReconcile: () => ({ result: { ok: true }, changes: { create: late } }),
        }),
      }),
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    })
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  })

  describe('a building or a site', () => {
    const chair = scripted('item_chair', 'Bergère', 'chair', 0.9)
    const toBuilding = () => ({ parentId: buildingId, transversal: 'envelope' })
    const declare = () =>
      bridge.agentSession.keep({
        designBrief: {
          axes: {},
          transversals: [
            { name: 'Shell', kind: 'envelope', host: 'building', spans: 'all', why: 'One shell.' },
          ],
        } as unknown as DesignBrief,
      })

    test('no tool moves a scripted chair onto the building where none is allowed', async () => {
      declare()
      bridge.allowedTransversals = () => ({})
      bridge.createNode(chair, levelId as never)
      const update = { id: chair.id, data: toBuilding() }
      const refused = { code: 'transversal_not_allowed_for_trade' }
      expect((await call('update_node', update)).body).toMatchObject(refused)
      const patches = [
        { op: 'update', id: chair.id, data: { name: 'Fauteuil' } },
        { op: 'update', ...update },
      ]
      expect((await call('apply_patch', { patches })).body).toMatchObject({
        ...refused,
        patchIndex: 1,
        id: chair.id,
      })
      reload()
      expect(bridge.getNode(chair.id)).toMatchObject({ parentId: levelId, name: 'Bergère' })
    })

    test('a patch creates there only what add_object would', async () => {
      declare()
      const create = (node: ItemNode, parentId = buildingId) => ({
        patches: [{ op: 'create', node, parentId }],
      })
      const kind = { transversal: 'envelope' as const }
      const refusals = [
        [chair, 'transversal_required'],
        [{ ...chair, ...kind }, 'transversal_invalid_category'],
        [{ ...chair, transversal: 'shaft' as const }, 'transversal_not_in_brief'],
      ] as const
      for (const [node, code] of refusals)
        expect((await call('apply_patch', create(node))).body.code).toBe(code)
      const shell = { ...scripted('item_shell', 'Folded shell', 'roof-shell', 9), ...kind }
      expect((await call('apply_patch', create(shell, levelId))).body.code).toBe(
        'transversal_wrong_host',
      )
      expect((await call('apply_patch', create(shell))).isError).toBe(false)
      expect(bridge.getNode(shell.id)?.parentId).toBe(buildingId as never)
      const down = (data: object) =>
        call('apply_patch', { patches: [{ op: 'update', id: shell.id, data }] })
      expect((await down({ parentId: levelId })).body.code).toBe('transversal_wrong_host')
      expect((await down({ parentId: levelId, transversal: null })).isError).toBe(false)
      const stood = bridge.getNode(shell.id) as ItemNode
      expect([stood.parentId, stood.transversal]).toEqual([levelId, undefined])
    })
  })

  describe('an object standing on a building or a site', () => {
    const kind = { transversal: 'envelope' as const }
    const shell = { ...scripted('item_shell', 'Folded shell', 'roof-shell', 9), ...kind }
    const chair = { ...scripted('item_shell', 'Bergère', 'chair', 0.9), ...kind }

    test('is not deleted and made again as something else', async () => {
      const siteId = bridge.getNode(buildingId as never)!.parentId!
      for (const host of [buildingId, siteId]) {
        bridge.createNode(shell, host as never)
        bridge.allowedTransversals = () => ({})
        const before = bridge.exportJSON()
        const patches = [
          { op: 'delete', id: shell.id },
          { op: 'create', node: chair, parentId: host },
        ]
        const swapped = await call('apply_patch', { patches })
        expect(swapped.body).toMatchObject({
          code: 'transversal_not_allowed_for_trade',
          patchIndex: 1,
          id: shell.id,
        })
        bridge.allowedTransversals = () => ({ building: ['envelope'], site: ['envelope'] })
        expect((await call('apply_patch', { patches })).body.code).toMatch(/^transversal|^design/)
        expect(bridge.exportJSON()).toEqual(before)
        bridge.deleteNode(shell.id)
      }
    })

    test('is not placed there by a plugin where none is allowed', async () => {
      bridge.allowedTransversals = () => ({})
      bridge.agentSession.keep({ designBrief: { axes: {} } as unknown as DesignBrief })
      bridge.clearHistory()
      const before = bridge.exportJSON()
      const placed = [{ node: shell as AnyNode, parentId: buildingId }]
      for (const args of [
        { now: placed },
        { now: [], late: placed },
        { now: [screen('wall_seen', levelId)], late: placed },
      ]) {
        expect((await call('plugin_place', args)).body).toMatchObject({
          code: 'transversal_not_allowed_for_trade',
          id: shell.id,
        })
        expect(bridge.exportJSON()).toEqual(before)
      }
      expect(bridge.undo(1)).toBe(0)
    })
  })

  describe('a linked level', () => {
    let linkedId: string

    beforeEach(async () => {
      await call('create_room', { levelId, name: 'Study', polygon: study })
      const linked = await call('duplicate_level', { levelId, count: 1, mode: 'linked' })
      linkedId = linked.body.createdLevelIds[0]
    })

    test('takes no room until it is detached, and then holds each room once', async () => {
      const annex = { levelId: linkedId, name: 'Annex', polygon: beside }
      const refused = await call('create_room', annex)
      expect(refused).toMatchObject({
        isError: true,
        body: { code: 'level_is_linked', levelId: linkedId, prototypeLevelId: levelId },
      })
      expect((await call('create_rooms', { levelId: linkedId, rooms: [annex] })).body.code).toBe(
        'level_is_linked',
      )
      reload()
      expect((await call('detach_level_instance', { levelId: linkedId })).isError).toBe(false)
      expect(onLevel('zone', linkedId).map((zone) => zone.name)).toEqual(['Study'])
      expect(onLevel('wall', linkedId)).toHaveLength(4)
      expect((await call('create_room', annex)).isError).toBe(false)
      expect(onLevel('zone', linkedId)).toHaveLength(2)
      expect((await call('verify_scene', {})).body.valid).toBe(true)
    })

    test('takes nothing from the tools that write on their own', async () => {
      const before = bridge.exportJSON()
      const hidden = [
        ['create_story_shell', { levelId: linkedId, footprint: beside }],
        ['set_zone', { levelId: linkedId, polygon: beside, label: 'Annex' }],
        ['add_column', { level: linkedId, x: 2, z: 2 }],
      ] as const
      for (const [name, args] of hidden)
        expect((await call(name, args)).body, name).toMatchObject({ code: 'level_is_linked' })
      expect(bridge.exportJSON()).toEqual(before)
    })

    test('takes nothing from a plugin’s operation either, at once or after the reconcile', async () => {
      const hidden = [screen('wall_hidden', linkedId)]
      const calls = [
        { now: hidden },
        { now: [], late: hidden },
        { now: [screen('wall_seen', levelId)], late: hidden },
      ]
      bridge.clearHistory()
      const before = bridge.exportJSON()
      for (const args of calls) {
        expect(await call('plugin_place', args)).toMatchObject({
          isError: true,
          body: { code: 'level_is_linked', levelId: linkedId },
        })
        expect(bridge.exportJSON()).toEqual(before)
      }
      // Nothing to undo either: the first stage went with the second.
      expect(bridge.undo(1)).toBe(0)
      const late = [screen('wall_late', levelId)]
      expect((await call('plugin_place', { now: [], late })).isError).toBe(false)
      expect(onLevel('wall', levelId).map((wall) => wall.id)).toContain('wall_late')
    })

    test('no tool mends a link whose level another follows and has filled meanwhile', async () => {
      const link = (prototypeLevelId: string) => ({
        instanceOf: { prototypeLevelId, rotationDeg: 0, mirrorAxis: 'none' },
      })
      const more = await call('duplicate_level', { levelId, count: 1, mode: 'linked' })
      const upperId = more.body.createdLevelIds[0]
      bridge.updateNode(linkedId as never, link('level_gone') as never)
      bridge.updateNode(upperId as never, link(linkedId) as never)
      const annex = { levelId: upperId, name: 'Annex', polygon: beside }
      expect((await call('create_room', annex)).isError).toBe(false)
      const before = bridge.exportJSON()
      const mend = { id: linkedId, data: link(levelId) }
      const patch = (patches: object[]) => call('apply_patch', { patches })
      const gone = LevelNode.parse({ id: 'level_gone', level: 7 })
      const mended = [
        await call('update_node', mend),
        await patch([{ op: 'update', ...mend }]),
        await patch([{ op: 'update', id: linkedId, data: { instanceOf: null } }]),
        await patch([{ op: 'create', node: gone, parentId: buildingId }]),
      ]
      for (const { body } of mended)
        expect(body).toMatchObject({ code: 'linked_level_own_content', id: upperId })
      expect(bridge.exportJSON()).toEqual(before)
    })

    describe('a level C that follows a broken link and holds a wall of its own', () => {
      const link = (prototypeLevelId: string) => ({
        instanceOf: { prototypeLevelId, rotationDeg: 0, mirrorAxis: 'none' },
      })
      let cId: string
      const patch = (patches: object[]) => call('apply_patch', { patches })
      const mendB = () => ({ op: 'update', id: linkedId, data: link(levelId) })
      const bringBack = () => ({
        op: 'create',
        node: LevelNode.parse({ id: 'level_gone', level: 7 }),
        parentId: buildingId,
      })
      /** C deleted with what stands on it, and made again holding `children`. */
      const remake = (children?: string[], prototypeLevelId = linkedId) => {
        const { children: _held, ...level } = bridge.getNode(cId as never) as LevelNode
        const node = { ...level, ...link(prototypeLevelId), ...(children && { children }) }
        return [
          { op: 'delete', id: cId, cascade: true },
          { op: 'create', node, parentId: buildingId },
        ]
      }
      const rename = () => ({
        op: 'update',
        id: onLevel('wall', levelId)[0]!.id,
        data: { name: 'Party wall' },
      })

      beforeEach(async () => {
        const more = await call('duplicate_level', { levelId, count: 1, mode: 'linked' })
        cId = more.body.createdLevelIds[0]
        bridge.updateNode(linkedId as never, link('level_gone') as never)
        bridge.updateNode(cId as never, link(linkedId) as never)
        bridge.createNode(screen('wall_own', cId).node, cId as never)
      })

      const hides: [string, () => object[], number][] = [
        ['C is made again, then B mended', () => [...remake(['wall_own']), mendB()], 2],
        ['B is mended, then C made again', () => [mendB(), ...remake(['wall_own'])], 2],
        ['C is made again, linked to A', () => remake(['wall_own'], levelId), 1],
        ['C is made again, and what B follows', () => [...remake(['wall_own']), bringBack()], 2],
        [
          'C is made again on a wall of A',
          () => [...remake([onLevel('wall', levelId)[0]!.id]), mendB()],
          2,
        ],
        ['another node is renamed, then B mended', () => [rename(), mendB()], 1],
        ['B is mended, then another node renamed', () => [mendB(), rename()], 0],
        [
          'B is mended, then C renamed',
          () => [mendB(), { op: 'update', id: cId, data: { name: 'Attic' } }],
          0,
        ],
        ['another node is renamed, then what B follows made', () => [rename(), bringBack()], 1],
      ]
      for (const [name, patches, patchIndex] of hides)
        test(`${name}: refused at op ${patchIndex}`, async () => {
          const before = bridge.exportJSON()
          expect((await patch(patches())).body).toMatchObject({
            code: 'linked_level_own_content',
            patchIndex,
            id: cId,
          })
          expect(bridge.exportJSON()).toEqual(before)
          reload()
          expect(onLevel('wall', cId).map((wall) => wall.id)).toEqual(['wall_own'])
        })

      test('made again with nothing on it, C lets B be mended', async () => {
        for (const children of [[], undefined]) {
          const before = bridge.exportJSON()
          expect((await patch([...remake(children), mendB()])).isError).toBe(false)
          reload()
          expect(onLevel('wall', cId)).toEqual([])
          expect((await call('verify_scene', {})).body.valid).toBe(true)
          bridge.setScene({}, [])
          bridge.loadJSON(before)
        }
      })
    })

    test('a roof the server would seat on it is refused on the op that made the roof', async () => {
      const link = { instanceOf: { prototypeLevelId: 'level_empty', rotationDeg: 0 } }
      const empty = LevelNode.parse({ id: 'level_empty', level: 5 })
      bridge.createNode(empty, buildingId as never)
      bridge.updateNode(linkedId as never, link as never)
      const roof = RoofNode.parse({ position: [3, 0, 2], support: { kind: 'walls' } })
      const segment = RoofSegmentNode.parse({ width: 6, depth: 4 })
      const patches = [
        { op: 'update', id: onLevel('wall', levelId)[0]!.id, data: { name: 'Party wall' } },
        { op: 'create', node: roof, parentId: levelId },
        { op: 'create', node: segment, parentId: roof.id },
      ]
      expect((await call('apply_patch', { patches })).body).toMatchObject({
        code: 'level_is_linked',
        patchIndex: 1,
        id: roof.id,
      })
    })

    test('a patch creates nothing on it and moves nothing to it, unless it detaches it', async () => {
      const wall = WallNode.parse({ id: 'wall_new', start: [8, 0], end: [8, 4] })
      const create = { op: 'create', node: wall, parentId: linkedId }
      const move = {
        op: 'update',
        id: onLevel('wall', levelId)[0]!.id,
        data: { parentId: linkedId },
      }
      for (const patch of [create, move])
        expect((await call('apply_patch', { patches: [patch] })).body).toMatchObject({
          code: 'level_is_linked',
          patchIndex: 0,
        })
      expect(onLevel('wall', linkedId)).toEqual([])
      const height = { op: 'update', id: linkedId, data: { height: 3 } }
      expect((await call('apply_patch', { patches: [height] })).isError).toBe(false)
      const free = { op: 'update', id: linkedId, data: { instanceOf: null } }
      expect((await call('apply_patch', { patches: [create, free] })).isError).toBe(false)
      expect(onLevel('wall', linkedId)).toHaveLength(1)
    })

    test('verify_scene flags what it already hides', async () => {
      bridge.createNode(
        WallNode.parse({ id: 'wall_hidden', start: [8, 0], end: [8, 4] }),
        linkedId as never,
      )
      const { body } = await call('verify_scene', {})
      expect(body.valid).toBe(false)
      expect(JSON.stringify(body)).toContain('linked_level_own_content')
      expect(JSON.stringify(body)).toContain('wall_hidden')
    })
  })
})
