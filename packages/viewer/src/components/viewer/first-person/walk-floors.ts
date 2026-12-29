import {
  type AnyNodeId,
  getLevelDisplayName,
  getLevelElevations,
  isNativeSlab,
  type LevelNode,
  pointInPolygon2D,
  queryNodes,
  resolveLinkedLevelPrototype,
  type SlabNode,
  sceneRegistry,
  useScene,
  type ZoneNode,
} from '@pascal-app/core'
import { type Box3, Vector3 } from 'three'
import type { ViewerEngine } from '../../../engine'
import type { Lease } from '../../../engine/stream-contracts'
import { worldBounds } from '../../../lib/world-bounds'
import { useFirstPersonHud } from '../../../store/use-first-person-hud'

type Nodes = ReturnType<typeof useScene.getState>['nodes']
type Floor = {
  level: LevelNode
  buildingId: string
  baseY: number
  height: number
  linked: ReturnType<typeof resolveLinkedLevelPrototype>
  slabs: SlabNode[]
  zones: ZoneNode[]
  open: boolean
  bounds?: Box3
}

function indexFloors(nodes: Nodes) {
  const buildings = new Map<string, Floor[]>()
  const byId = new Map<string, Floor>()
  const surfaces = queryNodes(nodes, { type: ['slab', 'zone', 'floor-opening'] })
  for (const [id, elevation] of getLevelElevations(nodes)) {
    const level = nodes[id as AnyNodeId]
    const { buildingId } = elevation
    if (!buildingId || level?.type !== 'level') continue
    const linked = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
    const footprint = linked?.prototype ?? level
    const children = new Set<string>(footprint.children)
    const floor: Floor = {
      level,
      ...elevation,
      buildingId,
      linked,
      slabs: [],
      zones: [],
      open: false,
    }
    for (const node of surfaces) {
      if (node.parentId !== footprint.id && !children.has(node.id)) continue
      if (node.type === 'zone' && node.polygon.length >= 3) floor.zones.push(node)
      if (node.type === 'slab' && isNativeSlab(node) && node.polygon.length >= 3) {
        floor.slabs.push(node)
        // Service penetrations occur on every floor of a sealed tower.
        if (
          node.holes.some((_, i) => {
            const source = node.holeMetadata?.[i]?.source
            return source !== 'elevator' && source !== 'stair'
          })
        )
          floor.open = true
      }
      if (
        node.type === 'floor-opening' &&
        node.source !== 'elevator' &&
        node.source !== 'stair' &&
        node.cutsPrimary
      )
        floor.open = true
    }
    let levels = buildings.get(buildingId)
    if (!levels) {
      levels = []
      buildings.set(buildingId, levels)
    }
    levels.push(floor)
    byId.set(id, floor)
  }
  for (const levels of buildings.values()) levels.sort((a, b) => a.baseY - b.baseY)
  return { buildings, byId }
}

/** Same floor selection feeds the HUD and page pins, including linked prototypes. */
export class WalkFloors {
  private nodes?: Nodes
  private index?: ReturnType<typeof indexFloors>
  private revision = -1
  private measured = -1
  private levelId: string | null = null
  private epoch?: object
  private floorBoundary = 0
  private readonly eye = new Vector3(Infinity, Infinity, Infinity)
  private readonly local = new Vector3()
  private readonly point: [number, number] = [0, 0]
  private active?: Floor
  private pin?: Lease
  constructor(private readonly engine: ViewerEngine | null) {}

  private graph() {
    const nodes = useScene.getState().nodes
    if (!this.index || this.nodes !== nodes || this.epoch !== this.engine?.residency.epoch) {
      this.nodes = nodes
      this.epoch = this.engine?.residency.epoch
      this.index = indexFloors(nodes)
    }
    return this.index
  }

