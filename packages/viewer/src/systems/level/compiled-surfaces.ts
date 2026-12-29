import { type CeilingNode, type SlabNode, sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Box3, type BufferGeometry, type Material, Matrix4 } from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { SCENE_LAYER } from '../../lib/layers'
import { CEILING_CAP_MESH } from '../ceiling/ceiling-recipe'
import { visibleMaterialsOf } from '../wall/wall-presentation'

/** One part of a compiled node, with all it may be drawn with now. */
export type CompiledSurface = {
  geometry: BufferGeometry
  matrix: Matrix4
  part: PlainMeshPart
  slotId: unknown
  materials: Material[]
}

/** The parts of a compiled node that reach the screen: a stand-in has no meshes of its own. */
export function compiledSurfaces(frame: CompilerStandIn): CompiledSurface[] {
  if (!frame.visible || !frame.layers.isEnabled(SCENE_LAYER)) return []
  const { compiler, nodeId } = frame
  const palette = visibleMaterialsOf.get(frame)
  const drawn = new Map<unknown, Material[]>()
  compiler.forEachSource(nodeId, ({ slotId, material }) => {
    const materials = drawn.get(slotId)
    if (materials) materials.push(material)
    else drawn.set(slotId, [material])
  })
  const surfaces: CompiledSurface[] = []
  compiler.forEachGeometry(nodeId, (geometry, matrix, part) => {
    const metadata = part.metadata ?? {}
    const slotId = 'slotId' in metadata ? metadata.slotId : part.materialSlot
    const shown =
      typeof metadata.paletteIndex === 'number' ? palette?.[metadata.paletteIndex] : undefined
    surfaces.push({
      geometry,
      matrix,
      part,
      slotId,
      materials: [...(drawn.get(slotId) ?? []), ...(shown ? [shown] : [])],
    })
  })
  return surfaces
}

/** The body of a compiled wall, without the trims and scripts in front of it. */
export const compiledWallBody = (frame: CompilerStandIn) =>
  compiledSurfaces(frame).filter(({ part }) => typeof part.metadata?.paletteIndex === 'number')

const expected = new Matrix4()
const bounds = new Box3()

/** Whether a part stands where its storey puts it, so not while it is moved or animated in. */
function inPlace({ matrix, part }: CompiledSurface, storey: Matrix4) {
  if (part.instanceMatrices) return true
  expected.copy(storey)
  if (part.localMatrix) expected.multiply(new Matrix4().fromArray(part.localMatrix))
  return expected.elements.every((n, i) => Math.abs(n - matrix.elements[i]!) < 1e-6)
}

/** Height, in its storey, of the solid underside of a compiled plate, when all of it is opaque. */
export function compiledPlane(
  plate: SlabNode | CeilingNode,
  frame: CompilerStandIn,
  isOpaque: (material: Material) => boolean,
): number | undefined {
  const storey = sceneRegistry.nodes.get(plate.parentId!)
  if (!storey) return
  const slab = plate.type === 'slab'
  const surfaces = compiledSurfaces(frame).filter(
    ({ part }) => slab || part.materialSlot === CEILING_CAP_MESH,
  )
  if (!surfaces.length || !surfaces.every(({ materials }) => materials.every(isOpaque))) return
  storey.updateWorldMatrix(true, false)
  if (slab)
    return surfaces.every((surface) => inPlace(surface, storey.matrixWorld))
      ? plate.elevation - plate.thickness
      : undefined
  bounds.makeEmpty()
  for (const { geometry, matrix } of surfaces)
    bounds.union(new Box3().copy(geometry.boundingBox!).applyMatrix4(matrix))
  return (bounds.min.y + bounds.max.y) / 2 - storey.matrixWorld.elements[13]!
}
