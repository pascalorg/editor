import { LIGHTING_ROOMS_SHOWN } from '../agent-tools/lighting-facts'
import { refuse } from '../agent-tools/refusal'
import { LAMP_OPTICS, type LampOptic } from '../lib/lamp-optics'
import { switchedLight } from '../lib/light-sources'
import { type Lamp, type LitRoom, readLighting } from './lamp-readings'
import { requireLevel } from './level-target'
import type { AgentOperation, SceneNodes } from './types'

/** Under this share of a surface in the lamps' reach, it reads as dark. */
const DARK_CEILING = 0.1
const DARK_WALLS = 0.25
/** Narrow beams that still reach this much of the walls and the ceiling light the room. */
const NARROW_BUT_LIT = 0.35
const ENCLOSED = 0.9
const IDS_SHOWN = 12

export type LightingConcern = 'unlit' | 'narrow_beams' | 'dark_ceiling' | 'dark_walls' | 'recolored'

const round = (value: number, to = 100) => Math.round(value * to) / to
/** Lamps once each linked storey repeats its own: what a detach makes; the view draws them once. */
const projected = (lamps: readonly Lamp[]) => lamps.reduce((sum, lamp) => sum + lamp.storeys, 0)

/** What is wrong with a room's artificial light, worst first. */
export function lightingConcerns({ lamps, reached }: LitRoom): LightingConcern[] {
  if (!lamps.length) return ['unlit']
  const around = [reached.walls, reached.ceiling].filter((part) => part !== null)
  const lit = around.length ? around.reduce((sum, part) => sum + part, 0) / around.length : 1
  return [
    ...(lamps.every((lamp) => lamp.narrow) && lit < NARROW_BUT_LIT
      ? ['narrow_beams' as const]
      : []),
    ...(reached.ceiling !== null && reached.ceiling < DARK_CEILING
      ? ['dark_ceiling' as const]
      : []),
    ...(reached.walls !== null && reached.walls < DARK_WALLS ? ['dark_walls' as const] : []),
    ...(lamps.some((lamp) => lamp.recolored) ? ['recolored' as const] : []),
  ]
}

function roomRow(lit: LitRoom) {
  const { room, lamps, reached } = lit
  const percent = (part: number | null) => (part === null ? null : round(part))
  return {
    id: room.id,
    name: room.name,
    level: room.levelName,
    ...(lit.storeys > 1 ? { storeys: lit.storeys } : {}),
    areaM2: round(lit.areaM2, 10),
    heightM: lit.heightM === null ? null : round(lit.heightM),
    /** Walls all round and something overhead; else part of an open hall or under the sky. */
    enclosed: lit.walled >= ENCLOSED && lit.heightM !== null,
    lamps: lamps.length,
    ...(lit.storeys > 1 ? { lampsProjected: projected(lamps) } : {}),
    beams: {
      wide: lamps.filter((lamp) => !lamp.narrow).length,
      narrow: lamps.filter((lamp) => lamp.narrow).length,
    },
    reached: {
      floor: percent(reached.floor),
      walls: percent(reached.walls),
      ceiling: percent(reached.ceiling),
    },
    concerns: lightingConcerns(lit),
  }
}

function beamOf({ optic, spot }: Lamp) {
  if (optic) return LAMP_OPTICS[optic].beam
  return spot ? `its own spot, ${round(spot.angle, 1)}° across` : 'its own, all round'
}

/** Lamps of one name, beam and colour as one entry. */
function fixtures(lamps: readonly Lamp[]) {
  const groups = new Map<string, Lamp[]>()
  for (const lamp of lamps) {
    const key = [
      lamp.name,
      lamp.optic,
      lamp.opticFrom,
      lamp.modelOptic,
      lamp.spot?.angle,
      lamp.color,
      lamp.intensity,
    ].join('|')
    groups.set(key, [...(groups.get(key) ?? []), lamp])
  }
  return [...groups.values()].map((group) => {
    const [lamp] = group as [Lamp]
    const ids = [...new Set(group.map(({ nodeId }) => nodeId))]
    return {
      name: lamp.name,
      lights: group.length,
      nodeIds: ids.slice(0, IDS_SHOWN),
      ...(ids.length > IDS_SHOWN ? { moreNodes: ids.length - IDS_SHOWN } : {}),
      intensity: lamp.intensity,
      ...(lamp.distance ? { reachM: lamp.distance } : {}),
      beam: beamOf(lamp),
      authoredColor: lamp.color,
      ...(lamp.optic
        ? {
            optic: lamp.optic,
            opticFrom: lamp.opticFrom,
            ...(lamp.opticFrom === 'name' && lamp.modelOptic
              ? { modelOptic: lamp.modelOptic }
              : {}),
            drawnKelvin: LAMP_OPTICS[lamp.optic].kelvin,
            recolored: lamp.recolored,
          }
        : {}),
    }
  })
}

