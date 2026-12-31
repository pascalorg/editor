import type { AnyNode, RoofCovering, RoofSegmentNode } from '@pascal-app/core'
import { type BufferGeometry, type Material, Mesh } from 'three'
import { createRoofCoveringCapGeometry, createRoofShellCapGeometry } from './covering-caps'
import { createStandingSeamGeometry } from './covering-seams'
import { type ConeAxis, TOP_SLOT } from './covering-surface'

export type RoofReliefContext = {
  /** A single untouched segment, whose caps need no reading of the finished shell. */
  segment?: RoofSegmentNode
  roofSpace?: boolean
  nodes?: Readonly<Record<string, AnyNode>>
  /** The conical parts of the shell, in the shell's own frame. */
  cones?: readonly ConeAxis[]
}

function reliefGeometry(
  shell: BufferGeometry,
  covering: RoofCovering,
  context?: RoofReliefContext,
): BufferGeometry | null {
  if (covering.profile === 'standing-seam')
    return createStandingSeamGeometry(shell, covering, context?.cones)
  if (!covering.caps) return null
  const { segment, roofSpace, nodes } = context ?? {}
  const geometry = segment && createRoofCoveringCapGeometry(segment, covering, nodes)
  if (!geometry) return createRoofShellCapGeometry(shell, covering)
  if (roofSpace) {
    geometry.rotateY(segment.rotation)
    geometry.translate(...segment.position)
  }
  return geometry
}

/** Seams and caps as one draw in the roof's own top finish, or null when the roof has none. */
export function createRoofReliefMesh(
  shell: BufferGeometry,
  covering: RoofCovering,
  material: Material,
  context?: RoofReliefContext,
): Mesh | null {
  // A roof whose segments all wear their own finish leaves an empty merged shell behind.
  if (!shell.groups.some((group) => group.materialIndex === TOP_SLOT)) return null
  const geometry = reliefGeometry(shell, covering, context)
  if (!geometry) return null
  const mesh = new Mesh(geometry, material)
  mesh.name = covering.profile === 'standing-seam' ? 'roof-covering-seams' : 'roof-covering-caps'
  mesh.castShadow = true
  mesh.receiveShadow = true
  // Visual finish only: hosting and picking keep using the structural roof surface.
  mesh.raycast = () => {}
  return mesh
}
