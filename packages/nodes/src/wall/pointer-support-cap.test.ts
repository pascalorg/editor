import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  getWallBaseElevationForNodes,
  ItemNode,
  nodeRegistry,
  registerNode,
  type SlabNode,
  sceneRegistry,
  spatialGridManager,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { hideFromScene, showInScene, useViewer } from '@pascal-app/viewer'
import {
  BoxGeometry,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Ray,
  Vector3,
} from 'three'
import { z } from 'zod'
import { resolvePointerSupportSurface } from '../../../editor/src/components/tools/shared/pointer-support-cap'
import useInteractionScope from '../../../editor/src/store/use-interaction-scope'
import { drawWall } from '../__tests__/draw-wall'

const LEVEL_ID = 'level_test' as AnyNodeId
const WALL_ID = 'wall_test' as AnyNodeId
const PLATFORM_ID = 'plugin-platform_test' as AnyNodeId
const PLATFORM_KIND = 'plugin-platform'

afterEach(() => useInteractionScope.getState().end())

describe('resolvePointerSupportSurface node tops', () => {
  beforeAll(() => {
    if (nodeRegistry.has(PLATFORM_KIND)) return
    registerNode({
      kind: PLATFORM_KIND,
      schemaVersion: 1,
      schema: z.object({}),
      category: 'structure',
      defaults: () => ({}),
      capabilities: { surfaces: { top: { height: 2 } } },
    } as unknown as AnyNodeDefinition)
  })

  beforeEach(() => {
    spatialGridManager.clear()
    sceneRegistry.clear()
    useInteractionScope.getState().end()
    useViewer.setState({
      selection: {
        buildingId: null,
        levelId: LEVEL_ID,
        zoneId: null,
        selectedIds: [],
      },
    } as never)
    useScene.setState({
      nodes: {
        [LEVEL_ID]: {
          id: LEVEL_ID,
          type: 'level',
          object: 'node',
          parentId: null,
          visible: true,
          metadata: {},
          children: [WALL_ID],
          level: 0,
        } as AnyNode,
        [WALL_ID]: WallNode.parse({
          id: WALL_ID,
          type: 'wall',
          object: 'node',
          parentId: LEVEL_ID,
          visible: true,
          metadata: {},
          children: [],
          assemblyLayers: [],
          start: [-1, 0],
          end: [1, 0],
          frontSide: 'unknown',
          backSide: 'unknown',
        }),
      },
    })
  })

  afterEach(() => {
    sceneRegistry.clear()
  })

  const addPluginPlatform = (z = 0, size: [number, number, number] = [4, 2, 4]) => {
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [PLATFORM_ID]: {
          id: PLATFORM_ID,
          type: PLATFORM_KIND,
          object: 'node',
          parentId: LEVEL_ID,
          visible: true,
          metadata: {},
        } as unknown as AnyNode,
      },
    }))
    const platformMesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
    platformMesh.position.set(0, 1, z)
    platformMesh.updateMatrixWorld(true)
    sceneRegistry.nodes.set(PLATFORM_ID, platformMesh)
    sceneRegistry.byType[PLATFORM_KIND]!.add(PLATFORM_ID)
  }

  test('keeps an off-center orthographic ray on the cursor line', () => {
    const camera = new OrthographicCamera(-20, 20, 20, -20, -1000, 1000)
    camera.position.set(10, 10, 10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)

    const direction = camera.getWorldDirection(new Vector3())
    const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion)
    const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
    const rayOrigin = camera.position.clone().addScaledVector(right, 3).addScaledVector(up, 2)
    const groundDistance = -rayOrigin.y / direction.y
    const worldHit = rayOrigin.clone().addScaledVector(direction, groundDistance)
    const topDistance = (2 - rayOrigin.y) / direction.y
    const expectedTop = rayOrigin.clone().addScaledVector(direction, topDistance)

    addPluginPlatform(expectedTop.z, [0.5, 2, 0.5])
    const platformMesh = sceneRegistry.nodes.get(PLATFORM_ID)!
    platformMesh.position.set(expectedTop.x, 1, expectedTop.z)
    platformMesh.updateMatrixWorld(true)

    const support = resolvePointerSupportSurface(
      camera,
      worldHit.toArray() as [number, number, number],
      {
        includeNodeTopSurfaces: true,
      },
    )

    expect(support?.sourceNodeId).toBe(PLATFORM_ID)
    expect(support?.worldPoint?.[0]).toBeCloseTo(expectedTop.x)
    expect(support?.worldPoint?.[1]).toBeCloseTo(expectedTop.y)
    expect(support?.worldPoint?.[2]).toBeCloseTo(expectedTop.z)
  })

  test('discovers a plugin-declared top surface without a kind-name list', () => {
    addPluginPlatform()

    const camera = new PerspectiveCamera()
    camera.position.set(0, 5, 0)
    camera.updateMatrixWorld(true)

    const support = resolvePointerSupportSurface(camera, [0, 0, 0], {
      includeNodeTopSurfaces: true,
    })

    expect(support?.sourceNodeId).toBe(PLATFORM_ID)
    expect(support?.elevation).toBeCloseTo(2)
    expect(support?.worldPoint).toEqual([0, 2, 0])
  })

  test('XR floor drawing uses the controller ray even when the camera sees a raised surface', () => {
    addPluginPlatform(2, [4, 2, 2])
    const camera = new PerspectiveCamera()
    camera.position.set(0, 5, 5)
    camera.updateMatrixWorld(true)
    const controllerRay = new Ray(new Vector3(0, 1.5, 0), new Vector3(0, -1, 0))
    const desktop = resolvePointerSupportSurface(camera, [0, 0, 0], {
      includeNodeTopSurfaces: true,
    })
    expect(desktop?.sourceNodeId).toBe(PLATFORM_ID)
    const xr = resolvePointerSupportSurface(camera, [0, 0, 0], {
      includeNodeTopSurfaces: true,
      pointerRay: controllerRay,
    })
    expect(xr?.sourceNodeId).toBeNull()
    expect(xr?.worldPoint).toEqual([0, 0, 0])
    camera.position.set(12, 8, -10)
    camera.updateMatrixWorld(true)
    expect(
      resolvePointerSupportSurface(camera, [0, 0, 0], {
        includeNodeTopSurfaces: true,
        pointerRay: controllerRay,
      })?.worldPoint,
    ).toEqual([0, 0, 0])
  })

  test('keeps an unhovered item top above a batched slab across batch transitions', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const item = ItemNode.parse({
      id: 'item_support_batch',
      parentId: LEVEL_ID,
      asset: {
        id: 'table',
        name: 'Table',
        src: '/table.glb',
        category: 'furniture',
        thumbnail: '/table.png',
        dimensions: [4, 2, 4],
      },
    })
    const slab = {
      id: 'slab_support_batch',
      type: 'slab',
      shapeSource: { kind: 'native', recipeId: 'slab' },
      containedIn: LEVEL_ID,
      params: {},
      parentId: LEVEL_ID,
      polygon: [
        [-3, -3],
        [3, -3],
        [3, 3],
        [-3, 3],
      ],
      elevation: 0.25,
      thickness: 0.25,
      holes: [],
      visible: true,
    } as unknown as SlabNode
    const itemMesh = new Mesh(new BoxGeometry(4, 2, 4), new MeshBasicMaterial())
    itemMesh.position.y = 1.25
    itemMesh.updateMatrixWorld(true)
    const slabMesh = new Mesh(new BoxGeometry(6, 0.25, 6), new MeshBasicMaterial())
    slabMesh.position.y = 0.125
    slabMesh.updateMatrixWorld(true)
    try {
      registerNode({
        kind: 'item',
        schema: ItemNode,
        schemaVersion: 1,
        category: 'furnish',
        defaults: () => ({}),
        capabilities: { surfaces: { top: { height: 2 } } },
      } as unknown as AnyNodeDefinition)
      useScene.setState((state) => ({
        nodes: { ...state.nodes, [item.id]: item, [slab.id]: slab },
      }))
      sceneRegistry.nodes.set(item.id, itemMesh)
      sceneRegistry.byType.item!.add(item.id)
      sceneRegistry.nodes.set(slab.id, slabMesh)
      sceneRegistry.byType.slab!.add(slab.id)
      spatialGridManager.handleNodeCreated(slab as AnyNode, LEVEL_ID)
      useViewer.setState({ hoveredId: null })
      const camera = new PerspectiveCamera()
      camera.position.set(0, 5, 0)
      camera.updateMatrixWorld(true)
      for (const batched of [false, true, false]) {
        for (const mesh of [itemMesh, slabMesh]) {
          if (batched) hideFromScene(mesh, 'batched')
          else showInScene(mesh, 'batched')
        }
        const top = resolvePointerSupportSurface(camera, [0, 0, 0], {
          includeNodeTopSurfaces: true,
        })
        expect(top?.sourceNodeId).toBe(item.id)
        expect(top?.worldPoint).toEqual([0, 2.25, 0])
        const floor = resolvePointerSupportSurface(camera, [0, 0, 0])
        expect(floor?.supportSlabId).toBe(slab.id)
        expect(floor?.worldPoint).toEqual([0, 0.25, 0])
      }
    } finally {
      restoreRegistry()
      for (const mesh of [itemMesh, slabMesh]) {
        mesh.geometry.dispose()
        mesh.material.dispose()
      }
    }
  })

  test('keeps the ground result unless node-top surfaces are asked for', () => {
    addPluginPlatform()

    const camera = new PerspectiveCamera()
    camera.position.set(0, 5, 0)
    camera.updateMatrixWorld(true)

    // The default. A floor placement aims THROUGH whatever upward-facing
    // geometry sits between the camera and the floor — a room's ceiling, the
    // top of the wall the ray passes over — so only the tools that build on a
    // surface opt in.
    for (const options of [undefined, { includeNodeTopSurfaces: false }]) {
      const support = resolvePointerSupportSurface(camera, [0, 0, 0], options)
      expect(support?.sourceNodeId).toBeNull()
      expect(support?.elevation).toBe(0)
    }
  })

  test('never elects the node the active interaction is placing or moving', () => {
    addPluginPlatform()
    useInteractionScope.getState().begin({
      kind: 'placing',
      node: useScene.getState().nodes[PLATFORM_ID]!,
      nodeId: PLATFORM_ID,
      nodeType: PLATFORM_KIND,
      view: '3d',
      pressDrag: false,
      driver: 'registry-tool',
    })

    const camera = new PerspectiveCamera()
    camera.position.set(0, 5, 0)
    camera.updateMatrixWorld(true)

    const support = resolvePointerSupportSurface(camera, [0, 0, 0], {
      includeNodeTopSurfaces: true,
    })

    // Its own top would raise it by its own height on every pointer move.
    expect(support?.sourceNodeId).toBeNull()
    expect(support?.elevation).toBe(0)
  })

  test('uses a plugin-declared top as the wall construction surface', () => {
    const lowSlab = {
      shapeSource: { kind: 'native', recipeId: 'slab' },
      params: {},
      containedIn: LEVEL_ID,
      id: 'slab_low',
      type: 'slab',
      object: 'node',
      parentId: LEVEL_ID,
      visible: true,
      metadata: {},
      children: [],
      polygon: [
        [-2, 1],
        [2, 1],
        [2, 3],
        [-2, 3],
      ],
      holes: [],
      holeMetadata: [],
      elevation: 0.25,
      thickness: 0.25,
      recessed: false,
      autoFromWalls: false,
    } as SlabNode
    const highSlab = {
      ...lowSlab,
      id: 'slab_high',
      polygon: [
        [-1, 1],
        [0, 1],
        [0, 3],
        [-1, 3],
      ],
      elevation: 1,
    } as SlabNode
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [lowSlab.id]: lowSlab,
        [highSlab.id]: highSlab,
      },
    }))
    spatialGridManager.handleNodeCreated(lowSlab as AnyNode, LEVEL_ID)
    spatialGridManager.handleNodeCreated(highSlab as AnyNode, LEVEL_ID)
    addPluginPlatform(2)

    const camera = new PerspectiveCamera()
    camera.position.set(0, 5, 2)
    camera.updateMatrixWorld(true)

    const support = resolvePointerSupportSurface(camera, [0, 0, 2], {
      includeNodeTopSurfaces: true,
    })

    expect(support?.sourceNodeId).toBe(PLATFORM_ID)
    expect(support?.elevation).toBeCloseTo(2)
    expect(support?.worldPoint).toEqual([0, 2, 2])

    const wall = drawWall([-0.75, 2], [0.75, 2], {
      supportCap: support?.elevation,
      preferredSupportSlabId: support?.supportSlabId,
      constructionElevation: support?.elevation,
      constructionHeight: 2.5,
      flatConstructionBase: support?.sourceNodeId != null,
    })
    expect(wall).not.toBeNull()
    expect(getWallBaseElevationForNodes(wall!, useScene.getState().nodes)).toBeCloseTo(2)
    const wallSupport = spatialGridManager.getSlabSupportForWall(
      LEVEL_ID,
      wall!.start,
      wall!.end,
      wall!.curveOffset,
      wall!.thickness,
      wall!.supportSlabId,
      undefined,
      wall!.supportOffset,
    )
    expect(
      wallSupport.baseSegments.every((segment) => Math.abs(segment.elevation - 2) < 1e-6),
    ).toBe(true)
  })

  test('tolerates a registered definition without capabilities', () => {
    // Gates the pollution class behind the night-8 CI flake (run
    // 32580694134): `capabilities` is typed required, but a minimal plugin
    // definition (or a leaked test fixture) can ship without it at runtime.
    // The resolver enumerates every registered kind, so one capabilities-less
    // entry must read as "no top surface" — not crash the election.
    const restoreRegistry = nodeRegistry._snapshot()
    try {
      registerNode({
        kind: 'plugin-minimal-capless',
        schemaVersion: 1,
        schema: z.object({}),
        category: 'structure',
        defaults: () => ({}),
        // No `capabilities` — deliberately.
      } as unknown as AnyNodeDefinition)
      addPluginPlatform()

      const camera = new PerspectiveCamera()
      camera.position.set(0, 5, 0)
      camera.updateMatrixWorld(true)

      const support = resolvePointerSupportSurface(camera, [0, 0, 0], {
        includeNodeTopSurfaces: true,
      })

      // No throw, and the election still works: the capabilities-less kind is
      // skipped while the platform's declared top is found as usual.
      expect(support?.sourceNodeId).toBe(PLATFORM_ID)
      expect(support?.elevation).toBeCloseTo(2)
    } finally {
      restoreRegistry()
    }
  })
})