const naming = () =>
  (Object.keys(LAMP_OPTICS) as LampOptic[]).map((optic) => ({
    optic,
    words: LAMP_OPTICS[optic].words,
    beam: LAMP_OPTICS[optic].beam,
    kelvin: LAMP_OPTICS[optic].kelvin,
  }))

/** Luminaires with their own switch (street lights, wall packs), of whatever kind. */
export function switchedLights(nodes: SceneNodes) {
  const off: string[] = []
  let on = 0
  // biome-ignore lint/plugin: a plugin's luminaires are of any kind
  for (const node of Object.values(nodes)) {
    const light = switchedLight(node)
    if (light?.on) on += 1
    else if (light && node.visible !== false) off.push(node.id)
  }
  return { on, off }
}

/** `lighting_facts`: how each room's lamps are drawn and what they reach. */
export const lightingFacts: AgentOperation<{ room?: string; levelId?: string }> = (
  nodes,
  { room, levelId },
) => {
  if (levelId) requireLevel(nodes, levelId)
  const lighting = readLighting(nodes)
  const onLevel = lighting.rooms.filter((lit) => !levelId || lit.room.levelId === levelId)
  if (room) {
    const wanted = room.trim().toLowerCase()
    const matches = onLevel.filter(
      (lit) =>
        lit.room.id.toLowerCase() === wanted || lit.room.name.trim().toLowerCase() === wanted,
    )
    if (!matches.length)
      refuse(
        'room_not_found',
        `No indoor room is called "${room}"${levelId ? ` on ${levelId}` : ''}. ${
          onLevel.length
            ? `Rooms: ${onLevel
                .slice(0, 20)
                .map((lit) => `${lit.room.name} (${lit.room.id})`)
                .join(', ')}${onLevel.length > 20 ? ', …' : ''}.`
            : 'There is none yet: create_room makes one.'
        }`,
        { room },
      )
    return {
      result: {
        rooms: matches.map((lit) => ({ ...roomRow(lit), fixtures: fixtures(lit.lamps) })),
        naming: naming(),
      },
    }
  }

  const rows = onLevel.map(roomRow)
  const inRooms = onLevel.flatMap((lit) => lit.lamps)
  const lamps = levelId ? inRooms : [...inRooms, ...lighting.outside]
  const count = (test: (lamp: Lamp) => boolean) => lamps.filter(test).length
  const unlit = rows.filter((row) => row.concerns.includes('unlit')).length
  const ruled = count((lamp) => Boolean(lamp.optic))
  const recolored = count((lamp) => lamp.recolored)
  const listed = [...rows]
    .sort(
      (a, b) =>
        Number(b.concerns.includes('unlit')) - Number(a.concerns.includes('unlit')) ||
        b.concerns.length - a.concerns.length ||
        b.areaM2 - a.areaM2,
    )
    .slice(0, LIGHTING_ROOMS_SHOWN)
  const { on, off } = switchedLights(nodes)
  return {
    result: {
      summary: `${lamps.length} ${lamps.length === 1 ? 'lamp' : 'lamps'}${projected(lamps) > lamps.length ? ` drawn, ${projected(lamps)} projected with the linked storeys, which stay empty in the view until detached` : ''}. ${ruled} take their beam and colour from words in their name or their model's, ${recolored} of them in another colour than authored. ${unlit} of ${rows.length} indoor ${rows.length === 1 ? 'room has' : 'rooms have'} no lamp.`,
      lamps: {
        authored: lamps.length,
        projected: projected(lamps),
        wide: count((lamp) => !lamp.narrow),
        narrow: count((lamp) => lamp.narrow),
        beamFromWords: ruled,
        recolored,
      },
      rooms: listed,
      ...(rows.length > listed.length ? { roomsNotListed: rows.length - listed.length } : {}),
      ...(!levelId && lighting.outside.length ? { outsideRooms: fixtures(lighting.outside) } : {}),
      ...(!levelId && on + off.length
        ? { streetLights: { on, off: off.length, offIds: off.slice(0, IDS_SHOWN) } }
        : {}),
      naming: naming(),
    },
  }
}
