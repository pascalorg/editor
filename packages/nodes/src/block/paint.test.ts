import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  BlockNode,
  generateSceneMaterialId,
  SceneMaterial,
  toSceneMaterialRef,
  useScene,
} from '@pascal-app/core'
import { disposeObject3DResources, hideFromScene } from '@pascal-app/viewer'
import { type Mesh, Ray, Vector3 } from 'three'
import { isSlotPaintPreviewActive } from '../shared/slot-paint'
import { buildBlockGeometry } from './geometry'
import { blockPaint } from './paint'

describe('block slot paint', () => {
  let node: BlockNode

  beforeEach(() => {
    node = BlockNode.parse({ name: 'Paint target' })
    useScene.setState({
      nodes: { [node.id]: node },
      materials: {},
      dirtyNodes: new Set(),
      readOnly: false,
    })
    useScene.temporal.getState().clear()
  })

  afterEach(() => {
    useScene.setState({ nodes: {}, materials: {}, dirtyNodes: new Set(), readOnly: false })
    useScene.temporal.getState().clear()
  })

  test("reads a slot's shared finish from the palette it is handed, not the editor's", () => {
    const handed = SceneMaterial.parse({
      id: 'mat_block_handed',
      name: 'Handed',
      material: { properties: { color: '#ff0000' } },
    })
    useScene.setState({
      materials: { [handed.id]: { ...handed, material: { properties: { color: '#0000ff' } } } },
    })
    const painted = { ...node, slots: { body: toSceneMaterialRef(handed.id) } } as BlockNode
    expect(
      blockPaint.getEffectiveMaterial?.({
        node: painted,
        role: 'body',
        nodes: { [painted.id]: painted },
        materials: { [handed.id]: handed },
      })?.material?.properties?.color,
    ).toBe('#ff0000')
  })

  test('paints the Body slot across the untouched mesh', () => {
    blockPaint.commit?.({
      node,
      role: 'body',
      material: undefined,
      materialPreset: 'library:metal-steel',
    })
    let painted = useScene.getState().nodes[node.id]
    expect(painted?.type).toBe('block')
    if (painted?.type !== 'block') return
    expect(painted.topology).toEqual(node.topology)
    expect(painted.topology.faces.every((face) => face.materialSlot === 'body')).toBe(true)
    expect(painted.slots).toEqual({ body: 'library:metal-steel' })
  })

  test('painting a named slot updates every assigned face without changing assignments', () => {
    node = {
      ...node,
      slotNames: { ...node.slotNames, trim: 'Trim' },
      slots: { trim: 'library:wood' },
      topology: {
        ...node.topology,
        faces: node.topology.faces.map((face, index) =>
          index < 2 ? { ...face, materialSlot: 'trim' } : face,
        ),
      },
    }
    useScene.setState({ nodes: { [node.id]: node } })

    blockPaint.commit?.({
      node,
      role: 'trim',
      material: undefined,
      materialPreset: 'library:metal-steel',
    })
    const painted = useScene.getState().nodes[node.id]
    expect(painted?.type).toBe('block')
    if (painted?.type !== 'block') return
    expect(painted.topology).toEqual(node.topology)
    expect(painted.slots).toEqual({ trim: 'library:metal-steel' })
  })

  test('reuses a structurally matching scene material instead of creating one', () => {
    const materialId = generateSceneMaterialId()
    const material = { preset: 'custom' as const, properties: { color: '#c2410c' } }
    useScene.setState({
      materials: {
        [materialId]: { id: materialId, name: 'Shared red', material },
      },
    })

    blockPaint.commit?.({
      node,
      role: 'body',
      material,
      materialPreset: undefined,
    })

    const painted = useScene.getState().nodes[node.id]
    expect(painted?.type).toBe('block')
    if (painted?.type !== 'block') return
    expect(Object.keys(useScene.getState().materials)).toEqual([materialId])
    expect(painted.slots).toEqual({
      body: toSceneMaterialRef(materialId),
    })
  })

  test('commits the slot and a new reusable scene material in one undo step', () => {
    const material = { preset: 'custom' as const, properties: { color: '#c2410c' } }

    blockPaint.commit?.({
      node,
      role: 'body',
      material,
      materialPreset: undefined,
    })

    expect(Object.keys(useScene.getState().materials)).toHaveLength(1)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[node.id]).toEqual(node)
    expect(useScene.getState().materials).toEqual({})
  })

  test('does not mutate a read-only scene or create an orphan material', () => {
    useScene.setState({ readOnly: true })
    useScene.temporal.getState().clear()

    blockPaint.commit?.({
      node,
      role: 'body',
      material: { preset: 'custom', properties: { color: '#c2410c' } },
      materialPreset: undefined,
    })

    expect(useScene.getState().nodes[node.id]).toEqual(node)
    expect(useScene.getState().materials).toEqual({})
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('does not create an orphan material for a semantic no-op', () => {
    blockPaint.commit?.({
      node,
      role: 'body',
      material: undefined,
      materialPreset: undefined,
    })

    expect(useScene.getState().nodes[node.id]).toEqual(node)
    expect(useScene.getState().materials).toEqual({})
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('painting a named slot does not collapse it into Body when materials match', () => {
    const topology = {
      ...node.topology,
      faces: node.topology.faces.map((face) =>
        face.id === 'f-top' ? { ...face, materialSlot: 'accent' } : face,
      ),
    }
    node = { ...node, topology, slots: { body: 'library:metal-steel', accent: 'library:wood' } }
    useScene.setState({ nodes: { [node.id]: node } })
    useScene.temporal.getState().clear()

    blockPaint.commit?.({
      node,
      role: 'accent',
      material: undefined,
      materialPreset: 'library:metal-steel',
    })

    const painted = useScene.getState().nodes[node.id]
    expect(painted?.type).toBe('block')
    if (painted?.type !== 'block') return
    expect(painted.topology.faces.find((face) => face.id === 'f-top')?.materialSlot).toBe('accent')
    expect(painted.slots).toEqual({
      body: 'library:metal-steel',
      accent: 'library:metal-steel',
    })
  })

  test('eraser clears a named slot binding without changing face assignments', () => {
    const topology = {
      ...node.topology,
      faces: node.topology.faces.map((face) =>
        face.id === 'f-top' ? { ...face, materialSlot: 'accent' } : face,
      ),
    }
    node = {
      ...node,
      topology,
      slotNames: { ...node.slotNames, accent: 'Accent' },
      slots: { accent: 'library:metal-steel' },
    }
    useScene.setState({ nodes: { [node.id]: node } })

    blockPaint.commit?.({
      node,
      role: 'accent',
      material: undefined,
      materialPreset: undefined,
    })

    const erased = useScene.getState().nodes[node.id]
    expect(erased?.type).toBe('block')
    if (erased?.type !== 'block') return
    expect(erased.topology.faces.find((face) => face.id === 'f-top')?.materialSlot).toBe('accent')
    expect(erased.slots).toBeUndefined()
  })

  test('resolves role on batched block meshes moved off SCENE_LAYER', () => {
    const group = buildBlockGeometry(node)
    try {
      const mesh = group.children[0] as Mesh
      hideFromScene(mesh, 'batched')
      const ray = new Ray(new Vector3(0, 10, 0), new Vector3(0, -1, 0))
      expect(blockPaint.resolveRole({ node, hitObject: mesh, materialIndex: 0, ray })).toBe('body')
    } finally {
      disposeObject3DResources(group)
    }
  })

  test('body hover preview covers unpainted fallback-slot meshes and activates batch preview release', () => {
    const withUnpaintedAccent: BlockNode = {
      ...node,
      topology: {
        ...node.topology,
        faces: node.topology.faces.map((face) =>
          face.id === 'f-top' ? { ...face, materialSlot: 'accent' } : face,
        ),
      },
    }
    const group = buildBlockGeometry(withUnpaintedAccent)
    try {
      group.traverse((obj) => {
        obj.userData.__fromGeometry = true
      })
      const bodyMesh = group.children.find((c) => c.userData.slotId === 'body') as Mesh
      const accentMesh = group.children.find((c) => c.userData.slotId === 'accent') as Mesh
      const prevBody = bodyMesh.material
      const prevAccent = accentMesh.material

      expect(isSlotPaintPreviewActive(withUnpaintedAccent.id)).toBe(false)
      const restore = blockPaint.applyPreview({
        node: withUnpaintedAccent,
        role: 'body',
        material: { preset: 'custom', properties: { color: '#c2410c' } },
        materialPreset: undefined,
        root: group,
      })
      expect(restore).toBeFunction()
      expect(isSlotPaintPreviewActive(withUnpaintedAccent.id)).toBe(true)
      expect(bodyMesh.material).not.toBe(prevBody)
      expect(accentMesh.material).not.toBe(prevAccent)

      restore?.()
      expect(isSlotPaintPreviewActive(withUnpaintedAccent.id)).toBe(false)
      expect(bodyMesh.material).toBe(prevBody)
      expect(accentMesh.material).toBe(prevAccent)
    } finally {
      disposeObject3DResources(group)
    }
  })
})
