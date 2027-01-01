import { expect } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as P from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { compileGeometryScript } from '@pascal-app/geometry-script'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

export type Entry = {
  type: number
  predefinedType?: string
  triangles: number
  min: number[]
  max: number[]
  /** Every triangle as it lies in plan: three x, z pairs. */
  plan: number[][]
}
/** web-ifc world bounds, triangle count, class and predefined type of every tagged product mesh. */
export async function inspectIfcMeshesByTag(ifc: string) {
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  const byTag = new Map<string, Entry>()
  try {
    api.StreamAllMeshes(model, (mesh) => {
      const line = api.GetLine(model, mesh.expressID)
      const tag = line.Tag?.value as string | undefined
      if (!tag) return
      const entry = byTag.get(tag) ?? {
        type: line.type,
        predefinedType: line.PredefinedType?.value,
        triangles: 0,
        plan: [],
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      }
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i)
        const m = placed.flatTransformation
        const g = api.GetGeometry(model, placed.geometryExpressID)
        entry.triangles += g.GetIndexDataSize() / 3
        const verts = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        const indices = api.GetIndexArray(g.GetIndexData(), g.GetIndexDataSize())
        for (let j = 0; j < indices.length; j += 3)
          entry.plan.push(
            [0, 1, 2].flatMap((k) => {
              const at = indices[j + k]! * 6
              return [0, 2].map(
                (axis) =>
                  m[axis]! * verts[at]! +
                  m[axis + 4]! * verts[at + 1]! +
                  m[axis + 8]! * verts[at + 2]! +
                  m[axis + 12]!,
              )
            }),
          )
        for (let j = 0; j < verts.length; j += 6) {
          const [vx, vy, vz] = [verts[j]!, verts[j + 1]!, verts[j + 2]!]
          for (let axis = 0; axis < 3; axis++) {
            const v = m[axis]! * vx + m[axis + 4]! * vy + m[axis + 8]! * vz + m[axis + 12]!
            entry.min[axis] = Math.min(entry.min[axis]!, v)
            entry.max[axis] = Math.max(entry.max[axis]!, v)
          }
        }
        g.delete()
      }
      byTag.set(tag, entry)
    })
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
  return byTag
}

export type Script = Awaited<ReturnType<typeof compileGeometryScript>>
export type Vec3 = [number, number, number]
export type Nodes = Record<string, P.AnyNode>
export type Schema<T> = { parse: (value: unknown) => T }
export const record = (list: P.AnyNode[]): Nodes => Object.fromEntries(list.map((n) => [n.id, n]))
export const rect = (x0: number, z0: number, x1: number, z1: number) =>
  [x0, x1, x1, x0].map((x, k): [number, number] => [x, k < 2 ? z0 : z1])
export const span = (e: Entry, axis: number) => e.max[axis]! - e.min[axis]!
const cross = (ax: number, az: number, bx: number, bz: number) => ax * bz - az * bx
/** The area a surface covers in plan; a solid counts twice, its top and its underside. */
export const planArea = (e: Entry) =>
  e.plan.reduce(
    (sum, [ax, az, bx, bz, cx, cz]) =>
      sum + Math.abs(cross(bx! - ax!, bz! - az!, cx! - ax!, cz! - az!)) / 2,
    0,
  )
/** Whether any of its triangles lies over or under a place. */
export const planCovers = (e: Entry, [x, z]: readonly [number, number]) =>
  e.plan.some(([ax, az, bx, bz, cx, cz]) => {
    const sides = [
      cross(bx! - ax!, bz! - az!, x - ax!, z - az!),
      cross(cx! - bx!, cz! - bz!, x - bx!, z - bz!),
      cross(ax! - cx!, az! - cz!, x - cx!, z - cz!),
    ]
    const area = Math.abs(sides[0]! + sides[1]! + sides[2]!)
    return area > 1e-9 && (sides.every((side) => side >= 0) || sides.every((side) => side <= 0))
  })
export const mid = (e: Entry, axis: number) => (e.min[axis]! + e.max[axis]!) / 2
export function close(actual: number[], expected: number[], digits = 2) {
  for (const [i, v] of expected.entries()) expect(actual[i]!).toBeCloseTo(v, digits)
}
export const xy = (e: Entry) => [e.min[0]!, e.min[1]!, e.max[0]!, e.max[1]!]
export const asset = (...dimensions: Vec3) => ({
  id: 'a',
  name: 'A',
  category: 'fixture',
  thumbnail: '',
  src: 'https://example.com/a.glb',
  dimensions,
})
export const box = (w: number, h: number, d: number, x = 0, y = 0, z = 0) =>
  `(()=>{const m=new THREE.Mesh(new THREE.BoxGeometry(${w},${h},${d}),new THREE.MeshStandardMaterial());m.position.set(${x},${y},${z});return m})()`
