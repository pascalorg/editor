import { expect, test } from 'bun:test'
import {
  commitTerrainField,
  createTerrainField,
  initSpatialGridSync,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTerrain,
  useScene,
  type WallTrimConfig,
} from '@pascal-app/core'
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { raisedRoomFixture } from '../../../core/src/systems/slab/__fixtures__/raised-room'
import { resolveWallGeometryDependenciesForNodes } from './plain-geometry'
import { readWallJoints } from './treatment-level-data'
import { buildTrimGeometry } from './treatments'

test.each([false, true])(
  'platform skirting refreshes terrain across cancellation, sliced=%s',
  (sliced) => {
    const fixture = raisedRoomFixture(false, true)
    const original = useScene.getState()
    const trim: WallTrimConfig = {
      enabled: true,
      height: 0.1,
      proud: 0.02,
      profile: 'flat',
      sides: 'both',
    }
    const wall = { ...fixture.walls[0]!, skirting: trim }
    useScene.setState({
      nodes: {
        ...fixture.nodes,
        [wall.id]: wall,
        [fixture.level.id]: {
          ...fixture.level,
          children: [...fixture.level.children.filter((id) => id !== wall.id), wall.id],
        },
      },
      dirtyNodes: new Set([wall.id]),
    })
    spatialGridManager.clear()
    const stop = initSpatialGridSync()
    const check = (baseAt: (x: number) => number) => {
      const site = fixture.site
      const field = useLiveTerrain.getState().fieldOf(site.id)
      const nodes = useScene.getState().nodes
      const input = resolveWallGeometryDependenciesForNodes(
        wall,
        field ? { ...nodes, [site.id]: { ...site, terrain: commitTerrainField(field) } } : nodes,
      )
      const support = input.support!
      const data = {
        walls: [wall],
        supports: new Map([[wall.id, support]]),
        miterDataByProud: new Map(
          input.joints!.map((joint) => [joint.offset, readWallJoints(wall, joint)]),
        ),
      }
      expect(support.elevation).toBe(0.6)
      for (const side of ['a', 'b'] as const) {
        const geometry = buildTrimGeometry(wall, side, trim, 'skirting', [], data)!
        const material = new MeshBasicMaterial({ side: DoubleSide })
        const mesh = new Mesh(geometry, material)
        mesh.position.y = support.elevation
        mesh.updateMatrixWorld(true)
        for (const x of [1, 3, 7]) {
          const ray = new Raycaster(
            new Vector3(x, -1, side === 'a' ? 0.105 : -0.105),
            new Vector3(0, 1, 0),
          )
          expect(ray.intersectObject(mesh)[0]!.point.y).toBeCloseTo(
            side === 'a' ? 0.6 : baseAt(x),
            5,
          )
        }
        geometry.dispose()
        material.dispose()
      }
    }
    try {
      check((x) => 0.12 + 0.02 * x)
      useScene.setState({ dirtyNodes: new Set() })
      const field = createTerrainField({ origin: [-1, -1], cols: 12, rows: 8, spacing: 1 })
      field.heights.fill(30)
      useLiveTerrain.getState().begin(fixture.site.id, field)
      expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(true)
      expect(useScene.getState().dirtyNodes.has(fixture.slabs[0]!.id)).toBe(true)
      if (sliced) {
        useScene.setState({ dirtyNodes: new Set() })
        // A new wall input cancels work after geometry has consumed terrain dirty marks.
        useLiveNodeOverrides.getState().set(fixture.walls[1]!.id, { height: 4 })
      }
      check(() => 0.3)
      useLiveTerrain.getState().end(fixture.site.id)
      check((x) => 0.12 + 0.02 * x)
    } finally {
      stop()
      useLiveTerrain.getState().end(fixture.site.id)
      useLiveNodeOverrides.getState().clearAll()
      spatialGridManager.clear()
      useScene.setState(original)
    }
  },
)
