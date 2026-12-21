import type { AnyNode } from '../schema/types'

type Vec3 = [number, number, number]
type Pose = { position: Vec3; rotation: number }
type Surface = AnyNode & { position: Vec3; rotation: Vec3 }
type SurfaceLike = {
  id: string
  type?: unknown
  parentId?: string | null
  visible?: boolean
  position?: Vec3
  rotation?: number | Vec3
  shape?: string
  outline?: [number, number][]
  width?: number
  depth?: number
  thickness?: number
  elevation?: number
  slopePercent?: number
  drainDirection?: string
}
type Stair = AnyNode &
  Pose & {
    destinationSurfaceId?: string
    stairType: string
    children: string[]
    totalRise?: number
    stepCount: number
  }

// External plugins intersect AnyNode with their own fields before passing it to helpers.
export const pluginSurface = (surface: Surface): SurfaceLike => surface
export const pluginReparent = (stair: Stair, parentId: string): Stair => ({
  ...stair,
  parentId,
})