export const script = (body: string) =>
  compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){${body}}`,
  })
export const group = (...meshes: string[]) =>
  script(`const g=new THREE.Group();g.add(${meshes.join(',')});return g`)

/** Builds a scene: `at` parses a child of `parent` and registers it in the parent's children. */
export function scene() {
  const nodes: P.AnyNode[] = []
  const add = <T extends P.AnyNode>(node: T): T => {
    const parent = nodes.find((n) => n.id === node.parentId) as { children?: string[] } | undefined
    if (parent) parent.children = [...(parent.children ?? []), node.id]
    nodes.push(node)
    return node
  }
  const root = <T extends P.AnyNode>(schema: Schema<T>, props: object = {}) =>
    add(schema.parse(props))
  const at = <T extends P.AnyNode>(parent: P.AnyNode, schema: Schema<T>, props: object = {}) =>
    add(schema.parse({ parentId: parent.id, ...props }))
  const wall = (level: P.AnyNode, start: number[], end: number[], extra = {}) =>
    at(level, P.WallNode, { start, end, thickness: 0.2, height: 3, ...extra })
  const roof = (level: P.AnyNode, props: object = {}) => {
    const shell = at(level, P.RoofNode, { position: [0, 3, 0] })
    const segment = at(shell, P.RoofSegmentNode, { width: 8, depth: 6, ...props })
    return { segment, on: { roofSegmentId: segment.id } }
  }
  return { nodes, add, root, at, wall, roof }
}
export type Scene = ReturnType<typeof scene>

/** Headless export with built-in builders (and compiled scripts); web-ifc world bounds by tag. */
export async function exportNodes(nodes: Nodes, scripts: Script[] = []) {
  const geometry = new Map(scripts.map((s) => [s.sha256, s.geometry!]))
  const buildGeometry = createBuiltinGeometryBuilder(nodes, geometry)
  const result = buildIfcExport({ nodes: nodes as never, buildGeometry })
  return { result, byTag: await inspectIfcMeshesByTag(result.ifc) }
}

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
export const MIRROR_X = new Float64Array([-1, ...IDENTITY.slice(1)])
export const TETRA = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]
export const FACES = new Uint16Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3])
export const TRI = [0, 0, 0, 1, 0, 0, 0, 1, 0]
export type Slot = PlainGeometryResult['materialSlots'][number]
export type Part = Partial<PlainGeometryResult['parts'][number]>
export const part = (positions: number[], extra: Part = {}) => ({
  partId: `${positions.length}${extra.parentId ?? ''}${extra.materialSlot ?? ''}`,
  materialSlot: 'body',
  positions: new Float32Array(positions),
  normals: new Float32Array(positions.length),
  bounds: [0, 0, 0, 1, 1, 1] as PlainGeometryResult['bounds'],
  ...extra,
})
export const plain = (parts: Part[], slots: Slot[] = [{ slotId: 'body' }], groups?: unknown) =>
  ({
    ...{ detail: 'high', depsVersion: '1', geometryHash: JSON.stringify(slots) + parts.length },
    ...{ bounds: [0, 0, 0, 1, 1, 1], materialSlots: slots, parts, groups },
  }) as PlainGeometryResult
/** Signed volume of every IFCTRIANGULATEDFACESET, parsed from the STEP text. */
export function signedVolumes(ifc: string) {
  const points = new Map<string, number[][]>()
  for (const [, id, list] of ifc.matchAll(/#(\d+)=IFCCARTESIANPOINTLIST3D\(\((.+)\)\);/g))
    points.set(
      id!,
      [...list!.matchAll(/\(([^,]+),([^,]+),([^)]+)\)/g)].map((m) => m.slice(1).map(Number)),
    )
  return [...ifc.matchAll(/IFCTRIANGULATEDFACESET\(#(\d+),\$,\$,\(([^;]+)\),/g)].map(
    ([, id, faces]) => {
      let volume = 0
      for (const tri of faces!.matchAll(/\((\d+),(\d+),(\d+)\)/g)) {
        const [a, b, c] = tri.slice(1).map((n) => points.get(id!)![Number(n) - 1]!) as number[][]
        volume += a![0]! * (b![1]! * c![2]! - b![2]! * c![1]!)
        volume +=
          a![1]! * (b![2]! * c![0]! - b![0]! * c![2]!) +
          a![2]! * (b![0]! * c![1]! - b![1]! * c![0]!)
      }
      return volume / 6
    },
  )
}
