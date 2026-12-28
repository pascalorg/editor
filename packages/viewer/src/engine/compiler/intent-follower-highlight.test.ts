import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ColumnNode,
  ElementNode,
  isGeneralElement,
  LevelNode,
  StructuralGridNode,
} from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, type Object3D } from 'three'
import { isHighlight } from '../../lib/editor-highlight'
import { attachLegacyIntentFollowerPreview } from '../../lib/intent-follower-preview'
import { DocumentCompiler } from './document-compiler'
import { RenderCompiler } from './render-compiler'
import { CompilerStandIn } from './stand-in'

const box = new BoxGeometry(1, 1, 1)
const baseMaterial = new MeshStandardMaterial({ color: 0xcccccc })
const meta = { origin: 'local', history: 'record' } as const

function setupAxisDragScene() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({ id: 'building_hl', children: [] })
  const level = LevelNode.parse({
    id: 'level_hl',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const axisA = StructuralGridNode.parse({
    id: 'structural-grid_a',
    parentId: building.id,
    label: 'A',
    start: [2, 0],
    end: [2, 10],
  })
  const axis1 = StructuralGridNode.parse({
    id: 'structural-grid_1',
    parentId: building.id,
    label: '1',
    start: [0, 4],
    end: [10, 4],
  })
  const compiledFollower = ElementNode.parse({
    id: 'element_axis_follower',
    parentId: level.id,
    containedIn: level.id,
    bimClass: 'building-element-proxy',
    position: [2, 0, 4],
    planBinding: {
      primary: { target: axisA.id, feature: 'axis', offset: 0 },
      secondary: { target: axis1.id, feature: 'axis', offset: 0 },
    },
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 0.4, depth: 0.4, height: 2.5 },
  })
  const compiledTopFollower = ElementNode.parse({
    id: 'element_top_follower',
    parentId: level.id,
    containedIn: level.id,
    bimClass: 'building-element-proxy',
    position: [8, 0, 8],
    top: { target: level.id, feature: 'top', offset: 0 },
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 0.5, depth: 0.5, height: 3 },
  })
  const legacyColumn = ColumnNode.parse({
    id: 'column_axis_follower',
    parentId: level.id,
    position: [2, 0, 4],
    planBinding: {
      primary: { target: axisA.id, feature: 'axis', offset: 0 },
      secondary: { target: axis1.id, feature: 'axis', offset: 0 },
    },
  })

  doc.transact(meta, (tx) => {
    tx.createNodes([
      { node: building },
      { node: level, parentId: building.id },
      { node: axisA, parentId: building.id },
      { node: axis1, parentId: building.id },
      { node: compiledFollower, parentId: level.id },
      { node: compiledTopFollower, parentId: level.id },
      { node: legacyColumn, parentId: level.id },
    ])
  })

  const compiler = new RenderCompiler(new Group())
  const registryNodes = new Map<string, Object3D>()
  const registryByType: Record<string, Set<string>> = {
    element: new Set(),
    column: new Set([legacyColumn.id]),
  }
  const legacyGroup = new Group()
  legacyGroup.position.set(2, 0, 4)
  const legacyMesh = new Mesh(box, baseMaterial.clone())
  legacyGroup.add(legacyMesh)
  registryNodes.set(legacyColumn.id, legacyGroup)

  const disconnectRegistry = compiler.connectRegistry({
    nodes: registryNodes,
    byType: registryByType,
  })

  let builds = 0
  const documentCompiler = new DocumentCompiler(compiler, doc, {
    owns: (node) => isGeneralElement(node) && !compiler.islandNodes.has(node.id),
    preview: () => null,
    changed: () => {},
    build: (node) => {
      builds++
      if (!isGeneralElement(node)) throw new Error('expected element')
      return {
        dependencies: [],
        primitives: [
          {
            key: `${node.id}#body`,
            address: node.id,
            nodeId: node.id,
            nodeType: 'element',
            storeyId: level.id,
            geometryHash: 'box',
            material: baseMaterial,
            matrix: new Matrix4().makeTranslation(
              node.position[0],
              node.position[1],
              node.position[2],
            ),
            part: {
              partId: 'body',
              materialSlot: 'body',
              positions: box.attributes.position!.array as Float32Array,
              normals: box.attributes.normal!.array as Float32Array,
              indices: box.index!.array as Uint16Array,
              bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as [
                number,
                number,
                number,
                number,
                number,
                number,
              ],
            },
          },
        ],
      }
    },
  })
  documentCompiler.flush(Number.POSITIVE_INFINITY)

  const stopLegacy = attachLegacyIntentFollowerPreview(doc, { nodes: registryNodes }, compiler)

  return {
    doc,
    level,
    axisA,
    axis1,
    compiledFollower,
    compiledTopFollower,
    legacyColumn,
    legacyGroup,
    legacyMesh,
    compiler,
    documentCompiler,
    builds: () => builds,
    dispose: () => {
      stopLegacy()
      documentCompiler.dispose()
      disconnectRegistry()
      doc.dispose()
    },
  }
}

