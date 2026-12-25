import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { FAMILY_VERSIONS } from '../ingress/family-versions'
import { nodeRegistry, registerNode } from '../registry/registry'
import {
  type AnyNode,
  type AnyNodeId,
  BaseNode,
  nodeType,
  objectId,
  PROVENANCE_MAX_REFS,
  type Provenance,
} from '../schema'
import useScene from './use-scene'

const node = (id: string, type: string, parentId: string | null, fields = {}) => ({
  object: 'node',
  id,
  type,
  parentId,
  visible: true,
  metadata: {},
  ...fields,
})

const LOUVER: Provenance = {
  refs: [
    { ns: 'al', id: 'roof-native-134755-83', role: 'absorbed' },
    { ns: 'al', id: 'roof-native-135186-86', role: 'absorbed' },
  ],
}
const WALL: Provenance = {
  refs: [{ ns: 'al', id: 'ground-exterior-01' }],
  lineage: { op: 'split', fromIds: ['wall_gone'] },
}
const OVER_CAP: Provenance = {
  refs: Array.from({ length: PROVENANCE_MAX_REFS + 3 }, (_, i) => ({ id: `source-${i}` })),
}

function loadScene() {
  const nodes = {
    level_l: node('level_l', 'level', null, { children: ['wall_a', 'wall_over'], level: 0 }),
    wall_a: node('wall_a', 'wall', 'level_l', {
      children: ['window_a'],
      start: [0, 0],
      end: [4, 0],
      provenance: WALL,
    }),
    window_a: node('window_a', 'window', 'wall_a', {
      wallId: 'wall_a',
      position: [1, 1, 0],
      provenance: LOUVER,
    }),
    wall_over: node('wall_over', 'wall', 'level_l', {
      children: [],
      start: [0, 2],
      end: [4, 2],
      provenance: OVER_CAP,
    }),
  }
  useScene
    .getState()
    .setScene(
      JSON.parse(JSON.stringify(nodes)) as Record<AnyNodeId, AnyNode>,
      ['level_l'] as AnyNodeId[],
      { familyVersions: { ...FAMILY_VERSIONS, wall: 12, window: 4 } },
    )
}

const provenanceOf = (id: string) =>
  (useScene.getState().nodes[id as AnyNodeId] as { provenance?: Provenance }).provenance

describe('provenance through the scene store (D5)', () => {
  let savedRaf: typeof requestAnimationFrame
  let savedCancelRaf: typeof cancelAnimationFrame
  beforeEach(() => {
    savedRaf = globalThis.requestAnimationFrame
    savedCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    useScene.setState({
      nodes: {},
      rootNodeIds: [],
      dirtyNodes: new Set(),
      collections: {},
      materials: {},
      readOnly: false,
    } as never)
    useScene.temporal.getState().clear()
  })
  afterEach(() => {
    globalThis.requestAnimationFrame = savedRaf
    globalThis.cancelAnimationFrame = savedCancelRaf
  })

  test('load keeps every ref, including a node over the cap', () => {
    loadScene()
    expect(provenanceOf('wall_a')).toEqual(WALL)
    expect(provenanceOf('window_a')).toEqual(LOUVER)
    expect(provenanceOf('wall_over')).toEqual(OVER_CAP)
  })

  test('an edit keeps the field through the parsed update', () => {
    loadScene()
    useScene.getState().updateNode('window_a' as AnyNodeId, { width: 1.4 } as Partial<AnyNode>)
    useScene.getState().updateNode('wall_a' as AnyNodeId, { height: 3 } as Partial<AnyNode>)
    expect(provenanceOf('window_a')).toEqual(LOUVER)
    expect(provenanceOf('wall_a')).toEqual(WALL)
  })

  test('undo restores an edited provenance', () => {
    loadScene()
    const next: Provenance = { refs: [{ ns: 'al', id: 'ground-exterior-01', role: 'derived' }] }
    useScene.getState().updateNode('wall_a' as AnyNodeId, { provenance: next } as Partial<AnyNode>)
    expect(provenanceOf('wall_a')).toEqual(next)
    useScene.temporal.getState().undo()
    expect(provenanceOf('wall_a')).toEqual(WALL)
  })

  test('a write of an invalid provenance is refused and changes nothing', () => {
    loadScene()
    const update = () =>
      useScene
        .getState()
        .updateNode('wall_a' as AnyNodeId, { provenance: OVER_CAP } as Partial<AnyNode>)
    expect(update).toThrow('provenance.refs')
    expect(provenanceOf('wall_a')).toEqual(WALL)

    const create = () =>
      useScene.getState().createNode(
        node('wall_new', 'wall', 'level_l', {
          children: [],
          start: [0, 4],
          end: [4, 4],
          provenance: { refs: [{ id: '壁'.repeat(8) }] },
        }) as unknown as AnyNode,
        'level_l' as AnyNodeId,
      )
    expect(create).toThrow('provenance.refs.0.id')
    expect(useScene.getState().nodes['wall_new' as AnyNodeId]).toBeUndefined()
  })

  test('an unrelated edit of a stored over-cap node applies and truncates nothing', () => {
    loadScene()
    useScene.getState().updateNode('wall_over' as AnyNodeId, { height: 3 } as Partial<AnyNode>)
    expect(
      (useScene.getState().nodes['wall_over' as AnyNodeId] as { height?: number }).height,
    ).toBe(3)
    expect(provenanceOf('wall_over')).toEqual(OVER_CAP)
  })
})