  private focus(floor?: Floor) {
    const engine = this.engine
    if (!engine || (this.active === floor && !this.pin?.signal.aborted)) return this.pin
    this.active = floor
    this.pin = undefined
    if (!floor) {
      engine.residency.clearActiveFloorWindow()
      return
    }
    const { buildingId, baseY } = floor
    const levels = this.graph().buildings.get(buildingId)!
    const i = levels.indexOf(floor)
    const band = Math.max(
      baseY - (levels[i - 1]?.baseY ?? baseY),
      (levels[i + 1]?.baseY ?? baseY) - baseY,
    )
    engine.residency.setActiveFloorWindow(buildingId, baseY, band)
    const view = engine.viewRequest
    if (!view) return
    const keep = new Set<string>()
    for (const level of levels) {
      if (engine.residency.floorPriority(buildingId, level.baseY, level.open) !== 0) continue
      keep.add(level.level.id)
      if (level.linked) keep.add(level.linked.prototype.id)
    }
    const handles: number[] = []
    for (const page of engine.compiler.pages.values()) {
      // Compiler cells are keyed by storey, so one entry identifies the page.
      const id = page.entries.values().next().value?.storeyId
      if (id && keep.has(id)) handles.push(page.id)
    }
    this.pin = engine.residency.pinFloorPages(view, handles)
    return this.pin
  }

  prewarm(levelId: string) {
    return this.focus(this.graph().byId.get(levelId))
  }

  /** The floor that a point is on, and how far it can rise or sink before that is another one. */
  private locate(world: Vector3) {
    const graph = this.graph()
    if (this.measured !== sceneRegistry.revision) {
      this.measured = sceneRegistry.revision
      for (const floor of graph.byId.values()) floor.bounds = undefined
    }
    let boundary = Infinity
    for (const [buildingId, levels] of graph.buildings) {
      const root = sceneRegistry.nodes.get(buildingId)
      if (!root) continue
      const { x, y, z } = root.worldToLocal(this.local.copy(world))
      let floor: Floor | undefined
      for (const level of levels) {
        // Preserve immediate storey changes even on a sub-15 cm stair step.
        boundary = Math.min(
          boundary,
          Math.abs(y - (level.baseY - 0.5)),
          Math.abs(y - (level.baseY + level.height + 0.5)),
        )
        if (y < level.baseY - 0.5) break
        if (y < level.baseY + level.height + 0.5) floor = level
      }
      if (!floor) continue
      const { linked, slabs, zones } = floor
      const point = this.point
      point[0] = x
      point[1] = z
      if (linked) {
        const rad = (linked.rotationDeg * Math.PI) / 180
        point[0] = (x * Math.cos(rad) - z * Math.sin(rad)) * (linked.mirrorAxis === 'x' ? -1 : 1)
        point[1] = (x * Math.sin(rad) + z * Math.cos(rad)) * (linked.mirrorAxis === 'z' ? -1 : 1)
      }
      const zone = zones.find((node) => pointInPolygon2D(point, node.polygon))
      if (slabs.length) {
        if (
          !slabs.some(
            (slab) =>
              pointInPolygon2D(point, slab.polygon) &&
              !slab.holes.some((hole) => pointInPolygon2D(point, hole)),
          )
        )
          continue
      } else if (!zone) {
        const object = sceneRegistry.nodes.get(floor.level.id)
        if (!object) continue
        if (!floor.bounds || floor.bounds.isEmpty()) floor.bounds = worldBounds(object)
        const { min, max } = floor.bounds
        if (world.x < min.x || world.x > max.x || world.z < min.z || world.z > max.z) continue
      }
      return { floor, zone, boundary }
    }
    return { boundary }
  }

  /** The level a point is on, for a camera that neither has labels nor pins what it flies past. */
  levelIdAt(world: Vector3): string | null {
    return this.locate(world).floor?.level.id ?? null
  }

  /** Follows the eye of the walker. Returns the level it is on. */
  update(world: Vector3, force = false): string | null {
    const { nodes } = useScene.getState()
    if (
      !force &&
      this.revision === sceneRegistry.revision &&
      this.nodes === nodes &&
      this.epoch === this.engine?.residency.epoch &&
      this.eye.distanceToSquared(world) <= 0.15 ** 2 &&
      (this.eye.y === world.y || Math.abs(this.eye.y - world.y) < this.floorBoundary)
    )
      return this.levelId
    const { floor, zone, boundary } = this.locate(world)
    this.revision = sceneRegistry.revision
    this.eye.copy(world)
    this.floorBoundary = boundary
    this.levelId = floor?.level.id ?? null
    this.focus(floor)
    const floorLabel = floor ? getLevelDisplayName(floor.level) : null
    const zoneLabel = zone?.name ?? null
    const hud = useFirstPersonHud.getState()
    if (hud.floorLabel !== floorLabel || hud.zoneLabel !== zoneLabel)
      hud.setHud({ floorLabel, zoneLabel })
    return this.levelId
  }

  dispose() {
    this.focus()
    this.index = undefined
    this.levelId = null
    this.revision = -1
  }
}
