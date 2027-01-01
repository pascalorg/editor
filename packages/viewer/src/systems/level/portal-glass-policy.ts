import {
  type AnyNode,
  isNativeWindow,
  useDrawnOverrides,
  useInteractive,
  type WallNode,
} from '@pascal-app/core'
import type * as THREE from 'three'
import { type Aperture, EXTERIOR, validBounds } from '../../engine/portal-graph'
import type { GlassPolicy } from '../../engine/visibility-plan'
import {
  EXTERIOR_GLASS_CULL_HULL_ENTER_M,
  isOpeningGlassMaterial,
} from '../../lib/daylight/material-hooks'
import { daylightUniforms, getActiveDaylightAtmosphere } from '../../lib/daylight/runtime'
import useViewer from '../../store/use-viewer'
import {
  createClosedDoorPolicy,
  distanceToBounds,
  drawnMaterials,
  isOpaqueLeafDoor,
  isPlainWall,
  opaqueSurface,
} from './portal-door-closure'

/** Past the last metre of the mirror ramp, so a moving eye cannot reach glass that transmits. */
export const GLASS_LOOKAHEAD_M = 2

/** Windows whose shut sashes lie in the wall's own cut. Bays stand outside it, louvres leave gaps. */
const FLAT_WINDOWS: ReadonlySet<string> = new Set([
  'fixed',
  'sliding',
  'casement',
  'awning',
  'hopper',
  'tilt-turn',
  'single-hung',
  'double-hung',
])

type Nodes = Readonly<Record<string, AnyNode | undefined>>

/** From the document alone: a flat window that fills its rectangular cut. */
export function isFlatPaneWindow(node: AnyNode | undefined): boolean {
  return (
    isNativeWindow(node) &&
    node.visible !== false &&
    node.openingKind !== 'opening' &&
    (node.openingShape ?? 'rectangle') === 'rectangle' &&
    FLAT_WINDOWS.has(node.windowType ?? 'fixed') &&
    !node.source &&
    !node.corner &&
    !node.roofSegmentId
  )
}

/** Only smooth facade glazing reaches full opacity. Frost stops at 95%, and item glass never closes. */
function mirrorsAtDistance(material: THREE.Material): boolean {
  const { roughness, outputNode } = material as THREE.Material & {
    roughness?: number
    outputNode?: unknown
  }
  return (
    material.visible &&
    isOpeningGlassMaterial(material as Parameters<typeof isOpeningGlassMaterial>[0]) &&
    (roughness ?? 0.1) <= 0.25 &&
    !outputNode
  )
}

/** Whether every window of an aperture is shut, drawn, and turns into a mirror with distance. */
export function createPaneCertificate(nodes: Nodes) {
  const { windows, windowAnimations } = useInteractive.getState()
  const { overrides } = useDrawnOverrides.getState()
  const known = new Map<string, boolean>()
  const certify = (id: string) => {
    const node = nodes[id]
    if (!isNativeWindow(node) || !isFlatPaneWindow(node)) return false
    if (id in windowAnimations || overrides.has(id)) return false
    if ((windows[node.id]?.operationState ?? node.operationState ?? 0) !== 0) return false
    const parts = drawnMaterials(id)
    return (
      !!parts?.some(({ material }) => mirrorsAtDistance(material)) &&
      parts.every(
        ({ slot, material }) =>
          slot === 'hardware' || mirrorsAtDistance(material) || opaqueSurface(material),
      )
    )
  }
  return ({ openings }: Aperture): boolean =>
    !!openings?.length &&
    openings.every((id) => {
      let opaque = known.get(id)
      if (opaque === undefined) {
        opaque = certify(id)
        known.set(id, opaque)
      }
      return opaque
    })
}

/**
 * Closes one room's facade glass once all of it is a mirror to this eye. The shader only does so
 * outdoors and in perspective, so every other view keeps the glass open.
 */
export function createExteriorGlassPortalPolicy({
  cameraOutside,
  perspective,
  lookaheadOffsetM = GLASS_LOOKAHEAD_M,
  certified = () => false,
}: {
  cameraOutside: boolean
  perspective: boolean
  lookaheadOffsetM?: number
  /** Whether the glass drawn in the aperture can become opaque. Without it, none closes. */
  certified?: (aperture: Aperture) => boolean
}): GlassPolicy {
  const reach = EXTERIOR_GLASS_CULL_HULL_ENTER_M + Math.max(0, lookaheadOffsetM)
  return (aperture, view) => {
    const { kind, from, to, bounds } = aperture
    return (
      cameraOutside === true &&
      perspective === true &&
      kind === 'glass' &&
      (from === EXTERIOR || to === EXTERIOR) &&
      !!bounds &&
      validBounds(bounds) &&
      view.pose.every(Number.isFinite) &&
      distanceToBounds(view.pose, bounds) >= reach &&
      certified(aperture)
    )
  }
}

/** The mirror ramp is scaled by the eye's own adaptation, and only drawn by the daylight renderer. */
export function glassMirrorsOutdoors() {
  return (
    daylightUniforms.cameraOutside.value > 0.999 &&
    getActiveDaylightAtmosphere() !== null &&
    useViewer.getState().shading !== 'solid'
  )
}

type Portal = Pick<Aperture, 'kind' | 'openings'>

/** What one cut of a certified wall may be closed by. An unknown filling stays an opening. */
export function openingPortal(node: AnyNode | undefined): Portal {
  if (isOpaqueLeafDoor(node)) return { kind: 'door', openings: [node.id] }
  if (node && isFlatPaneWindow(node)) return { kind: 'glass', openings: [node.id] }
  return { kind: 'opening' }
}

/** The same for a whole wall: every one of its children has to fill its cut in the same way. */
export function wallOpenings(
  wall: WallNode,
  nodes: Nodes,
  storeyHeight: number,
): readonly string[] | undefined {
  if (!wall.children?.length || !isPlainWall(wall, storeyHeight)) return
  const fills = (test: (node: AnyNode | undefined) => boolean) =>
    wall.children.every((id) => test(nodes[id]))
  if (fills(isOpaqueLeafDoor) || fills(isFlatPaneWindow)) return wall.children
}

export function createPortalPolicy(
  nodes: Nodes,
  view: { cameraOutside: boolean; perspective: boolean },
): GlassPolicy {
  const door = createClosedDoorPolicy(nodes)
  const glass = createExteriorGlassPortalPolicy({
    ...view,
    certified: createPaneCertificate(nodes),
  })
  return (aperture, eye) => door(aperture, eye) || glass(aperture, eye)
}
