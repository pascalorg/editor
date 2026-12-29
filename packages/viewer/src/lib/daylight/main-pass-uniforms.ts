import { context, renderGroup, uniform } from 'three/tsl'
import type { ContextNode, Node, NodeFrame, RenderTarget, UniformNode } from 'three/webgpu'
import {
  bumpRenderImmutabilityEpoch,
  getMainBeautyRenderTarget,
  setMainBeautyRenderTarget,
} from '../../engine/static-render-immutability'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { uShadowJitterPhase, uShadowMotion } from './shadow-pcss'
import { windowSky } from './sky'
import { windowAdaptation, windowGlare, windowInView } from './window-radiance'

/**
 * Main-pass twins of the daylight uniforms.
 *
 * Three uploads a uniform of the default `object` group once per draw, so an eased exposure or the
 * camera height re-uploads every object on every frame. In the beauty pass only, each of these
 * uniforms is replaced (`overrideNodes`) by a twin in the shared `render` group: one upload per
 * render, whatever the number of draws. Room captures and snapshots keep the original nodes.
 */
type Base = UniformNode<string, unknown>
type Twins = Map<Node, () => Node>
type RendererTwins = { binding: object; twins: Twins }

function twinOf(base: Base, before?: () => void): () => Node {
  const node = uniform(base.value as number, base.nodeType as 'float').setGroup(renderGroup)
  node.onRenderUpdate((frame: NodeFrame) => {
    // An overridden node never enters the build, so nothing else runs its own update.
    if (base.updateType !== 'none') base.update(frame)
    before?.()
    return base.value as number
  })
  return () => node
}

function addTwin(twins: Twins, node: unknown, before?: () => void) {
  const base = node as Base
  if (!base?.isUniformNode) throw new TypeError('Only uniform nodes have a main-pass twin')
  twins.set(base, twinOf(base, before))
}

let sharedTwins: Twins | undefined
const rendererTwins = new WeakMap<object, RendererTwins>()

/** Inputs every renderer reads through the same node. */
function globalTwins(): Twins {
  if (sharedTwins) return sharedTwins
  const rooms = daylightRooms
  const { side, blend } = rooms.gi as unknown as { side: Base; blend: Base }
  const map = rooms.map.u
  const nodes: unknown[] = [
    // Eased or camera-driven: a new value on most frames.
    rooms.cameraY,
    rooms.lampView,
    daylightUniforms.glowComp,
    daylightUniforms.emitterExpInv,
    daylightUniforms.cameraOutside,
    uShadowMotion,
    uShadowJitterPhase,
    blend,
    windowAdaptation,
    windowInView,
    daylightUniforms.ultraRoomFill,
    daylightUniforms.ultraFillFloor,
    daylightUniforms.ultraLampMood,
    // Written by an event (time of day, quality tier, room rebuild).
    daylightUniforms.eon,
    daylightUniforms.albedoClamp,
    daylightUniforms.lampLevel,
    daylightUniforms.emissiveBoost,
    daylightUniforms.emitterDisplay,
    daylightUniforms.windowGlow,
    daylightUniforms.glassOpacity,
    daylightUniforms.glassTint,
    daylightUniforms.ultraMicroTile,
    daylightUniforms.ultraSkyScale,
    daylightUniforms.ultraNightGlow,
    daylightUniforms.ultraCloseLight,
    daylightUniforms.ultraWindowGain,
    daylightUniforms.ultraHallBounce,
    windowGlare,
    windowSky.light,
    windowSky.pane,
    windowSky.fill,
    rooms.portalGain,
    rooms.bounceGain,
    rooms.lampGain,
    rooms.indoorEnv,
    rooms.spillGain,
    rooms.lampMaxE,
    rooms.skyPatch,
    rooms.softRooms,
    side,
    map.origin,
    map.dirOrigin,
    map.turn,
    map.dirTiles,
    map.dirW,
    map.dirH,
    map.single,
    map.singleCount,
    map.searchSteps,
    map.atlasTilesW,
    map.indexW,
  ]
  sharedTwins = new Map()
  for (const node of nodes) addTwin(sharedTwins, node)
  return sharedTwins
}

/** The table layout and the probe counts belong to one renderer. */
function twinsForRenderer(renderer: object): Twins {
  const lut = daylightRooms.map.lut.forRenderer(renderer)
  const known = rendererTwins.get(renderer)
  // `DaylightLut.dispose()` drops the bindings: a new one brings new nodes.
  if (known?.binding === lut) return known.twins
  const twins: Twins = new Map(globalTwins())
  const { width, offsets } = lut as unknown as { width: Base; offsets: Record<string, Base> }
  // Repack before copying any of them: the twins run in graph order, not in this one.
  const sync = () => lut.sync()
  addTwin(twins, width, sync)
  for (const offset of Object.values(offsets)) addTwin(twins, offset, sync)
  const probes = roomProbeBindings(renderer)
  addTwin(twins, probes.roomCount)
  addTwin(twins, probes.maxLod)
  rendererTwins.set(renderer, { binding: lut, twins })
  return twins
}

/** Base uniform → its render-group twin. The per-renderer ones are included when it is given. */
export function getMainPassUniformTwins(renderer?: object | null): Twins {
  return renderer ? twinsForRenderer(renderer) : globalTwins()
}

/**
 * The same context with the twins installed. Flat on purpose: `enableIndirectAO` spreads
 * `contextNode.value`, which would lose the room hooks of a nested context.
 */
export function withMainPassUniformOverrides(
  base: ContextNode<unknown> | null | undefined,
  renderer?: object | null,
): ContextNode<unknown> {
  const value = (base?.value ?? {}) as Record<string, unknown> & { overrideNodes?: Twins }
  const overrideNodes: Twins = new Map([
    ...(value.overrideNodes ?? []),
    ...getMainPassUniformTwins(renderer),
  ])
  return context({ ...value, overrideNodes }) as unknown as ContextNode<unknown>
}

type BeautyPass = { contextNode: ContextNode<unknown> | null; renderTarget: RenderTarget }

/**
 * Declares `pass` the beauty pass of the viewport. Call it before `enableIndirectAO`, and never
 * for a capture or a snapshot.
 */
export function installMainPass(
  pass: BeautyPass,
  renderer: object,
  roomContext: ContextNode<unknown> | null,
): void {
  // A context is part of three's shader cache key: without rooms nothing here is eased, and the
  // passes keep sharing their programs across pipeline rebuilds.
  if (roomContext) pass.contextNode = withMainPassUniformOverrides(roomContext, renderer)
  // Every resize (window, DPR, dynamic resolution) and the final release dispose the target. A pass
  // that another has replaced draws nothing any more: its release leaves the draws of that one alone.
  const { renderTarget } = pass
  renderTarget.addEventListener('dispose', () => {
    if (getMainBeautyRenderTarget() === renderTarget) bumpRenderImmutabilityEpoch('pipeline')
  })
  setMainBeautyRenderTarget(renderTarget)
  bumpRenderImmutabilityEpoch('pipeline')
}
