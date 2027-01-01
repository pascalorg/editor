import type { AnyNodeId, LevelNode } from '@pascal-app/core'
import {
  findLevelAncestorId,
  LAMP_OPTICS,
  lampOpticOf,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import { useSceneAtmosphere } from '../../components/viewer/scene-atmosphere'
import {
  bindPracticalProfiles,
  kelvinToLinearRgb,
  type PracticalProfile,
  practicalSpot,
} from '../../lib/daylight/ies-profiles'
import { isDaylightAtmosphere } from '../../lib/daylight/look'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { SCENE_LAYER } from '../../lib/layers'
import { type LightSource, useItemLightPool } from '../../store/use-item-light-pool'
import useViewer from '../../store/use-viewer'
import { PooledLights, practicalGlow } from './pooled-lights'

type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

function fixtureProfile(source: LightSource, nodes: SceneNodes): PracticalProfile | undefined {
  const node = nodes[source.nodeId]
  // The registration key identifies a switch. Only fixture metadata describes the optic.
  return lampOpticOf({
    name: node?.name,
    asset: node?.type === 'item' ? node.asset : undefined,
    drawnName: sceneRegistry.nodes.get(source.nodeId)?.name,
    spot: Boolean(source.spot),
  })
}

/** The pool transports sRGB strings. Store chromaticity there and restore the
 * linear scale on the light, so red above display white is never clipped. */
function lampColor(kelvin: number) {
  const color = kelvinToLinearRgb(kelvin)
  const scale = color.r
  return { color: `#${color.multiplyScalar(1 / scale).getHexString()}`, scale }
}
const colors: Record<PracticalProfile, ReturnType<typeof lampColor>> = {
  recessed_downlight: lampColor(LAMP_OPTICS.recessed_downlight.kelvin),
  wall_washer_sconce: lampColor(LAMP_OPTICS.wall_washer_sconce.kelvin),
  crystal_chandelier: lampColor(LAMP_OPTICS.crystal_chandelier.kelvin),
}

/** Shared by the native pool and the daylight feed. Keep switch identity and
 * position callbacks on each source, including repeated storeys. */
export function practicalItemLights(daylight: boolean) {
  let sources: Map<string, LightSource> | undefined
  let nodes: SceneNodes | undefined
  const profiles = new Map<string, PracticalProfile>()
  const lights: LightSource[] = []
  function collect() {
    const registrations = useItemLightPool.getState().registrations
    const current = useScene.getState().nodes
    if (sources === registrations && nodes === current) return lights
    sources = registrations
    nodes = current
    profiles.clear()
    lights.length = 0
    for (const source of registrations.values()) {
      const profile = fixtureProfile(source, current)
      if (!profile) {
        lights.push(source)
        continue
      }
      profiles.set(source.key, profile)
      const { color, scale } = colors[profile]
      const light = {
        ...source,
        color,
        glow: source.glow ?? practicalGlow(source),
        getIntensity: () => source.getIntensity() * scale,
        peak: source.peak === undefined ? undefined : source.peak * scale,
      }
      // Outside the room shader, the fixed native spot pool can express the
      // main cone and the sconce's opposing lobe. Keep authored spot angles.
      if (!daylight && !source.spot && profile !== 'crystal_chandelier') {
        lights.push({ ...light, spot: practicalSpot(profile).spot })
        if (profile === 'wall_washer_sconce') {
          const { spot, gain } = practicalSpot(profile, 1)
          lights.push({
            ...light,
            key: `${source.key}:uplight`,
            glow: undefined,
            shadows: false,
            spot,
            getWorldDirection: (out) => {
              out.set(0, -1, 0)
              source.getWorldDirection?.(out)
              out.negate()
            },
            getIntensity: () => light.getIntensity() * gain,
          })
        }
      } else lights.push(light)
    }
    return lights
  }
  return { collect, profile: (key: string) => profiles.get(key) }
}

function isRendered(nodeId: AnyNodeId): boolean {
  let object: ReturnType<typeof sceneRegistry.nodes.get> | null = sceneRegistry.nodes.get(nodeId)
  if (!object?.layers.isEnabled(SCENE_LAYER)) return false
  while (object) {
    if (!object.visible) return false
    object = object.parent
  }
  return true
}

function isSourceRendered(reg: LightSource): boolean {
  return reg.isObjectRendered ? reg.isObjectRendered() : isRendered(reg.nodeId)
}

// A light on another storey than the one being edited counts for this much of what it adds.
const OTHER_LEVEL_WEIGHT = 0.25

/** 0 while the light cannot be seen lit (off, hidden, on a hidden level), else its level factor. */
function registrationWeight(
  reg: LightSource,
  nodes: SceneNodes,
  selectedLevelId: string | null,
  levelMode: string,
  hideAbove: boolean,
): number {
  if (!reg.isEligible() || !isSourceRendered(reg)) return 0
  const { nodeId } = reg
  if (reg.isObjectRendered && !nodes[nodeId]) return 1
  let current = nodes[nodeId]
  while (current) {
    if (current.type !== 'site' && current.visible === false) return 0
    current = current.parentId ? nodes[current.parentId as AnyNodeId] : undefined
  }
  const itemLevelId = findLevelAncestorId(nodeId, nodes)
  if (!selectedLevelId || itemLevelId === selectedLevelId) return 1
  if (levelMode === 'solo') return 0
  // Above the selected level while editing, a storey is hidden.
  const itemIndex = (nodes[itemLevelId as AnyNodeId] as LevelNode | undefined)?.level ?? 0
  const selectedIndex = (nodes[selectedLevelId as AnyNodeId] as LevelNode | undefined)?.level ?? 0
  return hideAbove && itemIndex > selectedIndex ? 0 : OTHER_LEVEL_WEIGHT
}

export function ItemLightSystem() {
  const scene = useThree((state) => state.scene)
  const bakedOwner = useItemLightPool((state) => state.bakedCanvases.has(scene))
  const daylight = isDaylightAtmosphere(useSceneAtmosphere())
  const feed = useMemo(() => practicalItemLights(daylight), [daylight])
  useLayoutEffect(() => {
    if (!bakedOwner && daylight) return bindPracticalProfiles(scene, feed.profile)
  }, [bakedOwner, daylight, scene, feed])
  if (bakedOwner) return null
  return (
    <PooledLights<LightSource>
      getLights={feed.collect}
      intensity={(reg) => (reg.isEligible() && isSourceRendered(reg) ? reg.getIntensity() : 0)}
      weight={(reg) => {
        const viewer = useViewer.getState()
        return registrationWeight(
          reg,
          liveFrameNodes(),
          viewer.selection.levelId,
          viewer.levelMode,
          viewer.hideLevelsAboveSelection,
        )
      }}
    />
  )
}
