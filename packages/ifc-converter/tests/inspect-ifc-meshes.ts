import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as WebIFC from 'web-ifc'

export async function inspectIfcMeshesByTag(ifc: string) {
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  const byTag = new Map<
    string,
    {
      type: number
      predefinedType?: string
      triangles: number
      min: [number, number, number]
      max: [number, number, number]
    }
  >()
  try {
    api.StreamAllMeshes(model, (mesh) => {
      const line = api.GetLine(model, mesh.expressID)
      const tag = line.Tag?.value as string | undefined
      if (!tag) return
      const entry = byTag.get(tag) ?? {
        type: line.type,
        predefinedType: line.PredefinedType?.value,
        triangles: 0,
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      }
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i)
        const m = placed.flatTransformation
        const g = api.GetGeometry(model, placed.geometryExpressID)
        entry.triangles += g.GetIndexDataSize() / 3
        const verts = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        for (let j = 0; j < verts.length; j += 6) {
          const vx = verts[j]!,
            vy = verts[j + 1]!,
            vz = verts[j + 2]!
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