test('transient axis drag highlights followers, moves rigid followers without rebuilding, and causes zero stand-in materialisations', () => {
  const f = setupAxisDragScene()
  const materializeSpy = spyOn(CompilerStandIn.prototype, 'materialize')
  try {
    const followerStandIn = f.compiler.standIns.get(f.compiledFollower.id)!
    const otherStandIn = f.compiler.standIns.get(f.compiledTopFollower.id)!
    expect(followerStandIn).toBeDefined()
    expect(followerStandIn.children.length).toBe(0)
    expect(otherStandIn.children.length).toBe(0)

    const buildsBefore = f.builds()
    const writesBefore = f.doc.diagnostics.nodeWrites
    const rebuiltPagesBefore = f.compiler.stats.rebuiltPages
    const matrixWritesBefore = f.compiler.stats.matrixWrites

    // Transient axis drag (+1.25 m along X) — no document write yet.
    f.doc.transient.publish('axis-drag', {
      overrides: {
        [f.axisA.id]: { start: [3.25, 0], end: [3.25, 10] },
      },
    })

    // Zero document writes, zero geometry rebuilds, zero page rebuilds, ZERO stand-in materialisations!
    expect(f.doc.diagnostics.nodeWrites).toBe(writesBefore)
    expect(f.builds()).toBe(buildsBefore)
    expect(f.compiler.stats.rebuiltPages).toBe(rebuiltPagesBefore)
    expect(materializeSpy).toHaveBeenCalledTimes(0)
    expect(followerStandIn.children.length).toBe(0)
    expect(otherStandIn.children.length).toBe(0)

    // Compiled rigid follower is tinted by address AND translated by instance matrix.
    expect(f.compiler.hasTint(f.compiledFollower.id)).toBe(true)
    expect(f.compiler.hasTint(f.compiledTopFollower.id)).toBe(false)
    expect(f.compiler.stats.matrixWrites).toBeGreaterThan(matrixWritesBefore)

    // Legacy rigid column follower is tinted AND translated via legacy Object3D transform.
    expect(isHighlight(f.legacyMesh.material as MeshStandardMaterial)).toBe(true)
    expect(f.legacyGroup.position.x).toBeCloseTo(3.25, 5)
    expect(f.legacyGroup.position.z).toBeCloseTo(4, 5)

    // Transient level drag highlights deformable top-bound follower without rebuilding or materialising.
    f.doc.transient.publish('axis-drag', {
      overrides: {
        [f.level.id]: { height: 3.8 },
      },
    })
    expect(f.doc.diagnostics.nodeWrites).toBe(writesBefore)
    expect(f.builds()).toBe(buildsBefore)
    expect(materializeSpy).toHaveBeenCalledTimes(0)
    expect(f.compiler.hasTint(f.compiledTopFollower.id)).toBe(true)
    expect(f.compiler.hasTint(f.compiledFollower.id)).toBe(false)

    // Commit axis drag and end transient preview -> tints clear and geometry settles cleanly.
    f.doc.transient.clear('axis-drag')
    expect(f.compiler.hasTint(f.compiledFollower.id)).toBe(false)
    expect(f.compiler.hasTint(f.compiledTopFollower.id)).toBe(false)
    expect(isHighlight(f.legacyMesh.material as MeshStandardMaterial)).toBe(false)
    expect(f.legacyGroup.position.x).toBeCloseTo(2, 5)

    f.doc.transact(meta, (tx) => {
      tx.updateNode(f.axisA.id, { start: [3.25, 0], end: [3.25, 10] })
    })
    f.documentCompiler.flush()
    expect(f.builds()).toBeGreaterThan(buildsBefore)
    expect((f.doc.get(f.compiledFollower.id) as { position: number[] }).position[0]).toBeCloseTo(
      3.25,
      5,
    )
    expect((f.doc.get(f.legacyColumn.id) as { position: number[] }).position[0]).toBeCloseTo(
      3.25,
      5,
    )
    expect(materializeSpy).toHaveBeenCalledTimes(0)
  } finally {
    materializeSpy.mockRestore()
    f.dispose()
  }
})
