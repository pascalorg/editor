import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DuctFittingNode,
  DuctSegmentNode,
  emitter,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  sceneLayout,
  sfxEmitter,
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanDraftPreview,
  useFloorplanMode,
  usePlacementPreview,
  usePlacementTyping,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { type RootState, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { planDuctLeg } from '../duct-segment/draw-plan'
import { planPipeLeg } from '../pipe-segment/draw-plan'
import * as caps from '../shared/automatic-run-end-cap'
import { createDuctRunEndCap, createPipeRunEndCap } from '../shared/automatic-run-end-cap'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level, showsHtml } from './editor-scene'
import { paintFrame } from './harness'
import { linkedPortFixture } from './linked-ports'

type At = [number, number]
type Point = [number, number, number]
type Fields = Record<string, unknown>
type Part = { role: string; node: AnyNode; owner?: string }
type Joint = [from: string, port: string, to: string, targetPort: string]
const views = [
  ['3d', 'canvas'],
  ['2d', 'plan'],
  ['split', 'canvas'],
  ['split', 'plan'],
] as const
const nodes = () => getSavedSceneDocument().nodes
const steps = () => useScene.temporal.getState().pastStates.length
const pi = Math.PI
const half = pi / 2
const origin: Point = [0, 0, 2]
const center: Point = [2, 0, 2]
const right: Point = [4, 0, 2]
const near: Point = [2, 0, 0]
const far: Point = [2, 0, 4]
const zero: Point = [0, 0, 0]

// Rays and Euler angles round-trip through Three. Port order is incidental, membership is not.
const saved = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (key, v) => {
      if (key === 'links' && Array.isArray(v))
        return [...v].sort((a, b) => a.port.localeCompare(b.port))
      return typeof v === 'number' ? +v.toFixed(6) : v
    }),
  )

let camera: RootState['camera']
let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
})
installEditorScene()

for (const tool of ['lineset', 'liquid-line'])
  test(`${tool} vertical with no screen origin uses the actual height`, async () => {
    storey([], '3d')
    useEditor.getState().armToolMode({ mode: 'build', tool })
    view = await openView('3d')
    const point = (y: number, clientY?: number) =>
      act(async () => {
        const position: Point = [2, y, 2]
        window.dispatchEvent(new Event('pointerdown'))
        emitter.emit('grid:click', {
          position,
          localPosition: position,
          nativeEvent: { clientY },
        } as never)
        await paintFrame()
      })
    await point(0)
    await view.key('v')
    await point(2, 500)
    expect(useScene.document.byKind(tool)[0]).toMatchObject({
      path: [
        [2, 0, 2],
        [2, 2, 2],
      ],
    })
  })

test.each(['wall', 'pipe-segment', 'duct-segment'])(
  'F puts the %s in hand down for an item',
  async (tool) => {
    storey([], '3d')
    useEditor.getState().armToolMode({ mode: 'build', tool } as never)
    view = await openView('3d')
    await view.click([0, 2])
    await view.move([2, 2])
    await act(async () => paintFrame())
    await view.key('f')
    expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'item' })
  },
)

test('empty wall length returns Enter to the shown polygon leg', async () => {
  storey([], '3d')
  useEditor.setState({
    continuationByContext: { ...useEditor.getState().continuationByContext, wall: 'room' },
  })
  useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
  view = await openView('3d')
  await view.click([0, 2])
  await view.move([2, 2])
  await view.key('3')
  expect(usePlacementTyping.getState().fields[0]).toBe('3')
  await view.key('Backspace')
  expect(usePlacementTyping.getState().isActive).toBe(false)
  await view.key('Enter')
  await act(async () => paintFrame())
  expect(useDrawingFamilyPreview.getState().preview?.points).toContainEqual(center)
})

// Bind generated IDs once, in saved sibling order. A subsequent leg must keep the same
// survivors, consume the old cap, and name the right owners on both sides of every link.
function recorder(entries: AnyNode[]) {
  const base = structuredClone(nodes())
  const ids = new Map<string, AnyNodeId>()
  const parent = base[level.id] as typeof level
  for (const entry of entries) delete base[entry.id]
  function graph(parts: Part[], joints: Joint[] = []) {
    const children = (nodes()[level.id] as typeof level).children
    expect(children).toHaveLength(parts.length)
    for (const [i, { role, node }] of parts.entries()) {
      if (!ids.has(role))
        ids.set(role, entries.some((e) => e.id === node.id) ? node.id : children[i]!)
    }
    expect(new Set(ids.values()).size).toBe(ids.size)
    const id = (role: string) => {
      const value = ids.get(role)
      if (!value) throw Error(`Unknown part ${role}`)
      return value
    }
    const expected: Record<string, AnyNode> = {
      ...base,
      [level.id]: { ...parent, children: parts.map((p) => id(p.role)) } as typeof level,
    }
    for (const { role, node, owner } of parts) {
      const metadata = owner
        ? { ...node.metadata, automaticRunEndCapOwnerId: id(owner) }
        : node.metadata
      const links = joints.flatMap(([a, port, b, targetPort]) => {
        if (role === a) return [{ port, target: id(b), targetPort, mode: 'linked' }]
        if (role === b)
          return [{ port: targetPort, target: id(a), targetPort: port, mode: 'linked' }]
        return []
      })
      expected[id(role)] = {
        ...node,
        id: id(role),
        metadata,
        ...('links' in node ? { links } : {}),
      } as AnyNode
    }
    expect(saved(nodes())).toEqual(saved(expected))
    expect(useViewer.getState().selection.selectedIds).toEqual([])
    return structuredClone(nodes())
  }
  return { graph, ids }
}

for (const run of [
  PipeSegmentNode.parse({ path: [origin, right] }),
  DuctSegmentNode.parse({ path: [origin, right] }),
])
  test(`${run.type} side previews do not rescan an unindexed document for caps`, () => {
    let scans = 0
    const nodes = new Proxy(
      { [run.id]: run },
      {
        ownKeys(target) {
          scans++
          return Reflect.ownKeys(target)
        },
      },
    )
    for (const z of [3, 4, 5]) {
      const input = {
        parentId: level.id,
        nodes,
        surface: null,
        id: (kind: string, role: string) => `${kind}_${role}`,
        start: {
          point: center,
          port: null,
          body: { nodeId: run.id, segmentIndex: 0, point: center },
        },
        sample: { point: [2, 0, z] as Point, port: null, body: null },
      }
      const plan =
        'pipeMaterial' in run
          ? planPipeLeg({
              ...input,
              options: {
                diameter: run.diameter,
                system: run.system,
                pipeMaterial: run.pipeMaterial,
                grade: null,
              },
            })
          : planDuctLeg({
              ...input,
              options: {
                shape: run.shape,
                width: run.width,
                height: run.height,
                diameter: run.diameter,
              },
            })
      expect(plan.runs).toHaveLength(1)
    }
    expect(scans).toBeLessThanOrEqual(1)
  })

