import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  linkPorts,
  linksOf,
  matchingPortLinks,
  nodeRegistry,
  resolveConnectivityUpdates,
  setPortLink,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { carried, type Held, level } from './carried'
import { installMountedScene } from './harness'
import { planHandleDrag } from './plan-handle-drag'

installMountedScene()

type Point = [number, number, number]
type Nodes = Record<string, AnyNode>
type Update = { id: AnyNodeId; data: Partial<AnyNode> }
const make = (kind: string, id: string, data: object) =>
  nodeRegistry.get(kind)!.schema.parse({
    ...nodeRegistry.get(kind)!.defaults(),
    id: `${kind}_${id}`,
    parentId: level.id,
    ...data,
  }) as AnyNode

/** Ten in a row beside the slab, each joined to the next: ducts with a coupling between, and a register at the end. */
function row() {
  const nodes: Nodes = {}
  let at: Point = [20, 2.4, 0]
  let last: { id: string; port: string } | null = null
  for (let i = 0; i < 10; i++) {
    let node: AnyNode
    if (i === 9) {
      const loose = make('duct-terminal', `r${i}`, { position: [0, 0, 0] }) as Held
      const [collar] = linkPorts(loose)!
      node = { ...loose, position: at.map((v, k) => v - collar!.position[k]!) as Point }
    } else if (i % 2) {
      const loose = make('duct-fitting', `f${i}`, { fittingType: 'coupling' }) as Held
      const [inlet] = linkPorts(loose)!
      node = { ...loose, position: at.map((v, k) => v - inlet!.position[k]!) as Point }
    } else {
      const to: Point = [at[0] + 1, at[1], at[2]]
      node = make('duct-segment', `d${i}`, { path: [at, to], system: 'supply' })
    }
    nodes[node.id] = node
    const [from, to] = linkPorts(node)!
    if (last)
      for (const { id, data } of setPortLink(
        (id) => nodes[id],
        last.id,
        last.port,
        node.id,
        from!.id,
        'linked',
      ))
        nodes[id] = { ...nodes[id], ...data } as AnyNode
    last = { id: node.id, port: (to ?? from!).id }
    at = [...(to ?? from!).position] as Point
  }
  return Object.values(nodes)
}

const portOf = (nodes: Nodes, id: string, port: string) =>
  nodes[id] && linkPorts(nodes[id])?.find((entry) => entry.id === port)?.position
/** Every joint there is, once, after a look at whether both sides agree on it. */
function joints(nodes: Nodes) {
  const found = new Map<string, [string, string, string, string]>()
  for (const node of Object.values(nodes)) {
    const links = linksOf(node)
    expect(matchingPortLinks(node, (id) => nodes[id])).toEqual([...links])
    const ports = links.filter(({ mode }) => mode === 'linked').map(({ port }) => port)
    expect(new Set(ports).size).toBe(ports.length)
    for (const { port, target, targetPort, mode } of links)
      if (mode === 'linked' && node.id < target)
        found.set([node.id, port, target, targetPort].join(), [node.id, port, target, targetPort])
  }
  return found
}

test.each([1, 2, 3, 4, 5, 6])(
  'whatever is done to ten joined parts, a joint is kept until it is pulled apart (%d)',
  async (seed) => {
    let state = seed * 7919
    const random = () => {
      state = (state * 48271) % 2147483647
      return state / 2147483647
    }
    const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!
    const now = () => useScene.getState().nodes as Nodes
    const parts = () => Object.values(now()).filter((node) => linkPorts(node)?.length)

    const [first, ...others] = row()
    const idle = make('duct-terminal', 'idle', { position: [20, 0, 4] }) as Held
    await carried(idle, '3d', [{ at: [20, 0, 4] }], { others: [first!, ...others] })
    useEditor.getState().setSnappingMode('item', 'lines')
    useScene.temporal.getState().clear()
    expect(joints(now()).size).toBe(9)

    const write = (update: Update[]) => {
      const next = withPortPlacementLinks(now(), { update })
      useScene.getState().updateNodes(next.update)
    }
    const placed = (node: AnyNode, by: Point) =>
      ({
        ...node,
        ...('path' in node
          ? { path: (node.path as Point[]).map((p) => p.map((v, i) => v + by[i]!)) }
          : { position: (node as Held).position.map((v, i) => v + by[i]!) }),
      }) as AnyNode
    /** Onto a connection of another part, or somewhere. */
    const away = (node: AnyNode): Point => {
      const end = pick(linkPorts(pick(parts()))!).position
      const own = pick(linkPorts(node)!).position
      return random() < 0.5
        ? (end.map((v, i) => v - own[i]!) as Point)
        : [random() - 0.5, 0, random() - 0.5]
    }
    const actions = {
      move() {
        const node = pick(parts())
        const next = placed(node, away(node))
        const follow = resolveConnectivityUpdates(analyzePortConnectivity(node, now()), next)
        const { path, position } = next as unknown as { path?: Point[]; position?: Point }
        if (follow)
          write([...follow, { id: node.id, data: (path ? { path } : { position }) as never }])
      },
      copy() {
        const node = pick(parts())
        const id = `${node.type}_c${Math.floor(random() * 1e9)}`
        const twin = { ...placed(node, random() < 0.2 ? [0, 0, 0] : away(node)), id, links: [] }
        const made = withPortPlacementLinks(now(), {
          create: [{ node: twin as AnyNode, parentId: level.id as AnyNodeId }],
          update: [] as Update[],
        })
        useScene.getState().applyNodeChanges(made)
      },
      rename() {
        write([{ id: pick(parts()).id, data: { name: `Part ${random()}` } }])
      },
      drag() {
        const runs = parts().filter(({ type }) => type === 'duct-segment')
        const run = pick(runs) as AnyNode & { path: Point[] }
        const index = pick([0, run.path.length - 1])
        const [x, , z] = run.path[index]!
        const to = pick(linkPorts(pick(parts()))!).position
        const drag = planHandleDrag(run.id, `path.${index}`, [x, z])
        drag.move([to[0]!, to[2]!])
        drag.release()
      },
      undo() {
        useScene.temporal.getState().undo()
      },
    }
    let before = joints(now())
    for (let step = 0; step < 40; step++) {
      const name = pick(Object.keys(actions) as (keyof typeof actions)[])
      actions[name]()
      const after = joints(now())
      const apart = ([a, port, b, other]: [string, string, string, string]) => {
        const [from, to] = [portOf(now(), a, port)!, portOf(now(), b, other)!]
        return Math.hypot(...from.map((v, i) => v - to[i]!)) > 1e-3
      }
      for (const [key, joint] of after)
        expect({ step, name, key, apart: apart(joint) }).toEqual({ step, name, key, apart: false })
      if (name !== 'undo')
        for (const [key, joint] of before)
          if (!after.has(key))
            expect({ step, name, key, apart: apart(joint) }).toEqual({
              step,
              name,
              key,
              apart: true,
            })
      before = after
    }
  },
  120_000,
)