describe('provenance refusal on a plain API-v1 plugin kind (D5)', () => {
  let restoreRegistry: () => void
  let savedRaf: typeof requestAnimationFrame
  let savedCancelRaf: typeof cancelAnimationFrame
  const schema = BaseNode.extend({
    id: objectId('widget'),
    type: nodeType('acme:widget'),
    size: z.number().positive().default(1),
  })
  const writers = {
    updateNode: (data: Partial<AnyNode>) =>
      useScene.getState().updateNode('widget_a' as AnyNodeId, data),
    updateNodes: (data: Partial<AnyNode>) =>
      useScene.getState().updateNodes([{ id: 'widget_a' as AnyNodeId, data }]),
    applyNodeChanges: (data: Partial<AnyNode>) =>
      useScene.getState().applyNodeChanges({ update: [{ id: 'widget_a' as AnyNodeId, data }] }),
  }

  beforeEach(() => {
    savedRaf = globalThis.requestAnimationFrame
    savedCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    restoreRegistry = nodeRegistry._snapshot()
    registerNode({
      kind: 'acme:widget',
      schemaVersion: 1,
      schema,
      category: 'furnish',
      defaults: () => ({}),
      capabilities: {},
    })
    const widget = schema.parse({ id: 'widget_a', provenance: WALL })
    useScene.setState({
      nodes: { widget_a: widget },
      rootNodeIds: ['widget_a'],
      dirtyNodes: new Set(),
      readOnly: false,
    } as never)
    useScene.temporal.getState().clear()
  })
  afterEach(() => {
    restoreRegistry()
    globalThis.requestAnimationFrame = savedRaf
    globalThis.cancelAnimationFrame = savedCancelRaf
  })

  test('every writer refuses an over-cap provenance, whatever the kind', () => {
    for (const [name, write] of Object.entries(writers)) {
      expect(() => write({ provenance: OVER_CAP } as Partial<AnyNode>), name).toThrow(
        'provenance.refs',
      )
      expect(provenanceOf('widget_a'), name).toEqual(WALL)
    }
    const create = () =>
      useScene.getState().createNode({
        ...schema.parse({ id: 'widget_b' }),
        provenance: OVER_CAP,
      } as unknown as AnyNode)
    expect(create).toThrow('provenance.refs')
    expect(useScene.getState().nodes['widget_b' as AnyNodeId]).toBeUndefined()
  })

  test('a valid provenance and unrelated edits still apply', () => {
    const next: Provenance = { refs: [{ ns: 'al', id: 'ground-exterior-01', role: 'piece' }] }
    writers.updateNode({ provenance: next } as Partial<AnyNode>)
    expect(provenanceOf('widget_a')).toEqual(next)
    writers.updateNode({ size: 2 } as Partial<AnyNode>)
    expect(provenanceOf('widget_a')).toEqual(next)
  })
})

describe('provenance on a strictMutations plugin kind (D5)', () => {
  let restoreRegistry: () => void
  let savedRaf: typeof requestAnimationFrame
  let savedCancelRaf: typeof cancelAnimationFrame
  // A strict schema that never declared the base field, like a plugin built on an older core.
  const schema = BaseNode.omit({ provenance: true })
    .extend({
      id: objectId('gadget'),
      type: nodeType('acme:gadget'),
      size: z.number().positive().default(1),
    })
    .meta({ strictMutations: true })
  // One that declares it through `BaseNode`: its parse would refuse a stored over-cap value.
  const declaring = BaseNode.extend({
    id: objectId('gizmo'),
    type: nodeType('acme:gizmo'),
    size: z.number().positive().default(1),
  }).meta({ strictMutations: true })

  beforeEach(() => {
    savedRaf = globalThis.requestAnimationFrame
    savedCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    restoreRegistry = nodeRegistry._snapshot()
    registerNode({
      kind: 'acme:gadget',
      schemaVersion: 1,
      schema,
      category: 'furnish',
      defaults: () => ({}),
      capabilities: {},
    })
    registerNode({
      kind: 'acme:gizmo',
      schemaVersion: 1,
      schema: declaring,
      category: 'furnish',
      defaults: () => ({}),
      capabilities: {},
    })
    useScene.setState({
      nodes: {
        gadget_over: { ...schema.parse({ id: 'gadget_over' }), provenance: OVER_CAP },
        gizmo_over: { ...declaring.parse({ id: 'gizmo_over' }), provenance: OVER_CAP },
      },
      rootNodeIds: ['gadget_over', 'gizmo_over'],
      dirtyNodes: new Set(),
      readOnly: false,
    } as never)
    useScene.temporal.getState().clear()
  })
  afterEach(() => {
    restoreRegistry()
    globalThis.requestAnimationFrame = savedRaf
    globalThis.cancelAnimationFrame = savedCancelRaf
  })

  test('a stored over-cap node stays editable and keeps its refs', () => {
    for (const id of ['gadget_over', 'gizmo_over']) {
      useScene.getState().updateNode(id as AnyNodeId, { size: 2 } as Partial<AnyNode>)
      expect((useScene.getState().nodes[id as AnyNodeId] as { size?: number }).size, id).toBe(2)
      expect(provenanceOf(id), id).toEqual(OVER_CAP)
    }
  })

  test('the strict schema cannot drop a valid provenance on create or update', () => {
    useScene
      .getState()
      .createNode({ ...schema.parse({ id: 'gadget_b' }), provenance: WALL } as unknown as AnyNode)
    expect(provenanceOf('gadget_b')).toEqual(WALL)
    useScene.getState().updateNode('gadget_b' as AnyNodeId, { size: 3 } as Partial<AnyNode>)
    expect(provenanceOf('gadget_b')).toEqual(WALL)
    expect(() =>
      useScene
        .getState()
        .updateNode('gadget_b' as AnyNodeId, { provenance: OVER_CAP } as Partial<AnyNode>),
    ).toThrow('provenance.refs')
    expect(provenanceOf('gadget_b')).toEqual(WALL)
  })
})