for (const kind of ['pipe-segment', 'duct-segment'] as const)
  for (const [layout, pane] of views) {
    describe(`${layout} ${pane} ${kind}`, () => {
      const pipe = kind === 'pipe-segment'
      const segment = pipe ? PipeSegmentNode : DuctSegmentNode
      const fitting = pipe ? PipeFittingNode : DuctFittingNode
      const floor = pipe ? 0.0254 : 0.1016
      const trim = pipe ? 0.07 : 0.379147153911557
      const depth = pipe ? 0.07 : 0.025
      const section = pipe ? {} : { diameter: 0.3033177231, diameter2: 0.3033177231 }
      const xStart: Point = [-pi, 0, pipe ? pi : -pi]
      const xEnd: Point = pipe ? zero : [-pi, 0, 0]
      const zStart: Point = [0, half, 0]
      const zEnd: Point = pipe ? [0, -half, 0] : [pi, half, 0]
      const yStart: Point = pipe ? [0, 0, -half] : [-half, half, 0]
      const yEnd: Point = pipe ? [0, 0, half] : [half, half, 0]

      async function panel(opts: Record<string, string>) {
        for (const [key, value] of Object.entries(opts))
          await act(async () => {
            const option = nodeRegistry.get(kind)!.toolOptions!.find((o) => o.id === key)!
            option.set(value)
            expect(option.value()).toBe(value)
          })
      }
      function anchors() {
        return useDrawingFamilyPreview.getState().preview?.points ?? []
      }
      function next(point: Point | null) {
        expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: kind })
        expect(saved(anchors())).toEqual(saved(point ? [point] : []))
        expect(useViewer.getState().selection.selectedIds).toEqual([])
      }
      async function open(entries: AnyNode[] = [], route = 'horizontal', continuation?: Fields) {
        storey(entries, layout)
        useEditor.getState().setSnappingMode('wall', 'grid')
        useEditor.getState().setGridSnapStep(0.1)
        useEditor.getState().armToolMode({ mode: 'build', tool: kind })
        if (continuation) useEditor.getState().setToolDefaults(kind, { continuation })
        // openView mounts the family. Supply only the registry fallback while one exists.
        const def = nodeRegistry.get(kind)!
        const Tool = def.placement ? null : (await def.tool?.())?.default
        function Registered() {
          camera = useThree((s) => s.camera)
          const armed = useEditor((s) => s.tool === kind)
          return armed && Tool ? <Tool /> : null
        }
        // The plan also has a hidden canvas listening for grid events.
        view = await openView(layout === '2d' ? 'split' : layout, { also: <Registered /> })
        if (route !== 'surface') await panel({ routingMode: route })
        const send = view[pane]!.event
        const move = (p: At, extra = {}) => send('pointermove', p, extra)
        const click = async (p: At, extra = {}, event = send) => {
          await event('pointermove', p, extra)
          await event('pointerdown', p, { buttons: 1, ...extra })
          await event('pointerup', p, extra)
          await event('click', p, { detail: 1, ...extra })
          await frame()
        }
        return {
          click,
          move,
          key: async (...args: Parameters<DrawnView['key']>) => {
            await view!.key(...args)
            await frame()
          },
          send,
          ...recorder(entries),
        }
      }
      function leg(role: string, from: Point, to: Point, fields: Fields = {}): Part {
        return {
          role,
          node: segment.parse({
            parentId: level.id,
            name: pipe ? 'Drain' : 'Trunk',
            shape: 'rect',
            path: [from, to],
            autoHangers: false,
            hangerStyle: 'single',
            hangerSpacing: 1.5,
            hangerMaxReach: 2,
            ...fields,
          }),
        }
      }
      function fit(
        role: string,
        fittingType: string,
        name: string | undefined,
        position: Point,
        rotation: Point = zero,
        fields: Fields = {},
      ): Part {
        return {
          role,
          node: fitting.parse({
            parentId: level.id,
            fittingType,
            name,
            position,
            rotation,
            ...section,
            ...fields,
          }),
        }
      }
      const bend = (role: string, position: Point, rotation?: Point) =>
        fit(role, 'elbow', pipe ? 'Bend' : 'Elbow', position, rotation)
      function cap(
        owner: string,
        end: 'start' | 'end',
        at: Point,
        rotation: Point,
        fields: Fields = {},
      ): Part {
        return {
          ...fit(owner + end, 'end-cap', 'End Cap', at, rotation, {
            ductMaterial: 'flex',
            metadata: { automaticRunEndCapEndpoint: end },
            ...fields,
          }),
          owner,
        }
      }
      const capLink = (owner: string, end: 'start' | 'end'): Joint => [
        owner,
        end,
        owner + end,
        'inlet',
      ]
      // Duct fittings are listed before the new segments. Pipe caps come last.
      const batch = (runs: Part[], caps: Part[]) => (pipe ? [...runs, ...caps] : [...caps, ...runs])
      const both: Joint[] = [capLink('a', 'start'), capLink('a', 'end')]
      function straight(
        from: Point = origin,
        to: Point = center,
        fields: Fields = {},
        ends: Fields = {},
        offset = depth,
      ) {
        return batch(
          [leg('a', from, to, fields)],
          [
            cap('a', 'start', [from[0] - offset, from[1], from[2]], xStart, ends),
            cap('a', 'end', [to[0] + offset, to[1], to[2]], xEnd, ends),
          ],
        )
      }
      function corner(y: number, fields: Fields = {}) {
        const start: Point = [0, y, 2]
        const elbow: Point = [2, y, 2]
        const first = batch(
          [leg('a', start, [2 - trim, y, 2], fields)],
          [cap('a', 'start', [-depth, y, 2], xStart)],
        )
        const second = leg('b', [2, y, 2 + trim], [2, y, 4])
        const end = cap('b', 'end', [2, y, 4 + depth], zEnd)
        const links: Joint[] = [
          capLink('a', 'start'),
          ['a', 'end', 'turn', 'inlet'],
          ['turn', 'outlet', 'b', 'start'],
        ]
        return { first: [...first, bend('turn', elbow)], second, end, links }
      }

      test('three level legs, replacing one cap per bend, undo and redo each whole leg', async () => {
        const v = await open([], 'surface')
        const history = [v.graph([])]
        await v.click([0, 2])
        next([0, floor, 2])
        expect(steps()).toBe(0)
        await v.click([2, 2])
        next([2, floor, 2])
        history.push(v.graph(straight([0, floor, 2], [2, floor, 2]), both))
        await v.click([2, 4])
        next([2, floor, 4])
        const { first, second, end, links } = corner(floor)
        history.push(
          v.graph([...first, ...batch([second], [end])], [...links, capLink('b', 'end')]),
        )
        await v.click([4, 4])
        next([4, floor, 4])
        const last = leg('c', [2 + trim, floor, 4], [4, floor, 4], { roll: -pi })
        history.push(
          v.graph(
            [
              ...first,
              leg('b', [2, floor, 2 + trim], [2, floor, 4 - trim]),
              bend('turn2', [2, floor, 4], [pi, half, 0]),
              ...batch([last], [cap('c', 'end', [4 + depth, floor, 4], zero)]),
            ],
            [
              ...links,
              ['b', 'end', 'turn2', 'inlet'],
              ['turn2', 'outlet', 'c', 'start'],
              capLink('c', 'end'),
            ],
          ),
        )
        expect(steps()).toBe(3)
        for (const count of [2, 1, 0, 1, 2, 3]) {
          await v.key('z', { metaKey: true, code: 'KeyZ', shiftKey: count > steps() })
          expect(steps()).toBe(count)
          expect(nodes()).toEqual(history[count]!)
          next(null)
        }
      })

      for (const degrees of [15, 30, 45, null])
        test(
          degrees === null
            ? 'Alt bypasses both the angle and length grid'
            : `a ${degrees - 1}° aim locks to a ${degrees}° two metre leg`,
          async () => {
            const free = degrees === null
            const v = await open()
            const from: Point = free ? [0.037, 0, 2.011] : origin
            const angle = free ? Math.atan2(0.31, 2.1) : (degrees * pi) / 180
            const dx = Math.cos(angle),
              dz = Math.sin(angle)
            const to: Point = free ? [2.137, 0, 2.321] : [2 * dx, 0, 2 + 2 * dz]
            await v.click([from[0], from[2]], { altKey: free })
            const aim = angle - pi / 180
            await v.click(
              free ? [2.137, 2.321] : [2.01 * Math.cos(aim), 2 + 2.01 * Math.sin(aim)],
              { altKey: free },
            )
            next(to)
            v.graph(
              batch(
                [leg('a', from, to)],
                [
                  cap(
                    'a',
                    'start',
                    [from[0] - depth * dx, 0, from[2] - depth * dz],
                    [-pi, angle, pipe ? pi : -pi],
                  ),
                  cap(
                    'a',
                    'end',
                    [to[0] + depth * dx, 0, to[2] + depth * dz],
                    pipe ? [0, -angle, 0] : [-pi, angle, 0],
                  ),
                ],
              ),
              both,
            )
          },
        )

      test('typed length, repeated click at the joint, then Enter on an untyped leg', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.move([1, 2])
        for (const key of '2.35') await v.key(key)
        v.graph([])
        await v.key('Enter')
        const joint: Point = [2.35, 0, 2]
        next(joint)
        const first = v.graph(straight(origin, joint), both)
        await v.click([2.35, 2])
        expect(nodes()).toEqual(first)
        expect(steps()).toBe(1)
        await v.move([4.35, 2])
        await v.key('Enter')
        next([4.35, 0, 2])
        v.graph(
          [
            ...batch([leg('a', origin, joint)], [cap('a', 'start', [-depth, 0, 2], xStart)]),
            ...batch(
              [leg('b', joint, [4.35, 0, 2])],
              [cap('b', 'end', [4.35 + depth, 0, 2], xEnd)],
            ),
          ],
          [capLink('a', 'start'), ['a', 'end', 'b', 'start'], capLink('b', 'end')],
        )
      })

      test('Escape takes back typing, then the run, then the tool, keeping the leg', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        const placed = v.graph(straight(), both)
        await v.move([2, 4])
        await v.key('3')
        await v.key('Escape')
        next(center)
        expect(usePlacementTyping.getState().isActive).toBe(false)
        await v.key('Escape')
        next(null)
        expect(nodes()).toEqual(placed)
        await v.key('Escape')
        expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
        expect(useViewer.getState().selection.selectedIds).toEqual([])
        expect(nodes()).toEqual(placed)
        expect(steps()).toBe(1)
      })

      for (const route of ['pointer', 'target', 'panel'])
        test(
          route === 'panel'
            ? 'vertical panel route fixes X and Z'
            : `V then click rises to the ${route}, then resumes level`,
          async () => {
            const v = await open([], route === 'panel' ? 'vertical' : 'horizontal')
            const base = route === 'panel' ? 1 : 0
            const y = route === 'pointer' ? 1 : 2.7
            await panel({ elevation: String(base), targetElevation: '2.7' })
            await v.click([2, 2])
            if (route !== 'panel') await v.key('v')
            // 100 pixels upward in either pane. The canvas has a 60 degree vertical field of view.
            await v.click(
              route === 'panel'
                ? [4, 4]
                : route === 'target'
                  ? [2, 2]
                  : [2, pane === 'plan' ? 1 : 2 - 4 / Math.sqrt(3)],
            )
            next([2, y, 2])
            const bottom = cap('a', 'start', [2, base - depth, 2], yStart)
            v.graph(
              batch(
                [leg('a', [2, base, 2], [2, y, 2])],
                [bottom, cap('a', 'end', [2, y + depth, 2], yEnd)],
              ),
              both,
            )
            if (route === 'panel') return
            await v.click([pane === 'plan' ? 4 : 2 + 40 / (20 - y), 2])
            next([4, y, 2])
            v.graph(
              [
                ...batch([leg('a', center, [2, y - trim, 2])], [bottom]),
                bend('turn', [2, y, 2], [half, half, 0]),
                ...batch(
                  [leg('b', [2 + trim, y, 2], [4, y, 2], { roll: -half })],
                  [cap('b', 'end', [4 + depth, y, 2], pipe ? zero : [-half, 0, 0])],
                ),
              ],
              [
                capLink('a', 'start'),
                ['a', 'end', 'turn', 'inlet'],
                ['turn', 'outlet', 'b', 'start'],
                capLink('b', 'end'),
              ],
            )
          },
        )

      const main = (from: Point = origin, to: Point = right) =>
        segment.parse({ parentId: level.id, name: 'Main', shape: 'rect', path: [from, to] })
      function split(trunk: AnyNode, cross = false) {
        const head = {
          role: 'main',
          node: { ...trunk, path: [origin, [2 - trim, 0, 2]] } as AnyNode,
        }
        const tail = { role: 'tail', node: main([2 + trim, 0, 2], right) }
        const junction = cross ? fit('hub', 'cross', 'Cross', center) : tee([-pi, 0, 0])
        const links: Joint[] = [
          ['main', 'end', 'hub', 'inlet'],
          ['hub', 'outlet', 'tail', 'start'],
        ]
        return { head, tail, junction, links }
      }
      function tee(rotation: Point = zero) {
        return fit(
          'hub',
          pipe ? 'sanitary-tee' : 'tee',
          pipe ? 'Sanitary tee' : 'Tee',
          center,
          rotation,
        )
      }
      const branch = () => leg('branch', [2, 0, 2 + trim], far)
      const branchCap = () => cap('branch', 'end', [2, 0, 4 + depth], zEnd)
      const approachCap = () => cap('approach', 'start', [2, 0, -depth], zStart)

      function capped(path: Point[]) {
        const run = segment.parse({ parentId: level.id, shape: 'rect', path })
        const end = 'pipeMaterial' in run ? createPipeRunEndCap(run)! : createDuctRunEndCap(run)!
        end.parentId = level.id
        end.containedIn = level.id
        return { run, end }
      }

      const frame = () => act(async () => paintFrame())
      const preview = () => useDrawingFamilyPreview.getState().preview
      const cursor = () => preview()?.cursor ?? null
      const legs = () => Object.values(nodes()).filter((n) => n.type === kind)
      const peer = async (id: AnyNodeId, fields: Fields) =>
        act(async () => {
          useScene.getState().updateNode(id, fields)
        })

      function handle(shape: 'end' | 'elbow' | 'tee') {
        const joint =
          shape === 'end' ? null : shape === 'tee' ? tee().node : bend('joint', center).node
        const source = main(origin, joint ? [2 - trim, 0, 2] : center)
        return {
          source,
          joint,
          start: () =>
            open(joint ? [source, joint] : [source], 'horizontal', {
              nodeId: source.id,
              endpoint: 'end',
              fittingId: joint?.id,
            }),
        }
      }
      for (const shape of ['end', 'elbow', 'tee'] as const)
        test(`a peer rename during ${shape} continuation still allows the next click`, async () => {
          const { start, source, joint } = handle(shape)
          const v = await start()
          const aim: At = shape === 'tee' ? [2, 0] : [4, 2]
          await v.move(aim, { altKey: true })
          await frame()
          const from = anchors()[0]!
          expect(from).toBeDefined()
          await peer((joint ?? source).id, { name: 'Renamed' })
          await v.click(aim, { altKey: true })
          expect(legs()).toHaveLength(2)
          expect(saved(legs().find((n) => n.id !== source.id)?.path)).toEqual(
            saved([from, shape === 'tee' ? near : right]),
          )
          expect(nodes()[(joint ?? source).id]?.name).toBe('Renamed')
        })

      test('one click after aiming again at a peer-shortened leg places the bend', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        await v.move([2, 4])
        await peer(legs()[0]!.id, { path: [origin, [1, 0, 2]] })
        await v.move([1, 4])
        await frame()
        next([1, 0, 2])
        expect(saved(cursor())).toEqual([1, 0, 4])
        await v.click([1, 4])
        next([1, 0, 4])
        expect(legs()).toHaveLength(2)
      })

      if (pipe)
        test('Escape drops a promotion before the same fitting starts a fixed collar', async () => {
          const { start } = handle('elbow')
          const v = await start()
          await v.key('Escape')
          next(null)
          await v.click([2, 2 + trim])
          next([2, 0, 2 + trim])
          await v.click([3, 4], { altKey: true })
          expect(legs()).toHaveLength(2)
          next(far)
        })

      for (const change of ['crossing', 'target', 'profile', 'roll']) {
        const turns = change === 'profile' || change === 'roll'
        if (pipe && turns) continue
        test(`Enter cannot accept an unseen change to the ${change}`, async () => {
          const trunk = main()
          const v = await open(turns ? [] : [trunk])
          if (turns) {
            await v.click([0, 2])
            await v.click([2, 2])
            await v.move([4, 2])
          } else {
            await v.click(change === 'target' ? [-2, 2] : [2, 0])
            await v.move(change === 'target' ? [0, 2] : [2, 4])
          }
          await frame()
          if (turns)
            await peer(
              legs()[0]!.id,
              change === 'roll' ? { roll: half } : { width: 8 * 0.0254, height: 14 * 0.0254 },
            )
          else if (change === 'crossing')
            await peer(trunk.id, {
              path: [
                [0, 0, 6],
                [4, 0, 6],
              ],
            })
          else await act(async () => useScene.getState().deleteNode(trunk.id))
          const before = structuredClone(nodes())
          await v.key('Enter')
          expect(nodes()).toEqual(before)
          await frame()
          expect(anchors()).toHaveLength(1)
          await v.key('Enter')
          expect(legs().length).toBe(change === 'target' ? 1 : 2)
        })
      }

      if (layout === '3d') {
        if (!pipe)
          test('a level one metre turn at slab height never dives', async () => {
            const y = 2.5
            const from: Point = [2, y + floor, 2]
            const trunk = main([1, y + floor, 2], from)
            const v = await open([trunk], 'surface', { nodeId: trunk.id, endpoint: 'end' })
            camera.up.set(0, 1, 0)
            camera.position.set(2 - 8 * Math.sin(pi / 9), y + 4, 2 + 8 * Math.cos(pi / 9))
            camera.lookAt(2, y, 2)
            camera.updateMatrixWorld()
            const pixel = new Vector3(2, y, 3).project(camera)
            const at = { clientX: (pixel.x + 1) * 500, clientY: (1 - pixel.y) * 500 }
            await v.move([2, 3], at)
            await frame()
            expect(cursor()?.[1]).toBeCloseTo(from[1])
            await v.click([2, 3], at)
            expect(legs()).toHaveLength(2)
            expect(legs().at(-1)!.path.at(-1)![1]).toBeCloseTo(from[1])
          })
        test('a continuation rises to the preview before any pointer move', async () => {
          const v = await handle('end').start()
          await v.key('v')
          expect(saved(cursor())).toEqual([2, 3, 2])
          await v.click([2, 2])
          next([2, 3, 2])
        })
        test('typing before a continuation has a pointer never leaves an ignored length', async () => {
          const v = await handle('end').start()
          await v.key('2')
          expect(usePlacementTyping.getState().isActive).toBe(false)
          next(center)
        })
        test('deleting a supporting wall releases its plane for the next leg', async () => {
          const wall = WallNode.parse({
            parentId: level.id,
            start: [-1, 0],
            end: [6, 0],
            thickness: 0.2,
            height: 3,
          })
          await open([wall], 'surface')
          const click = (x: number, attached: boolean) =>
            act(async () => {
              const position: Point = [x, 1, 0]
              const event = {
                position,
                localPosition: position,
                nativeEvent: {},
                localRay: { origin: [x, 1, 5], direction: [0, 0, -1] },
                ...(attached && {
                  surfaceNormal: [0, 0, 1],
                  surfaceHit: {
                    kind: 'wall',
                    hostId: wall.id,
                    levelId: level.id,
                    face: 'side',
                    side: 'front',
                  },
                }),
              }
              emitter.emit('grid:move', event as never)
              window.dispatchEvent(new Event('pointerdown'))
              emitter.emit('grid:click', event as never)
              await paintFrame()
            })
          await click(0, true)
          await click(2, true)
          expect(legs()[0]?.wallAttachment?.wallId).toBe(wall.id)
          await act(async () => useScene.getState().deleteNode(wall.id))
          await click(4, false)
          expect(legs()).toHaveLength(2)
          expect(legs()[1]?.wallAttachment).toBeUndefined()
        })
        test('a moved trunk retires its branch handle', async () => {
          const trunk = main()
          await open([trunk], 'horizontal', {
            nodeId: trunk.id,
            endpoint: 'branch',
            segmentIndex: 0,
            point: center,
          })
          await frame()
          next(center)
          await peer(trunk.id, {
            path: [
              [0, 0, 3],
              [4, 0, 3],
            ],
          })
          await frame()
          next(null)
          expect(useEditor.getState().toolDefaults[kind]?.continuation).toBeUndefined()
        })
        test('a handle whose trunk moved before arming cannot start in midair', async () => {
          const trunk = main([0, 0, 3], [4, 0, 3])
          await open([trunk], 'horizontal', {
            nodeId: trunk.id,
            endpoint: 'branch',
            segmentIndex: 0,
            point: center,
          })
          await frame()
          next(null)
          expect(useEditor.getState().toolDefaults[kind]?.continuation).toBeUndefined()
        })
        test('Escape after aiming a continuation leaves no queued ghost', async () => {
          const v = await handle('end').start()
          await v.move([4, 2])
          await frame()
          expect(preview()?.nodes.at(-1)?.type).toBe(kind)
          await v.key('Escape')
          await frame()
          expect(preview()).toBeNull()
          expect(useFloorplanDraftPreview.getState().runDraft).toBeNull()
          expect(useEditor.getState().toolDefaults[kind]?.continuation).toBeUndefined()
          expect(steps()).toBe(0)
        })
        test('Escape retires the stored handle without erasing the section', async () => {
          const v = await handle('end').start()
          const before = useEditor.getState().toolDefaults[kind]!
          expect(before.continuation).toBeDefined()
          await v.key('Escape')
          next(null)
          const after = useEditor.getState().toolDefaults[kind]
          expect(after?.continuation).toBeUndefined()
          expect(after?.diameter).toBe(before.diameter)
        })
        test('painted hover frames leave cap ownership alone until the click', async () => {
          const v = await open()
          await v.click([0, 2])
          const edits = spyOn(caps, 'runEndCapEdits')
          try {
            for (const x of [1, 2, 3]) {
              await v.move([x, 2])
              await frame()
              expect(preview()?.valid).toBe(true)
            }
            expect(edits).not.toHaveBeenCalled()
            await v.click([3, 2])
            expect(edits).toHaveBeenCalledTimes(1)
          } finally {
            edits.mockRestore()
          }
        })
        test('run sounds distinguish choosing, starting and placing', async () => {
          const v = await open()
          const heard: string[] = []
          const listen = (name: string) => {
            heard.push(name)
          }
          sfxEmitter.on('*', listen)
          try {
            const keys = pipe ? ['[', ']', 'q', 'q', 's', 's', 'h'] : ['[', ']', 'q', 'q', 'h']
            for (const key of keys) await v.key(key)
            await v.click([0, 2])
            await v.click([2, 2])
            expect(heard).toEqual([
              ...keys.map(() => 'sfx:grid-snap'),
              'sfx:grid-snap',
              'sfx:item-place',
            ])
          } finally {
            sfxEmitter.off('*', listen)
          }
        })
        if (pipe)
          test('an unspecified port system preserves the chosen default', async () => {
            const trunk = bend('joint', center).node
            const def = nodeRegistry.forNode(trunk)!
            const ports = def.ports!
            const port = spyOn(def, 'ports').mockImplementation((n) =>
              ports(n).map((p) => ({ ...p, system: undefined })),
            )
            try {
              const v = await open([trunk])
              await v.key('q')
              expect(useEditor.getState().toolDefaults[kind]?.system).toBe('vent')
              const [x, , z] = ports(trunk)[0]!.position
              await v.click([x, z])
              expect(useEditor.getState().toolDefaults[kind]?.system).toBe('vent')
            } finally {
              port.mockRestore()
            }
          })
      }
      if (layout === '2d') {
        test('ending over a run at another height keeps both runs separate in plan', async () => {
          const trunk = main([2, 1, 0], [2, 1, 4])
          const v = await open([trunk], 'surface')
          await v.click([0, 2])
          await v.click([2, 2])
          next([2, floor, 2])
          v.graph([{ role: 'main', node: trunk }, ...straight([0, floor, 2], [2, floor, 2])], both)
        })
        test('Tab and Shift Tab continue through a perpendicular direction', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([2, 2])
          for (let i = 0; i < 7; i++) await v.key('Tab')
          expect(preview()?.guide?.direction?.[0]).toBeCloseTo(Math.cos((7 * pi) / 12))
          await v.key('Tab', { shiftKey: true })
          expect(preview()?.guide?.direction?.[2]).toBeCloseTo(1)
        })
        test('a direction picked in free mode lights its arrow', async () => {
          const v = await open()
          await act(async () => useEditor.getState().setSnappingMode('wall', 'off'))
          await v.click([0, 2])
          await v.move([2, 2.5])
          await frame()
          expect(preview()?.guide?.mode).toBe('free')
          await act(async () => preview()?.guide?.select?.([1, 0, 0]))
          await frame()
          expect(preview()?.guide?.mode).toBe('angle')
          expect(saved(cursor())).toEqual(center)
        })
        test('one plan drawing and one measurement for the current leg', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([2, 2])
          await frame()
          expect(useFloorplanDraftPreview.getState().runDraft).toEqual([
            [0, 2],
            [2, 2],
          ])
          expect(document.querySelector('[data-drawing-plan-preview]')).toBeNull()
          expect(usePlacementPreview.getState().dimensions).toEqual([])
          expect(usePlacementPreview.getState().node).toBeNull()
        })
      }
      if (layout === '3d' || layout === '2d') {
        test('only the leg under the pointer is shared while drawing', async () => {
          const v = await open()
          const shared = () => preview()?.nodes.at(-1)
          await v.click([0, 2])
          await v.move([2, 2])
          await frame()
          expect(shared()).toMatchObject({ type: kind, parentId: level.id, path: [origin, center] })
          await act(async () => emitter.emit('grid:leave'))
          await frame()
          expect(shared()).toBeUndefined()
          await v.click([2, 2])
          expect(shared()).toBeUndefined()
          await v.move([2, 4])
          await frame()
          expect(shared()).toMatchObject({ type: kind, path: [[2, 0, 2 + trim], far] })
          await v.key('Escape')
          expect(shared()).toBeUndefined()
        })
        test('only a vertical route can aim from the start after the pointer leaves', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([2, 2])
          await act(async () => emitter.emit('grid:leave'))
          await v.key('q')
          next(origin)
          expect(cursor()).toBeNull()
          expect(usePlacementPreview.getState().reason).toBeNull()
          await panel({ routingMode: 'vertical' })
          await frame()
          expect(cursor()).toEqual([0, 3, 2])
          await panel({ routingMode: 'horizontal' })
          await frame()
          expect(cursor()).toBeNull()
          await v.key('v')
          await frame()
          expect(cursor()).toEqual([0, 3, 2])
          await v.key('v')
          await frame()
          expect(cursor()).toBeNull()
          await v.click([4, 2])
          next(right)
        })
        test('the connection label owns the single refusal line', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.click([0, 2])
          expect(usePlacementPreview.getState().reason).toBeTruthy()
          expect(usePlacementPreview.getState().reasonAt).toBeNull()
        })
        test('an emptied length lets Enter place the shown leg', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([2, 2])
          await v.key('3')
          await v.key('Backspace')
          expect(saved(cursor())).toEqual(center)
          await v.key('Enter')
          next(center)
          v.graph(straight(), both)
        })
        test('a typed length is respected even over a more distant port', async () => {
          const target = main(center, right)
          const v = await open([target])
          await v.click([0, 2])
          await v.move([2, 2])
          await frame()
          expect(preview()?.guide?.port?.nodeId).toBe(target.id)
          await v.key('1')
          expect(saved(cursor())).toEqual([1, 0, 2])
          await v.key('Enter')
          next([1, 0, 2])
          expect(legs().at(-1)!.path.at(-1)).toEqual([1, 0, 2])
        })
        test('V ignores length and direction input even at the target height', async () => {
          const v = await open()
          await panel({ elevation: '3', targetElevation: '3' })
          await v.click([2, 2])
          for (const key of ['v', 'Tab', 'Tab', '1', '.', '5']) await v.key(key)
          expect(usePlacementTyping.getState().isActive).toBe(false)
          expect(preview()?.guide?.select).toBeUndefined()
          await v.key('Enter')
          next([2, 3, 2])
          expect(legs()).toEqual([])
          await v.key('v')
          await v.move([2, 4])
          await frame()
          expect(cursor()?.[0]).toBeCloseTo(2)
          expect(cursor()?.[2]).toBeGreaterThan(3)
        })
        test('target elevation cannot be covered by an ignored length', async () => {
          const v = await open([], 'vertical')
          await v.click([2, 2])
          await v.key('1')
          expect(usePlacementTyping.getState().isActive).toBe(false)
          next(center)
          await v.key('Enter')
          next([2, 3, 2])
        })
        for (const start of [true, false])
          test(`refuse a free ${start ? 'start' : 'end'} inside the tee body`, async () => {
            const v = await open([main()])
            await v.click([2, 0])
            await v.click([2, 2])
            next(null)
            const before = structuredClone(nodes())
            if (!start) await v.click([2, 4])
            await v.click([2, start ? 2 : 2.05], { altKey: true })
            expect(usePlacementPreview.getState().reason).toBeTruthy()
            next(start ? null : far)
            expect(nodes()).toEqual(before)
          })
        test('changing to target elevation closes the length field', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([2, 2])
          await v.key('4')
          expect(usePlacementTyping.getState().isActive).toBe(true)
          await panel({ routingMode: 'vertical', targetElevation: '3' })
          await frame()
          expect(usePlacementTyping.getState().isActive).toBe(false)
          await v.key('Enter')
          next([0, 3, 2])
        })
        test('modified choices leave the profile alone and Shift S reaches the global tool', async () => {
          const v = await open()
          await v.click([0, 2])
          const initial = useEditor.getState().toolDefaults[kind]
          for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey'])
            for (const key of ['q', 'h', ']', '[']) {
              await v.key(key, { [modifier]: true })
              expect(useEditor.getState().toolDefaults[kind]).toEqual(initial)
            }
          await v.key('S', { code: 'KeyS', shiftKey: true })
          expect(useEditor.getState().tool).toBe('stair')
        })
      }
      if (layout === 'split' && pane === 'plan')
        test('Space does not press a focused tile', async () => {
          const v = await open()
          await v.click([0, 2])
          const tile = document.body.appendChild(document.createElement('button'))
          tile.focus()
          const key = view!.plan!.keyEvent('keydown', ' ', {})
          await act(async () => {
            tile.dispatchEvent(key)
          })
          expect(key.defaultPrevented).toBe(true)
        })

      if ((pipe && layout === '3d') || (!pipe && layout === 'split' && pane === 'canvas'))
        for (const blur of pipe ? [true, false] : [false])
          test(
            pipe
              ? `valid click after panels, hiding the canvas and returning${blur ? ' with blur' : ''}`
              : 'valid split click after wheel, middle, Space and right drags',
            async () => {
              const v = await open([], 'surface')
              await act(async () => useEditor.getState().setGridSnapStep(0.5))
              const eye = (x: number, y: number, z: number) => {
                camera.up.set(0, 1, 0)
                camera.position.set(x, y, z)
                camera.lookAt(x, 0, z - (y * 10) / 13)
                camera.updateMatrixWorld()
              }
              const place = async (at: At) => {
                await v.move(at)
                await frame()
                const shown = preview()
                expect(shown?.cursor).toBeDefined()
                const before = steps()
                useFloorplanMode.getState().dismissNotice()
                for (const type of ['pointerdown', 'pointerup', 'click'])
                  await v.send(type, at, { buttons: type === 'pointerdown' ? 1 : 0, detail: 1 })
                await frame()
                if (steps() === before)
                  expect(
                    useFloorplanMode.getState().notice?.message ||
                      usePlacementPreview.getState().reason,
                  ).toBeTruthy()
                else expect(steps()).toBe(before + 1)
                return shown!.valid
              }
              eye(0, pipe ? 13 : 23.4, pipe ? 10 : 18)
              await v.click([-3, 0])
              await v.click([-2, 0])
              if (pipe) {
                await v.send('pointerleave', [0, 0])
                for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
                  window.dispatchEvent(
                    Object.assign(new Event(type), {
                      clientX: type === 'pointermove' ? 380 : 500,
                      clientY: type === 'pointermove' ? 500 : 1090,
                      button: 0,
                    }),
                  )
                await place([-1, 1])
                // The original help card let the press through to the canvas.
                await place([7.75, 3.39])
                await place([0, 1])
                for (const mode of ['2d', '3d'] as const)
                  await act(async () => useEditor.getState().setViewLayout(sceneLayout(mode)))
                await place([1, 0])
                if (blur)
                  for (const type of ['blur', 'focus'])
                    await act(async () => {
                      window.dispatchEvent(new Event(type))
                    })
              } else {
                const wheel = async (deltaY: number) => {
                  for (let i = 0; i < 2; i++) await v.send('wheel', [0, 0], { deltaY })
                }
                const drag = async (button: number, dx: number, dy: number) => {
                  const send = (type: string, i: number) =>
                    v.send(type, [0, 0], {
                      button,
                      buttons: type === 'pointerup' ? 0 : [1, 4, 2][button],
                      clientX: 680 + (dx * i) / 8,
                      clientY: 620 + (dy * i) / 8,
                    })
                  await v.send('pointermove', [0, 0], { clientX: 680, clientY: 620 })
                  const space = (type: 'keydown' | 'keyup') =>
                    view!.plan!.press(view!.plan!.keyEvent(type, ' ', {}))
                  if (!button) space('keydown')
                  await send('pointerdown', 0)
                  for (let i = 1; i <= 8; i++) await send('pointermove', i)
                  await send('pointerup', 8)
                  if (!button) space('keyup')
                }
                await wheel(-120)
                eye(0, 6.83, 5.26)
                await place([-1, 1])
                await wheel(120)
                eye(2.6, 24.67, 16.35)
                await drag(1, 60, 30)
                eye(0.96, 24.67, 15.53)
                await place([0, 1])
                await drag(0, -60, -30)
                await place([1, 0])
                await drag(2, 70, 20)
              }
              expect(await place([2, 0])).toBe(true)
            },
          )

      test('a double click ends the run without a second leg', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        await v.click([2, 2], { detail: 2 })
        await v.send('dblclick', [2, 2], { detail: 2 })
        await frame()
        next(null)
        v.graph(straight(), both)
      })

      test('idle V selects', async () => {
        const v = await open()
        await v.key('v')
        expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
      })

      test('several moves in one frame publish only the latest picture', async () => {
        const v = await open()
        await v.click([0, 2])
        await frame()
        const seen: unknown[] = []
        const record = () => seen.push(saved(cursor()))
        const stops = [useDrawingFamilyPreview.subscribe(record)]
        try {
          for (const x of [1, 2, 3]) await v.move([x, 2])
          expect(seen).toEqual([])
          await frame()
          expect(seen).toEqual([[3, 0, 2]])
        } finally {
          for (const stop of stops) stop()
        }
      })

      for (const crossing of [false, true])
        test(`a 135 degree return via the same run's ${crossing ? 'crossing' : 'side'} refuses`, async () => {
          const { run, end } = capped([origin, right, [4, 0, 4]])
          const v = await open(Object.values(linkedPortFixture({ [run.id]: run, [end.id]: end })))
          const before = structuredClone(nodes())
          await v.click(crossing ? [0, 0] : [4, 4])
          await v.click(crossing ? [4, 4] : [2, 2])
          expect(nodes()).toEqual(before)
          expect(steps()).toBe(0)
          expect(usePlacementPreview.getState().reason).toBeTruthy()
        })

      test('ending at a tee from its free side refuses with a reason', async () => {
        const v = await open([main()])
        await v.click([2, 0])
        await v.click([2, 2])
        next(null)
        const before = structuredClone(nodes())
        await v.click([2, 4])
        await v.click([2, 2])
        await frame()
        expect(nodes()).toEqual(before)
        next(far)
        expect(usePlacementPreview.getState().reason).toBeTruthy()
      })

      test('a peer deleting the last of two legs stops the draft and clears typing', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        await v.click([2, 4])
        await v.move([4, 4])
        await v.key('3')
        expect(usePlacementTyping.getState().isActive).toBe(true)
        await act(async () => useScene.getState().deleteNode(legs().at(-1)!.id))
        await frame()
        next(null)
        expect(usePlacementTyping.getState().isActive).toBe(false)
        await v.click([4, 4])
        next([4, 0, 4])
        expect(legs()).toHaveLength(1)
      })

      test('V then click on the same fractional pixel places the displayed height', async () => {
        const v = await open()
        await v.click([2, 2])
        await v.move([2, 2], { clientY: 212.7 })
        await v.key('v')
        await frame()
        expect(saved(cursor())).toEqual([2, 3, 2])
        for (const type of ['pointerdown', 'pointerup', 'click'])
          await v.send(type, [2, 2], {
            clientY: type === 'click' ? 212 : 212.7,
            buttons: type === 'pointerdown' ? 1 : 0,
          })
        await frame()
        next([2, 3, 2])
        expect(steps()).toBe(1)
      })

      test('a refused write from a valid preview says why and the same click can retry', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.move([2, 2])
        await frame()
        expect(saved(cursor())).toEqual(center)
        expect(usePlacementPreview.getState().reason).toBeNull()
        useFloorplanMode.getState().dismissNotice()
        const write = spyOn(useScene.document, 'transact').mockImplementationOnce(() => {
          throw new Error('Write refused')
        })
        try {
          await v.click([2, 2])
          expect(write).toHaveBeenCalledTimes(1)
          expect(useFloorplanMode.getState().notice?.message).toBeTruthy()
          next(origin)
          v.graph([])
          expect(steps()).toBe(0)
        } finally {
          write.mockRestore()
        }
        await v.click([2, 2])
        next(center)
        v.graph(straight(), both)
        expect(steps()).toBe(1)
      })

      test('an invalid click has a reason, and a retry places the displayed leg', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([0, 2])
        await frame()
        expect(usePlacementPreview.getState().reason).toBeTruthy()
        await v.move([2, 2])
        await frame()
        expect(saved(cursor())).toEqual(center)
        expect(usePlacementPreview.getState().reason).toBeNull()
        await v.click([2, 2])
        next(center)
        v.graph(straight(), both)
      })

      test('Backspace takes back a typed digit on the measurement, Tab still changes direction', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.move([2, 2])
        await v.key('3')
        await v.key('5')
        await v.key('Backspace')
        await frame()
        expect(usePlacementTyping.getState().fields[0]).toBe('3')
        expect(saved(cursor())).toEqual([3, 0, 2])
        await v.key('Tab')
        await frame()
        expect(saved(cursor())).not.toEqual([3, 0, 2])
        await v.key('Tab', { shiftKey: true })
        await v.key('Enter')
        next([3, 0, 2])
        expect(steps()).toBe(1)
      })

      if (layout === 'split')
        test('typing with a focused tile keeps the run and Enter leaves the tile alone', async () => {
          const v = await open()
          await v.click([0, 2])
          await v.move([1, 2])
          const tile = document.body.appendChild(document.createElement('button'))
          tile.focus()
          for (const key of ['2', 'Enter']) {
            const event = view!.plan!.keyEvent('keydown', key, {})
            await act(async () => {
              tile.dispatchEvent(event)
            })
            expect(event.defaultPrevented).toBe(true)
          }
          await frame()
          next(center)
          v.graph(straight(), both)
        })

      if (pane === 'canvas') {
        if (!pipe)
          test('a one metre turn seen at an angle stays on the floor', async () => {
            const v = await open([], 'surface')
            await v.click([1, 2])
            await v.click([2, 2])
            camera.up.set(0, 1, 0)
            camera.position.set(2 - 8 * Math.sin(pi / 9), 4, 2 + 8 * Math.cos(pi / 9))
            camera.lookAt(2, 0, 2)
            camera.updateMatrixWorld()
            await v.move([2, 3])
            await frame()
            expect(cursor()?.[1]).toBeCloseTo(floor)
            await v.click([2, 3])
            expect(legs()).toHaveLength(2)
            expect(legs().at(-1)!.path.at(-1)![1]).toBeCloseTo(floor)
          })

        test('a wall size change previews the same crossing and attachment as the edit', async () => {
          const wall = WallNode.parse({
            parentId: level.id,
            start: [-1, 0],
            end: [6, 0],
            thickness: 0.2,
            height: 3,
          })
          const offset = pipe ? 0.0254 : 0.1878
          const trunk = main([3, 0, 0.1 + offset], [3, 3, 0.1 + offset])
          const v = await open([wall, trunk], 'surface')
          const mesh = new Mesh(new BoxGeometry(7, 3, 0.2), new MeshBasicMaterial())
          mesh.position.set(2.5, 1.5, 0)
          mesh.updateMatrixWorld()
          sceneRegistry.nodes.set(wall.id, mesh)
          try {
            await v.click([2, 0])
            await panel(pipe ? { diameter: '3' } : { width: '16' })
            await v.move([4, 0])
            await frame()
            const shown = preview()
            const parts = [...(shown?.nodes ?? []), ...(shown?.drafts ?? [])]
            const signature = (list: AnyNode[]) =>
              list
                .filter((n) => n.type === kind || ('fittingType' in n && n.fittingType === 'cross'))
                .map((n) =>
                  'wallAttachment' in n
                    ? (n.wallAttachment ?? null)
                    : 'fittingType' in n
                      ? n.fittingType
                      : null,
                )
            await v.click([4, 0])
            expect(steps()).toBe(1)
            expect(saved(signature(parts))).toEqual(
              saved(signature(Object.values(nodes()).filter((n) => n.id !== trunk.id))),
            )
          } finally {
            sceneRegistry.nodes.delete(wall.id)
            mesh.geometry.dispose()
            mesh.material.dispose()
          }
        })

        test('Space drag stays available to the camera without a focused Length box', async () => {
          const v = await open()
          await v.click([0, 2])
          await frame()
          expect(showsHtml('input')).toBe(false)
          const target = (view!.plan ?? view!.canvas)!
          const down = target.keyEvent('keydown', ' ', {})
          await act(async () => target.press(down))
          expect(down.defaultPrevented).toBe(false)
          await v.send('pointerdown', [1, 2], { buttons: 1 })
          await v.move([2, 2], { buttons: 1 })
          await v.send('pointerup', [2, 2])
          await act(async () => target.press(target.keyEvent('keyup', ' ', {})))
          await v.send('click', [2, 2])
          await frame()
          next(origin)
          expect(steps()).toBe(0)
        })
      }

      for (const square of [false, true])
        test(
          square
            ? 'own capped end takes a right-angle return on the split tail'
            : 'own capped end refuses a turn sharper than an elbow',
          async () => {
            const corner: Point = [4, 0, 4]
            const { run, end } = capped(
              square ? [origin, right, corner, far] : [origin, right, corner],
            )
            const v = await open(Object.values(linkedPortFixture({ [run.id]: run, [end.id]: end })))
            const before = structuredClone(nodes())
            await v.click([2, 2])
            await v.click([square ? 2 : 4, 4])
            if (!square) {
              next(center)
              expect(steps()).toBe(0)
            } else {
              next([2, 0, 4 - trim])
              expect(steps()).toBe(1)
              expect(nodes()[end.id]).toBeUndefined()
              const tail = Object.values(nodes()).find((n) => 'path' in n && n.path?.length === 4)
              expect(saved(tail)).toMatchObject({
                path: saved([[2 + trim, 0, 2], right, corner, [2 + trim, 0, 4]]),
                links: [
                  { port: 'end', targetPort: 'inlet' },
                  { port: 'start', targetPort: 'outlet' },
                ],
              })
              await v.key('z', { metaKey: true, code: 'KeyZ' })
            }
            expect(nodes()).toEqual(before)
          },
        )

      async function oldSplit() {
        const { run: head, end: headCap } = capped([origin, right])
        const { run, end } = capped([
          [5, 0, 2],
          [8, 0, 2],
        ])
        end.metadata.automaticRunEndCapOwnerId = head.id
        const parts = { [run.id]: run, [end.id]: end }
        const v = await open([head, headCap, ...Object.values(linkedPortFixture(parts))])
        return { v, head, headCap, run, end }
      }

      test('old split transfers the linked cap when the tail splits again', async () => {
        const { v, run, end } = await oldSplit()
        await v.click([6, 2])
        await v.click([6, 4])
        const owner = nodes()[end.id]!.metadata.automaticRunEndCapOwnerId as AnyNodeId
        expect(owner).not.toBe(run.id)
        expect(saved(nodes()[owner])).toMatchObject({
          path: saved([
            [6 + trim, 0, 2],
            [8, 0, 2],
          ]),
        })
        expect(nodes()[end.id]).toMatchObject({ links: [{ target: owner, targetPort: 'end' }] })
      })

      test('old split keeps the linked cap if a peer deletes the head', async () => {
        const { head, run, end } = await oldSplit()
        await act(async () => {
          useScene.getState().deleteNode(head.id)
        })
        expect(nodes()[end.id]).toMatchObject({ links: [{ target: run.id, targetPort: 'end' }] })
      })

      test('old split keeps its far cap when the head splits again', async () => {
        const { v, head, headCap, run, end } = await oldSplit()
        const before = structuredClone(nodes())
        await v.click([2, 2])
        await v.click([2, 4])
        expect(steps()).toBe(1)
        // Both caps named the head. The far one is joined to another run and stays as it is.
        const tail = nodes()[headCap.id]!.metadata.automaticRunEndCapOwnerId as AnyNodeId
        expect(tail).not.toBe(head.id)
        expect(nodes()[headCap.id]).toMatchObject({ links: [{ target: tail, targetPort: 'end' }] })
        expect(nodes()[end.id]).toEqual(before[end.id]!)
        expect(nodes()[end.id]).toMatchObject({ links: [{ target: run.id, targetPort: 'end' }] })
        await v.key('Escape')
        await v.click([8, 2])
        await v.click([10, 2])
        expect(nodes()[end.id]).toBeUndefined()
        await v.key('z', { metaKey: true, code: 'KeyZ' })
        await v.key('z', { metaKey: true, code: 'KeyZ' })
        expect(nodes()).toEqual(before)
      })

      test('a run takes its caps along when its system changed and the joints are gone', async () => {
        await open()
        const { run, end } = capped([origin, right])
        await act(async () => {
          useScene.getState().createNodes([run, end].map((node) => ({ node, parentId: level.id })))
          useScene.getState().updateNode(run.id, { system: pipe ? 'vent' : 'return' } as never)
        })
        expect(nodes()[end.id]).toMatchObject({ links: [] })
        await act(async () => useScene.getState().deleteNode(run.id))
        expect(nodes()[end.id]).toBeUndefined()
      })

      test('unchanged preview survives a render with equivalent settings', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.move([2, 2])
        const ports = spyOn(nodeRegistry.get(kind)!, 'ports')
        try {
          await act(async () => {
            const { toolDefaults } = useEditor.getState()
            useEditor.setState({
              toolDefaults: { ...toolDefaults, [kind]: { ...toolDefaults[kind] } },
            })
          })
          expect(ports).not.toHaveBeenCalled()
          await v.key('h')
          expect(ports).toHaveBeenCalled()
        } finally {
          ports.mockRestore()
        }
      })

      if (!pipe)
        test('a vanished end port refuses Enter and leaves the start ready to retry', async () => {
          const target = main(center, right)
          const v = await open([target])
          await v.click([0, 2])
          await v.move([2, 2])
          await act(async () => {
            useScene.getState().deleteNode(target.id)
          })
          const afterDelete = steps()
          await v.key('Enter')
          next(origin)
          v.graph([])
          expect(steps()).toBe(afterDelete)
          await v.click([2, 2])
          v.graph(straight(), both)
        })

      test('a side tap preserves the tail hangers and transfers the existing far cap', async () => {
        const v = await open()
        await v.key('h')
        await v.click([0, 2])
        await v.click([4, 2])
        v.graph(straight(origin, right, { autoHangers: true }), both)
        await v.key('h')
        await v.key('Escape')
        await v.click([2, 2])
        next(center)
        await v.click([2, 4])
        next(far)
        const head = batch(
          [leg('a', origin, [2 - trim, 0, 2], { autoHangers: true })],
          [
            cap('a', 'start', [-depth, 0, 2], xStart),
            { ...cap('a', 'end', [4 + depth, 0, 2], xEnd), owner: 'tail' },
          ],
        )
        const tail = leg('tail', [2 + trim, 0, 2], right, { autoHangers: true })
        v.graph(
          [...head, tee(), ...batch([tail, branch()], [branchCap()])],
          [
            capLink('a', 'start'),
            ['a', 'end', 'hub', 'inlet'],
            ['hub', 'outlet', 'tail', 'start'],
            ['tail', 'end', 'aend', 'inlet'],
            ['hub', 'branch', 'branch', 'start'],
            capLink('branch', 'end'),
          ],
        )
        expect(steps()).toBe(2)
      })

      for (const restart of [false, true])
        test(
          restart
            ? 'restarting at a capped port and turning into a tee ends the run'
            : 'joining the side ends the run and a fresh start leaves the tee connected',
          async () => {
            const trunk = main()
            const v = await open([trunk])
            let capped: ReturnType<typeof nodes> | undefined
            if (restart) {
              await v.click([0, 0])
              await v.click([2, 0])
              next(near)
              capped = v.graph([{ role: 'main', node: trunk }, ...straight(zero, near)], both)
              await v.key('Escape')
            }
            await v.click([2, 0])
            next(near)
            if (capped) expect(nodes()).toEqual(capped)
            await v.click([2, 2])
            const z = 2 - trim
            next(null)
            const { head, tail, junction, links } = split(trunk)
            const first = restart
              ? [
                  ...batch(
                    [leg('a', zero, [2 - trim, 0, 0])],
                    [cap('a', 'start', [-depth, 0, 0], xStart)],
                  ),
                  bend('elbow', near),
                ]
              : []
            const approach = (end: number) => [
              head,
              ...first,
              junction,
              ...batch(
                [tail, leg('approach', [2, 0, restart ? trim : 0], [2, 0, end])],
                restart ? [] : [approachCap()],
              ),
            ]
            const common: Joint[] = [...links]
            if (restart)
              common.push(
                capLink('a', 'start'),
                ['a', 'end', 'elbow', 'inlet'],
                ['elbow', 'outlet', 'approach', 'start'],
              )
            else common.push(capLink('approach', 'start'))
            const joined = v.graph(approach(z), [...common, ['hub', 'branch', 'approach', 'end']])
            next(null)
            expect(nodes()).toEqual(joined)
            await v.click([5, 2])
            next([5, 0, 2])
            expect(nodes()).toEqual(joined)
            expect(steps()).toBe(restart ? 2 : 1)
            await v.key('v')
            await v.click([5, 2])
            next([5, 3, 2])
            v.graph(
              [
                ...approach(z),
                ...batch(
                  [leg('riser', [5, 0, 2], [5, 3, 2])],
                  [
                    cap('riser', 'start', [5, -depth, 2], yStart),
                    cap('riser', 'end', [5, 3 + depth, 2], yEnd),
                  ],
                ),
              ],
              [
                ...common,
                ['hub', 'branch', 'approach', 'end'],
                capLink('riser', 'start'),
                capLink('riser', 'end'),
              ],
            )
            expect(steps()).toBe(restart ? 3 : 2)
            await v.key('z', { metaKey: true, code: 'KeyZ' })
            expect(nodes()).toEqual(joined)
            if (capped) {
              await v.key('z', { metaKey: true, code: 'KeyZ' })
              expect(nodes()).toEqual(capped)
            }
          },
        )

      test('a clear crossing splits both runs and links all four collars', async () => {
        const trunk = main()
        const v = await open([trunk])
        await v.click([2, 0])
        await v.click([2, 4])
        const { head, tail, junction, links } = split(trunk, true)
        next(far)
        v.graph(
          [
            head,
            junction,
            ...batch(
              [tail, leg('approach', near, [2, 0, 2 - trim]), branch()],
              [approachCap(), branchCap()],
            ),
          ],
          [
            ...links,
            capLink('approach', 'start'),
            ['approach', 'end', 'hub', 'branch2'],
            ['hub', 'branch', 'branch', 'start'],
            capLink('branch', 'end'),
          ],
        )
        expect(steps()).toBe(1)
      })

      for (const tight of [true, false])
        test(
          tight
            ? 'no clearance refuses the whole crossing, retrying with crossing disabled works'
            : 'cross without joining keeps the trunk intact',
          async () => {
            const trunk = tight ? main([1.9, 0, 2], [2.1, 0, 2]) : main()
            const v = await open([trunk])
            const existing = { role: 'main', node: trunk }
            await v.click([2, 0])
            if (tight) {
              for (let attempt = 0; attempt < 2; attempt++) {
                await v.click([2, 4])
                next(near)
                v.graph([existing])
                expect(steps()).toBe(0)
              }
            }
            await panel({ crossingMode: 'cross' })
            await v.click([2, 4])
            next(far)
            v.graph(
              [
                existing,
                ...batch(
                  [leg('a', near, far)],
                  [
                    cap('a', 'start', [2, 0, -depth], zStart),
                    cap('a', 'end', [2, 0, 4 + depth], zEnd),
                  ],
                ),
              ],
              both,
            )
            expect(steps()).toBe(1)
          },
        )

      for (const adapt of [false, true])
        test(
          adapt
            ? 'changing diameter after a port start inserts a reducer'
            : 'starting on an endpoint inherits system and size',
          async () => {
            const source = pipe
              ? adapt
                ? PipeFittingNode.parse({
                    parentId: level.id,
                    fittingType: 'coupling',
                    position: [1.93, 0, 2],
                  })
                : PipeSegmentNode.parse({
                    parentId: level.id,
                    path: [origin, center],
                    diameter: 0.0762,
                    pipeMaterial: 'abs',
                    system: 'vent',
                  })
              : DuctSegmentNode.parse({
                  parentId: level.id,
                  path: [origin, center],
                  shape: 'round',
                  diameter: 0.2032,
                  system: 'return',
                  ductMaterial: 'spiral',
                })
            const v = await open([source])
            await v.click([2, 2])
            next(center)
            if (adapt) await panel({ diameter: pipe ? '3' : '6' })
            await v.click([4, 2])
            next(right)
            const diameter = pipe ? 0.0762 : adapt ? 0.1524 : 0.2032
            const profile = pipe
              ? { system: adapt ? 'waste' : 'vent', pipeMaterial: adapt ? 'pvc' : 'abs' }
              : { system: 'return', shape: 'round' }
            const run = leg('a', adapt ? [pipe ? 2.16764 : 2.508, 0, 2] : center, right, {
              ...profile,
              diameter,
              name: pipe ? (adapt ? 'Drain' : 'Vent') : 'Duct run',
            })
            const end = cap('a', 'end', [pipe ? 4.08382 : 4.025, 0, 2], zero, {
              ...profile,
              shape2: 'round',
              diameter,
              diameter2: diameter,
            })
            const parts: Part[] = [{ role: 'source', node: source }]
            const links: Joint[] = [capLink('a', 'end')]
            if (adapt) {
              parts.push(
                pipe
                  ? fit('reducer', 'reducer', undefined, [2.08382, 0, 2], zero, {
                      diameter2: 0.0762,
                    })
                  : fit('reducer', 'reducer', 'Reducer', [2.254, 0, 2], [-pi, 0, 0], {
                      ...profile,
                      shape2: 'round',
                      inletShape: 'round',
                      outletShape: 'round',
                      diameter: 0.2032,
                      diameter2: 0.1524,
                    }),
              )
              links.push(
                ['source', pipe ? 'outlet' : 'end', 'reducer', 'inlet'],
                ['reducer', 'outlet', 'a', 'start'],
              )
            } else links.push(['source', 'end', 'a', 'start'])
            v.graph([...parts, ...batch([run], [end])], links)
          },
        )

      test(
        pane === 'canvas'
          ? 'wall face stores the side, UVs and section offset'
          : 'drawing along the wall edge in plan stays on the floor',
        async () => {
          const wall = WallNode.parse({
            parentId: level.id,
            start: [-1, 0],
            end: [5, 0],
            thickness: 0.2,
            height: 3,
          })
          const v = await open([wall], 'surface')
          // The canvas grid raycasts mounted meshes. This box spans the exact wall extents.
          const mesh = new Mesh(new BoxGeometry(6, 3, 0.2), new MeshBasicMaterial())
          mesh.position.set(2, 1.5, 0)
          mesh.updateMatrixWorld()
          sceneRegistry.nodes.set(wall.id, mesh)
          try {
            const plan = pane === 'plan'
            const offset = pipe ? 0.0254 : 0.1878
            const from: Point = plan ? [0, floor, 0.1] : [2, 1, 0.1 + offset]
            const to: Point = plan ? [4, floor, 0.1] : [3.9, 1, 0.1 + offset]
            await v.click(plan ? [0, 0.1] : [2, 0])
            next(from)
            await v.click(plan ? [4, 0.1] : [4, 0])
            next(to)
            const fields = plan
              ? {}
              : {
                  wallAttachment: {
                    wallId: wall.id,
                    side: 'front',
                    startUV: [3, 1],
                    endUV: [4.9, 1],
                    offset,
                  },
                }
            v.graph([{ role: 'wall', node: wall }, ...straight(from, to, fields)], both)
          } finally {
            sceneRegistry.nodes.delete(wall.id)
            mesh.geometry.dispose()
            mesh.material.dispose()
          }
        },
      )

      test('a bend must be seen from the live endpoint before trimming a peer’s shorter path', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        v.graph(straight(), both)
        await v.move([2, 4])
        await v.send('pointerdown', [2, 4], { buttons: 1 })
        await act(async () => {
          useScene
            .getState()
            .updateNode(v.ids.get('a')!, { name: 'Moved', path: [origin, [1, 0, 2]] })
        })
        const changed = straight().map((part) =>
          part.role === 'a' ? leg('a', origin, [1, 0, 2], { name: 'Moved' }) : part,
        )
        v.graph(changed, both)
        // No move between the peer edit and acceptance. Show the new start before writing.
        await v.send('pointerup', [2, 4])
        await v.send('click', [2, 4], { detail: 1 })
        await frame()
        next([1, 0, 2])
        v.graph(changed, both)
        await v.click([1, 4])
        next([1, 0, 4])
        v.graph(
          [
            ...batch(
              [leg('a', origin, [1 - trim, 0, 2], { name: 'Moved' })],
              [cap('a', 'start', [-depth, 0, 2], xStart)],
            ),
            bend('turn', [1, 0, 2]),
            ...batch(
              [leg('b', [1, 0, 2 + trim], [1, 0, 4])],
              [cap('b', 'end', [1, 0, 4 + depth], zEnd)],
            ),
          ],
          [...corner(0).links, capLink('b', 'end')],
        )
      })

      test('deleting the first leg clears its start and a fresh run has both caps', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.click([2, 2])
        v.graph(straight(), both)
        await v.move([4, 2])
        await act(async () => {
          useScene.getState().deleteNode(v.ids.get('a')!)
        })
        v.graph([])
        next(null)
        await v.click([4, 2])
        next(right)
        v.graph([])
        await v.click([6, 2])
        next([6, 0, 2])
        v.graph(
          batch(
            [leg('b', right, [6, 0, 2])],
            [
              cap('b', 'start', [4 - depth, 0, 2], xStart),
              cap('b', 'end', [6 + depth, 0, 2], xEnd),
            ],
          ),
          [capLink('b', 'start'), capLink('b', 'end')],
        )
      })

      test('R, T and C keep the start and profile, F switches to the item catalog', async () => {
        const v = await open()
        await v.click([0, 2])
        for (const k of ['r', 't', 'c']) {
          await v.key(k)
          next(origin)
          v.graph([])
        }
        await v.click([2, 2])
        next(center)
        const placed = v.graph(straight(), both)
        await v.key('f')
        expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'item' })
        expect(anchors()).toEqual([])
        expect(useViewer.getState().selection.selectedIds).toEqual([])
        expect(nodes()).toEqual(placed)
      })

      test('Q changes system or shape, brackets step the size, H enables hangers', async () => {
        const v = await open()
        await v.click([0, 2])
        for (const key of ['q', ']', '[', ']', 'h']) await v.key(key)
        v.graph([])
        await v.click([2, 2])
        next(center)
        const profile = pipe
          ? { name: 'Vent', system: 'vent', diameter: 0.0762 }
          : { name: 'Duct run', shape: 'oval', diameter: 0.1778 }
        const ends = pipe
          ? { system: 'vent', diameter: 0.0762, diameter2: 0.0762 }
          : { shape: 'oval', shape2: 'oval', diameter: 0.2841118, diameter2: 0.2841118 }
        v.graph(
          straight(origin, center, { ...profile, autoHangers: true }, ends, pipe ? 0.08382 : depth),
          both,
        )
      })

      test('panel profile and material with exact inch sizes and automatic hangers', async () => {
        const v = await open()
        await v.click([0, 2])
        await v.move([2, 2])
        await panel(
          pipe
            ? { system: 'vent', diameter: '3', pipeMaterial: 'cast-iron' }
            : { preset: 'return', width: '16', height: '9' },
        )
        await v.key('h')
        await v.key('Enter')
        next(center)
        const profile = pipe
          ? { system: 'vent', pipeMaterial: 'cast-iron', diameter: 0.0762 }
          : { system: 'return', ductMaterial: 'sheet-metal', width: 0.4064, height: 0.2286 }
        const ends = pipe
          ? { ...profile, diameter2: 0.0762 }
          : { ...profile, width2: 0.4064, height2: 0.2286, diameter: 0.34393, diameter2: 0.34393 }
        v.graph(
          straight(
            origin,
            center,
            { ...profile, name: pipe ? 'Vent' : 'Trunk', autoHangers: true },
            ends,
            pipe ? 0.08382 : depth,
          ),
          both,
        )
      })

      if (!pipe) {
        test('changing a round return to rectangular ductboard adds a transition', async () => {
          const source = DuctSegmentNode.parse({
            parentId: level.id,
            path: [origin, center],
            shape: 'round',
            diameter: 0.2032,
            system: 'return',
          })
          const v = await open([source])
          await v.click([2, 2])
          await panel({ shape: 'rect', ductMaterial: 'duct-board', system: 'return' })
          await v.click([4, 2])
          next(right)
          const profile = { system: 'return', ductMaterial: 'duct-board' }
          v.graph(
            [
              { role: 'source', node: source },
              fit('adapter', 'transition', 'Transition', [2.254, 0, 2], [-pi, 0, 0], {
                system: 'return',
                shape: 'round',
                inletShape: 'round',
                outletShape: 'rect',
                diameter: 0.2032,
              }),
              cap('a', 'end', [4 + depth, 0, 2], xEnd, profile),
              leg('a', [2.508, 0, 2], right, { ...profile, diameter: 0.2032 }),
            ],
            [
              ['source', 'end', 'adapter', 'inlet'],
              ['adapter', 'outlet', 'a', 'start'],
              capLink('a', 'end'),
            ],
          )
        })
      }
      if (pipe) {
        test('a level target refuses the chosen grade until the fall is cleared', async () => {
          const source = PipeSegmentNode.parse({
            parentId: level.id,
            path: [
              [2, 0.0254, 2],
              [4, 0.0254, 2],
            ],
          })
          const v = await open([source], 'surface')
          await v.click([0, 2])
          await v.key('s')
          await v.click([2, 2])
          const target = { role: 'source', node: source }
          v.graph([target])
          next([0, floor, 2])
          expect(steps()).toBe(0)
          await panel({ fall: 'level' })
          await v.click([2, 2])
          next([2, floor, 2])
          v.graph(
            [
              target,
              leg('a', [0, floor, 2], [2, floor, 2]),
              cap('a', 'start', [-depth, floor, 2], xStart),
            ],
            [capLink('a', 'start'), ['a', 'end', 'source', 'start']],
          )
        })
        test('S drops a waste run at the default grade', async () => {
          const v = await open()
          await v.key('s')
          await v.click([0, 2])
          await v.click([2, 2])
          const to: Point = [2, -1 / 24, 2]
          next(to)
          v.graph(
            batch(
              [leg('a', origin, to)],
              [
                cap('a', 'start', [-0.0699848, 0.001458, 2], [0, 0, 3.1207623]),
                cap('a', 'end', [2.0699848, -0.0431247, 2], [0, 0, -0.0208303]),
              ],
            ),
            both,
          )
        })
        test('reverse two percent grade, ABS and start elevation from the panel', async () => {
          const v = await open()
          await panel({
            fall: 'sloped',
            gradePercent: '2',
            flowDirection: 'reverse',
            elevation: '1',
            pipeMaterial: 'abs',
          })
          await v.click([2, 2])
          await v.click([pane === 'plan' ? 4 : 2 + 40 / 19, 2])
          const to: Point = [4, 1.04, 2]
          next(to)
          const abs = { pipeMaterial: 'abs' }
          v.graph(
            batch(
              [leg('a', [2, 1, 2], to, abs)],
              [
                cap('a', 'start', [1.930014, 0.9986003, 2], [0, 0, -3.1215953], abs),
                cap('a', 'end', [4.069986, 1.0413997, 2], [0, 0, 0.0199973], abs),
              ],
            ),
            both,
          )
        })
        test('a graded endpoint passes its fall to the next pipe', async () => {
          const source = PipeSegmentNode.parse({ parentId: level.id, path: [[0, 0.04, 2], center] })
          const v = await open([source])
          await v.click([2, 2])
          await v.click([4, 2])
          const to: Point = [4, -0.04, 2]
          next(to)
          v.graph(
            [
              { role: 'source', node: source },
              leg('a', center, to),
              cap('a', 'end', [4.069986, -0.0413997, 2], [0, 0, -0.0199973]),
            ],
            [['source', 'end', 'a', 'start'], capLink('a', 'end')],
          )
        })
      }

      for (const loss of ['second finger', 'blur', 'pointercancel', 'lostpointercapture']) {
        test(`${loss} during the next press writes nothing and leaves the first anchor live`, async () => {
          const v = await open()
          await v.click([0, 2])
          const first = { pointerType: 'touch', isPrimary: true, pointerId: 1, buttons: 1 }
          await v.send('pointerdown', [1, 2], first)
          if (loss === 'second finger') {
            const second = { ...first, isPrimary: false, pointerId: 2 }
            await v.send('pointerdown', [2, 4], second)
            await v.send('pointerup', [2, 4], { ...second, buttons: 0 })
          } else if (loss === 'blur') {
            await act(async () => {
              const dom = view!.plan?.dom
              if (dom) dom.dispatchEvent(new dom.Event('blur'))
              else window.dispatchEvent(new Event('blur'))
            })
          } else await v.send(loss, [1, 2], first)
          // The fake canvas only forwards events whose names start with "pointer".
          if (loss === 'lostpointercapture' && pane === 'canvas') {
            const Kind = view!.plan?.dom.Event ?? Event
            await act(async () => {
              window.dispatchEvent(Object.assign(new Kind(loss), first))
            })
          }
          if (loss !== 'pointercancel') await v.send('pointerup', [1, 2], { ...first, buttons: 0 })
          v.graph([])
          next(origin)
          expect(steps()).toBe(0)
          await v.send('click', [1, 2], { ...first, buttons: 0 })
          await frame()
          v.graph([])
          next(origin)
          await v.click([2, 2])
          next(center)
          v.graph(straight(), both)
          expect(steps()).toBe(1)
        })
      }

      if (layout === 'split')
        test('switching panes between clicks continues once at the same joint', async () => {
          const v = await open()
          const other = view![pane === 'canvas' ? 'plan' : 'canvas']!.event
          await v.click([0, 2])
          await v.click([2, 2], {}, other)
          next(center)
          v.graph(straight(), both)
          await v.click([2, 4])
          next(far)
          const { first, second, end, links } = corner(0)
          v.graph([...first, ...batch([second], [end])], [...links, capLink('b', 'end')])
          expect(steps()).toBe(2)
        })
    })
  }
