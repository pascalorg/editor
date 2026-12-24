'use client'

import {
  type AnyNode,
  type AnyNodeId,
  bimClassOf,
  EXPLODED_GAP,
  emitter,
  findLevelAncestorId,
  indexEntry,
  inspectionInfo,
  isElementNode,
  isInferredDrain,
  isUnlinkedLighting,
  optionalServiceLabel,
  sceneRegistry,
  sceneRoles,
  usePascalI18n,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { requestViewerFrame, useViewer, worldBounds } from '@pascal-app/viewer'
import {
  assemblyLayout,
  CutControls,
  Popover,
  PopoverContent,
  PopoverTrigger,
  reducedMotion,
  serviceLift,
  useAssemblyTransition,
  viewExtents,
} from '@pascal-app/viewer/ui'
import { Check, ChevronUp, Layers, RotateCcw, Scan, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Box3, Euler, Vector3 } from 'three'
import { navigateToLevel } from '../../lib/level-selection'
import {
  clearObjectIsolation,
  focusSystem,
  systemIndex,
  useBimFocus,
  useObjectIsolation,
  useSystemNodes,
  watchInspectionLevels,
} from './bim-systems'
import { useReviewLevels } from './bim-views'
import {
  inspectedService,
  inspectionFraming,
  inspectionMask,
  inspectionWallDirection,
} from './inspection-views'

type Layer = { name: string; ids: AnyNodeId[] }
const services = ['HVAC', 'Electrical', 'Plumbing', 'Pipework', 'Fire protection']
const colors: Record<string, string> = {
  HVAC: '#389d98',
  Electrical: '#d99032',
  Plumbing: '#3886bb',
  Pipework: '#3886bb',
  'Fire protection': '#d35148',
  Framing: '#b99469',
  Glazing: '#87b7ca',
}
const siteLayers = [
  'Terrain',
  'Streets',
  'Neighbors',
  'Canopy',
  'Site details',
  'Landscape',
  'Parcel',
]
const main = (name: string) =>
  !services.includes(name) &&
  !siteLayers.includes(name) &&
  ![
    'Framing',
    'Roof framing',
    'Insulation',
    'Foundation reference',
    'Ceilings',
    'Overhead slab',
    'Roof',
    'Cladding',
  ].includes(name)
export function layerNames(
  layers: Layer[],
  view: string,
  _singleLevel = false,
  fittedStorey = false,
) {
  return layers
    .map((l) => l.name)
    .filter((name) => {
      if (view === 'All') return true
      if (view === 'Services' || view === 'X-ray')
        return services.includes(name) || name === 'Lighting & devices'
      if (view === 'Interior' || view === 'Cut') return main(name)
      if (view === 'Explode')
        return (
          main(name) ||
          (siteLayers.includes(name) && name !== 'Canopy') ||
          name === 'Cladding' ||
          (fittedStorey ? services.includes(name) : name === 'Roof')
        )
      if (view === 'Building' && fittedStorey)
        return (
          main(name) || services.includes(name) || name === 'Cladding' || siteLayers.includes(name)
        )
      if (view === 'Building' || view === 'Site') {
        if (siteLayers.includes(name)) return view === 'Site' || view === 'Building'
        return main(name) || ['Roof', 'Ceilings', 'Overhead slab', 'Cladding'].includes(name)
      }
      return name === view
    })
}

export function useBimLayers() {
  const root = useScene((s) => s.rootNodeIds[0])
  const info = useSceneNodeSelector((nodes) => inspectionInfo(root ? nodes[root] : undefined))
  const collections = useScene((s) => (info ? s.collections : null))
  const current = useSystemNodes(!!collections)
  const index = useMemo(
    () => (current && collections ? systemIndex(current, collections) : null),
    [current, collections],
  )
  const layers = useMemo(() => {
    if (!index) return []
    const groups = new Map<string, AnyNodeId[]>()
    for (const id of index.physical) {
      const name = index.layerById.get(id)!
      const list = groups.get(name) ?? []
      list.push(id)
      groups.set(name, list)
    }
    return [...groups]
      .map(([name, ids]) => ({ name, ids }))
      .sort(
        (a, b) =>
          Number(services.includes(b.name)) - Number(services.includes(a.name)) ||
          a.name.localeCompare(b.name),
      )
  }, [index])
  const focusKey = useBimFocus((s) => s.key)
  const focus = focusKey && index ? index.byKey.get(focusKey) : undefined
  const focused = useMemo(() => {
    if (!focus || !index || !current) return
    const members = new Set<AnyNodeId>()
    for (const id of focus.ids) {
      if (!index.physical.has(id)) continue
      members.add(id)
      const parent = current[id]
      if (sceneRoles.roof.node(parent))
        for (const child of parent.children) if (index.physical.has(child)) members.add(child)
    }
    return [...members]
  }, [focus, index, current])
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset transient picks when changing drafts
  useEffect(
    () => () => {
      useBimFocus.setState({ key: null, pick: 'system' })
      clearObjectIsolation()
    },
    [info?.key],
  )
  const [choice, setChoice] = useState<{
    key: string
    names: string[]
    title: string
    showOptional?: boolean
    animate?: boolean
  }>()
  const chosen = choice && choice.key === info?.key ? choice : undefined
  const title =
    chosen && layers.some((l) => chosen.names.includes(l.name)) ? chosen.title : 'Building'
  const { singleLevel, fittedStorey } = useMemo(
    () => assemblyLayout(current ? Object.values(current) : []),
    [current],
  )
  const offsets = useMemo(() => {
    if (!index || !fittedStorey) return
    const raised = new Map<AnyNodeId, number>()
    for (const id of index.physical) {
      const dy = serviceLift(index.membership.get(id)?.discipline ?? index.layerById.get(id)!)
      if (dy) raised.set(id, dy)
    }
    return raised.size ? raised : undefined
  }, [index, fittedStorey])
  const isolated = useObjectIsolation((s) => s.ids)
  const { collapsing, motion } = useAssemblyTransition(
    offsets,
    title,
    isolated !== null || !!focused?.length,
  )
  const presetNames = useMemo(
    () =>
      title === 'Custom' && chosen
        ? chosen.names
        : layerNames(layers, title, singleLevel, fittedStorey),
    [chosen, layers, title, singleLevel, fittedStorey],
  )
  const selection = useViewer((s) => (info ? s.selection.selectedIds : null))
  // Reveal just the selected object. Temporary picks must not become layer toggles.
  const excluded = useMemo(() => {
    const lighting = new Set<AnyNodeId>()
    const drains = new Set<AnyNodeId>()
    const beams = new Set<AnyNodeId>()
    if (index && current)
      for (const id of index.physical) {
        const n = current[id]
        if (!n) continue
        if (isUnlinkedLighting(n)) lighting.add(id)
        if (isInferredDrain(n)) drains.add(id)
        if ((n.metadata?.bim as { kind?: string } | undefined)?.kind === 'IfcBeam') beams.add(id)
      }
    return { drains, beams, lighting, label: optionalServiceLabel(drains.size, lighting.size) }
  }, [current, index])
  const technical = title === 'X-ray' || title === 'Services'
  const showOptional = chosen?.showOptional ?? false
  const names = presetNames
  const ids = useMemo(() => {
    const visibleNames = collapsing
      ? layerNames(layers, 'Explode', singleLevel, fittedStorey)
      : names
    const shown = layers
      .filter((l) => visibleNames.includes(l.name))
      .flatMap((l) => l.ids)
      .filter((id) => {
        if (collapsing) return true
        if (technical && !showOptional)
          return !excluded.drains.has(id) && !excluded.lighting.has(id)
        return title !== 'Interior' || !excluded.beams.has(id)
      })
    if (!selection?.length || !index || !current) return shown
    const result = new Set(shown)
    for (const id of selection) {
      if (!index.physical.has(id)) continue
      result.add(id)
      const node = current[id]
      if (sceneRoles.roof.node(node)) for (const child of node.children) result.add(child)
    }
    return result.size === shown.length ? shown : [...result]
  }, [
    selection,
    names,
    layers,
    index,
    current,
    collapsing,
    singleLevel,
    fittedStorey,
    technical,
    showOptional,
    excluded,
    title,
  ])
  useEffect(() => {
    if (!index) return
    return watchInspectionLevels(index, title, (leaveRoof) => {
      if (leaveRoof) setChoice(undefined)
      frameBuilding(title === 'Explode', title === 'Site')
      requestViewerFrame()
    })
  }, [index, title])
  // Floor tracking cancels any earlier pose when the level mode changes.
  // Apply the preset after that change, and cancel stale requests on reversal.
  const levelMode = useViewer((s) => (info ? s.levelMode : undefined))
  const expectedMode = title === 'Explode' && !offsets ? 'exploded' : 'stacked'
  useEffect(() => {
    if (!chosen?.animate || levelMode !== expectedMode) return
    const frame = requestAnimationFrame(() => {
      frameBuilding(chosen.title === 'Explode', chosen.title === 'Site', true)
      requestViewerFrame()
    })
    return () => cancelAnimationFrame(frame)
  }, [chosen, levelMode, expectedMode])
  const change = (title: string, next = layerNames(layers, title, singleLevel, fittedStorey)) => {
    if (!info) return
    focusSystem(null)
    if (!next.length) {
      title = 'Interior'
      next = layerNames(layers, title, singleLevel, fittedStorey)
    }
    useViewer.getState().setSelection({ selectedIds: [] })
    const preset = [
      'Building',
      'Site',
      'Interior',
      'Cut',
      'Explode',
      'Services',
      'Roof',
      'X-ray',
    ].includes(title)
    const animate = preset && (title === 'Explode' || chosen?.title === 'Explode')
    setChoice({ key: info.key, title, names: next, animate })
    if (preset && !animate) frameBuilding(false, title === 'Site')
    requestViewerFrame()
  }
  const searchHit = useObjectIsolation((s) => s.searchHit)
  const detail =
    searchHit ?? inspectedService(title, focus?.category === 'mep' ? focused : undefined, selection)
  // A canvas drill has no tree handler to reframe it. Wait for the masks
  // to be restored before measuring. Repeated edits must not steal the camera.
  useEffect(() => {
    if (!detail) return
    const frame = requestAnimationFrame(() => {
      const n = useScene.document.get(detail)
      if (n && useViewer.getState().selection.selectedIds[0] === detail) framePart(n)
    })
    return () => cancelAnimationFrame(frame)
  }, [detail])
  const context = useMemo(
    () =>
      title === 'X-ray' && !detail && isolated === null
        ? layers
            .filter((l) =>
              ['Walls', 'Glazing', 'Floors', 'Doors', 'Windows', 'Structure'].includes(l.name),
            )
            .flatMap((l) => l.ids)
        : undefined,
    [layers, title, detail, isolated],
  )
  return {
    context,
    optionalServices:
      technical && !isolated && !focus && excluded.label && chosen
        ? {
            label: excluded.label,
            shown: showOptional,
            toggle: () => {
              useViewer.getState().setSelection({ selectedIds: [] })
              setChoice({ ...chosen, showOptional: !showOptional })
              requestViewerFrame()
            },
          }
        : undefined,
    offsets,
    motion,
    index,
    focus,
    mode: title,
    info,
    layers,
    current,
    showingResults: !!isolated,
    title,
    names,
    change,
    ids: info ? inspectionMask(isolated, focused, ids) : null,
  }
}

export function frameBuilding(exploded = false, site = false, animate = false) {
  const nodes = useScene.document.view().nodes
  const scene = Object.values(nodes)
  const box = new Box3()
  const point = new Vector3()
  for (const building of scene) {
    if (!sceneRoles.building.node(building)) continue
    const rotation = new Euler(...building.rotation)
    const origin = new Vector3(...building.position)
    const add = (px: number, pz: number) => {
      box.expandByPoint(point.set(px, 0, pz).applyEuler(rotation).add(origin))
    }
    for (const levelId of building.children) {
      const level = nodes[levelId]
      if (!sceneRoles.level.node(level)) continue
      for (const id of level.children) {
        const n = nodes[id]
        if (sceneRoles.wall.node(n)) {
          add(n.start[0], n.start[1])
          add(n.end[0], n.end[1])
        } else if (n && isElementNode(n) && bimClassOf(n) === 'slab') {
          for (const v of (n.metadata?.bim as { box?: number[][] })?.box ?? []) add(v[0]!, v[2]!)
        }
      }
    }
  }
  if (box.isEmpty()) return
  const center = box.getCenter(point)
  const x = center.x,
    z = center.z
  const depth = box.max.z - box.min.z
  const span = Math.max(box.max.x - box.min.x, depth, 4)
  const roofed = exploded && scene.some((n) => sceneRoles.roof.node(n))
  const levels = scene.filter((n) => sceneRoles.level.node(n) && n.visible !== false)
  const height =
    levels.reduce(
      (h, n) => h + (sceneRoles.level.node(n) ? (n.height ?? 3) + (n.baseElevation ?? 0) : 0),
      0,
    ) +
    Math.max(0, levels.length - 1) * (roofed ? EXPLODED_GAP : 0)
  const y = center.y + (roofed ? height / 2 : exploded ? 6.3 : levels.length > 2 ? height / 2 : 1.4)
  const pitch = roofed ? 0.4 : exploded ? 0.36 : 0.88
  const viewport = document.querySelector('[data-bim-layers]')?.parentElement
  const aspect = viewport?.clientHeight ? viewport.clientWidth / viewport.clientHeight : 1.25
  // Fit the orthographic projection of the entire separated envelope including
  // near ground and far ridge. Leave room for the editor's top and bottom docks.
  const forward = Math.hypot(0.29, 0.78)
  const along = ((box.max.x - box.min.x) * 0.29 + depth * 0.78) / forward
  const fit = ((height * forward + along * pitch) / Math.hypot(forward, pitch)) * aspect * 1.45
  const lot = site ? scene.find((n) => sceneRoles.site.node(n)) : undefined
  const width = lot
    ? Math.max(
        span * 3.6,
        ...lot.polygon.points.map(([px, pz]) => Math.hypot(px - x, pz - z) * 2.7),
      )
    : 0
  emitter.emit('camera-controls:apply-pose', {
    immediate: !animate || reducedMotion(),
    target: [x, y, z],
    position: [x + span * 0.29, y + span * pitch, z + span * 0.78],
    projection: 'orthographic',
    viewWidth:
      width ||
      Math.max(span * (depth / span > 0.75 ? 1.6 : 1.37), roofed || levels.length > 2 ? fit : 0),
  })
}

function frameBounds(target: Vector3, width: number, direction: Vector3) {
  const eye = direction
    .normalize()
    .multiplyScalar(Math.min(400, Math.max(8, width)))
    .add(target)
  emitter.emit('camera-controls:apply-pose', {
    immediate: true,
    target: target.toArray(),
    position: eye.toArray(),
    projection: 'orthographic',
    viewWidth: width,
  })
}

export function frameInspection(ids: readonly AnyNodeId[]) {
  const bounds = viewExtents(ids)
  if (bounds.isEmpty()) return
  frameBounds(
    bounds.getCenter(new Vector3()),
    Math.max(1.3, bounds.getSize(new Vector3()).length() * 1.35),
    new Vector3(0.64, 0.51, 1),
  )
  requestViewerFrame()
}

function revealSelection(element: HTMLDivElement | null) {
  element?.scrollIntoView({ block: 'nearest' })
}
export function inspectPart(n: AnyNode, { frame = true } = {}) {
  if (sceneRoles.level.node(n)) {
    navigateToLevel(n.id)
    return
  }
  const key = useBimFocus.getState().key
  if (
    key &&
    !systemIndex(useScene.document.view().nodes, useScene.getState().collections)
      .byKey.get(key)
      ?.ids.includes(n.id)
  )
    focusSystem(null)
  const nodes = useScene.document.view().nodes
  if (sceneRoles.building.node(n)) {
    useViewer.getState().setSelection({ buildingId: n.id, selectedIds: [] })
    return
  }
  if (sceneRoles.site.node(n) || sceneRoles.elementType.node(n)) {
    useViewer.getState().setSelection({ selectedIds: [n.id] })
    return
  }
  const ancestor = findLevelAncestorId(n.id, nodes)
  const level = ancestor ? nodes[ancestor] : undefined
  useViewer.getState().setSelection({
    ...(sceneRoles.level.node(level) ? { levelId: level.id } : {}),
    selectedIds: [n.id],
  })
  if (frame) framePart(n)
}

function framePart(n: AnyNode) {
  const nodes = useScene.document.view().nodes
  const obj = sceneRegistry.nodes.get(n.id)
  const bounds = obj ? worldBounds(obj) : null
  if (bounds && !bounds.isEmpty() && obj) {
    const target = bounds.getCenter(new Vector3())
    // The legacy item inspector animates in. The right column already
    // occupies its final horizontal slot before the panel has mounted.
    const stage = document.querySelector('[data-viewer-bounds]')
    const inspector =
      stage?.querySelector('[data-right-stack]') ?? stage?.querySelector('[data-editor-inspector]')
    const { width, offset } = inspectionFraming(
      bounds.getSize(new Vector3()).length(),
      stage?.getBoundingClientRect(),
      inspector?.getBoundingClientRect(),
    )
    const direction = new Vector3(0.64, 0.51, 1)
    // Wall-bound devices use local +Y for the outward surface normal.
    if (
      'surfaceBinding' in n &&
      n.surfaceBinding &&
      sceneRoles.wall.node(nodes[n.surfaceBinding.target])
    ) {
      const yaw =
        sceneRoles.item.node(n) && n.surfaceBinding.pose !== 'vertical'
          ? (n.surfaceBinding.wallYaw ?? 0)
          : undefined
      direction.copy(inspectionWallDirection(yaw)).transformDirection(obj.matrixWorld)
      direction.y = 0.32
    }
    if (offset)
      target.addScaledVector(new Vector3(direction.z, 0, -direction.x).normalize(), offset)
    frameBounds(target, width, direction)
  } else emitter.emit('camera-controls:focus', { nodeId: n.id })
  requestViewerFrame()
}
function roomPrefix(n: AnyNode) {
  const room = (n.metadata?.bim as { room?: unknown } | undefined)?.room
  return typeof room === 'string' ? `${room} · ` : ''
}
function label(node: AnyNode) {
  return (isElementNode(node) ? bimClassOf(node) : node.type).replaceAll('-', ' ')
}

export function BimLayers({ model }: { model: ReturnType<typeof useBimLayers> }) {
  const i18n = usePascalI18n()
  const { info, layers, title, names, change, ids, mode, focus } = model
  const pick = useBimFocus((s) => s.pick)
  const hasRoof = layers.some((l) => l.name === 'Roof')
  const modes = [
    'Building',
    ...(layers.some((l) => l.name === 'Terrain') ? ['Site'] : []),
    'Interior',
    ...(hasRoof ? ['Roof'] : []),
    'Services',
    'Cut',
    'Explode',
    'X-ray',
  ]
  useReviewLevels(!!info, mode === 'Explode' && !model.offsets)
  useEffect(() => {
    if (!info?.key) return
    const frame = requestAnimationFrame(() => frameBuilding(false))
    return () => cancelAnimationFrame(frame)
  }, [info?.key])
  const [open, setOpen] = useState(false)
  const [views, setViews] = useState(false)
  const [query, setQuery] = useState('')
  const selected = useViewer((s) => s.selection.selectedIds[0])
  const node = useSceneNodeSelector((nodes) => (selected ? nodes[selected] : undefined))
  const [limit, setLimit] = useState(24)
  const term = query.trim().toLowerCase()
  const { current } = model
  const index = model.index?.byId
  const matches = useMemo(() => {
    if (!current || !index || !ids) return []
    const words = term.split(/\s+/)
    const result: AnyNode[] = [],
      secondary: AnyNode[] = []
    for (const id of ids) {
      const n = current[id],
        row = index.get(id)
      if (!n || !row) continue
      if (label(n).includes(term)) result.push(n)
      else if (secondary.length <= limit && words.every((w) => row.search.includes(w)))
        secondary.push(n)
      if (result.length > limit) break
    }
    return [...result, ...secondary].slice(0, limit + 1)
  }, [index, current, term, limit, ids])
  const live = node && current ? (index?.get(node.id) ?? indexEntry(node, current)) : undefined
  if (!info) return null
  const evidence = node?.metadata?.bim as
    | {
        basis?: unknown
        room?: string
        host?: AnyNodeId
        outsideDiameterM?: number
        systems?: string[]
        ports?: {
          connections?: { nodeId: AnyNodeId; guid: string; gapM: number; axisDot?: number }[]
        }[]
        originalFaces?: number
        simplificationBoundsErrorM?: number
      }
    | undefined
  const adjacent = new Set<AnyNodeId>()
  for (const p of evidence?.ports ?? []) for (const c of p.connections ?? []) adjacent.add(c.nodeId)
  if (node && 'links' in node) for (const link of node.links ?? []) adjacent.add(link.target)
  if (evidence?.host) adjacent.add(evidence.host)
  const gaps =
    evidence?.ports?.flatMap((p) => p.connections ?? []).filter((c) => c.axisDot !== undefined) ??
    []
  const labels: Record<string, string> = {
    Building: i18n._({ id: 'editor.inspection.building', message: 'Building' }),
    Site: i18n._({ id: 'editor.inspection.site', message: 'Site' }),
    Interior: i18n._({ id: 'editor.inspection.interior', message: 'Interior' }),
    Roof: i18n._({ id: 'editor.inspection.roof', message: 'Roof' }),
    Services: i18n._({ id: 'editor.inspection.services', message: 'Services' }),
    Cut: i18n._({ id: 'editor.inspection.cut', message: 'Cut' }),
    Explode: i18n._({ id: 'editor.inspection.explode', message: 'Explode' }),
    'X-ray': i18n._({ id: 'editor.inspection.xray', message: 'X-ray' }),
    Custom: i18n._({ id: 'editor.inspection.custom', message: 'Custom' }),
  }
  const button =
    'rounded-lg px-2.5 py-1 hover:bg-foreground/10 aria-pressed:bg-muted aria-pressed:text-foreground'
  return (
    <div
      className="pointer-events-auto absolute bottom-16 left-3 z-20 flex max-w-[calc(100%-24px)] flex-col items-start gap-2 text-foreground text-xs"
      data-bim-layers=""
    >
      {open && (
        <section
          aria-label={i18n._({ id: 'editor.inspection.panel', message: 'BIM layers' })}
          className="subtle-scrollbar max-h-[min(58vh,510px)] w-72 max-w-full overflow-auto rounded-2xl border border-border bg-background/95 p-3 shadow-lg backdrop-blur-lg"
          onWheel={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between">
            <strong>{i18n._({ id: 'editor.inspection.heading', message: '3D layers' })}</strong>
            <button
              type="button"
              aria-label={i18n._({ id: 'editor.inspection.close', message: 'Close layers' })}
              className={button}
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          <div className="mb-2 text-muted-foreground leading-4">{info.source}</div>
          {layers.map(({ name, ids: members }) => {
            const active = names.includes(name)
            return (
              <div className="flex items-center gap-1 rounded-lg hover:bg-foreground/5" key={name}>
                <button
                  type="button"
                  className="flex flex-1 items-center gap-2 py-1.5 text-left"
                  aria-pressed={active}
                  onClick={() =>
                    change('Custom', active ? names.filter((n) => n !== name) : [...names, name])
                  }
                >
                  <span
                    className="flex size-4 items-center justify-center rounded border border-border text-white"
                    style={{ background: active ? (colors[name] ?? '#64748b') : undefined }}
                  >
                    {active && <Check size={12} />}
                  </span>
                  {name}
                  <span className="ml-auto tabular-nums text-muted-foreground">
                    {members.length}
                  </span>
                </button>
                <button
                  type="button"
                  className={button}
                  aria-label={i18n._({
                    id: 'editor.inspection.onlyNamed',
                    message: 'Only {name}',
                    values: { name },
                  })}
                  onClick={() => change(name)}
                >
                  {i18n._({ id: 'editor.inspection.only', message: 'Only' })}
                </button>
              </div>
            )
          })}
          <input
            type="search"
            placeholder={i18n._({
              id: 'editor.inspection.find',
              message: 'Find in visible layers',
            })}
            aria-label={i18n._({ id: 'editor.inspection.find', message: 'Find in visible layers' })}
            className="mt-2 w-full rounded-lg border border-border bg-transparent px-2 py-1.5"
            value={query}
            onKeyDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              setLimit(24)
              setQuery(e.target.value)
            }}
          />
          {term && (
            <div className="max-h-32 overflow-auto">
              {!matches.length && (
                <p className="py-2">
                  {i18n._({ id: 'editor.inspection.empty', message: 'No matching objects' })}
                </p>
              )}
              {matches.slice(0, limit).map((n) => (
                <button
                  type="button"
                  key={n.id}
                  className="block w-full truncate rounded-lg px-2 py-1.5 text-left hover:bg-foreground/10"
                  aria-pressed={n.id === selected}
                  onClick={() => inspectPart(n)}
                >
                  {roomPrefix(n)}
                  {n.name ?? label(n)}
                </button>
              ))}
              {matches.length > limit && (
                <button type="button" className={button} onClick={() => setLimit(limit + 24)}>
                  {i18n._({ id: 'editor.inspection.more', message: 'Show more results' })}
                </button>
              )}
            </div>
          )}
          {node && ids?.includes(node.id) && (
            <div
              key={node.id}
              data-bim-selection=""
              ref={revealSelection}
              className="mt-2 border-border border-t pt-2 leading-5"
            >
              <strong>{node.name}</strong>
              <p className="capitalize">{label(node)}</p>
              {typeof evidence?.room === 'string' && <p>{evidence.room}</p>}
              {typeof live?.lengthM === 'number' && (
                <p>
                  {i18n._({ id: 'editor.inspection.length', message: 'Length' })}{' '}
                  {live.lengthM.toFixed(2)} m
                </p>
              )}
              {typeof evidence?.outsideDiameterM === 'number' && (
                <p>
                  {i18n._({ id: 'editor.inspection.diameter', message: 'Outside diameter' })}{' '}
                  {Math.round(evidence.outsideDiameterM * 1000)} mm
                </p>
              )}
              {typeof evidence?.basis === 'string' && <p>{evidence.basis}</p>}
              {live?.system && <p>{live.system}</p>}
              {[live?.material, live?.specification].filter(Boolean).join(' · ')}
              {evidence?.originalFaces && (
                <p>
                  {i18n._({
                    id: 'editor.inspection.simplified',
                    message: 'Simplified display mesh',
                  })}
                </p>
              )}
              {(evidence?.simplificationBoundsErrorM ?? 0) > 0.001 && (
                <p>
                  {i18n._({
                    id: 'editor.inspection.deviation',
                    message: 'Display extent differs by up to',
                  })}{' '}
                  {Math.ceil((evidence?.simplificationBoundsErrorM ?? 0) * 1000)} mm
                </p>
              )}
              {[...adjacent].map((id) => {
                const other = useScene.document.get(id)
                const layer = layers.find((l) => l.ids.includes(id))
                if (!other || !layer) return null
                return (
                  <button
                    key={id}
                    type="button"
                    className="block w-full truncate text-left text-blue-600 hover:underline"
                    onClick={() => {
                      if (!names.includes(layer.name)) change('Custom', [...names, layer.name])
                      inspectPart(other)
                    }}
                  >
                    {id === evidence?.host
                      ? i18n._({ id: 'editor.inspection.host', message: 'Host' })
                      : i18n._({ id: 'editor.inspection.connected', message: 'Connected' })}{' '}
                    · {other.name ?? label(other)}
                  </button>
                )
              })}
              {gaps.map((g) => (
                <p key={g.guid} className="text-amber-600">
                  {g.gapM > 0.001
                    ? i18n._({
                        id: 'editor.inspection.offset',
                        message: 'Source port offset {offset} mm',
                        values: { offset: Math.round(g.gapM * 1000) },
                      })
                    : i18n._({
                        id: 'editor.inspection.checkPort',
                        message: 'Check port orientation',
                      })}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
      {model.optionalServices && (
        <button
          type="button"
          className="rounded-full border border-border bg-background/95 px-3 py-2 shadow-sm hover:bg-muted"
          onClick={model.optionalServices.toggle}
        >
          {model.optionalServices.shown
            ? i18n._({ id: 'editor.inspection.hide', message: 'Hide' })
            : i18n._({ id: 'editor.inspection.show', message: 'Show' })}{' '}
          {model.optionalServices.label}
        </button>
      )}
      {mode === 'Cut' && ids && <CutControls ids={ids} />}
      {focus && (
        <div className="flex max-w-full flex-wrap items-center gap-2 rounded-2xl border border-border bg-background/95 p-2 shadow-md">
          {focus.parentKey && (
            <button
              type="button"
              className={button}
              onClick={() => {
                focusSystem(model.index?.byKey.get(focus.parentKey!) ?? null)
                frameBuilding(mode === 'Explode', mode === 'Site')
              }}
            >
              ↑ {model.index?.byKey.get(focus.parentKey!)?.name}
            </button>
          )}
          <strong className="max-w-56 truncate">{focus.name}</strong>
          <span>
            {i18n._({
              id: 'editor.inspection.parts',
              message: '{count} parts',
              values: { count: focus.ids.length },
            })}
          </span>
          <button
            type="button"
            className={button}
            onClick={() => {
              focusSystem(null)
              frameBuilding(mode === 'Explode', mode === 'Site')
            }}
          >
            {i18n._({ id: 'editor.inspection.exitSystem', message: 'Exit system' })}
          </button>
        </div>
      )}
      <div className="flex max-w-full flex-wrap items-center gap-1 rounded-2xl border border-border bg-background/95 p-1 shadow-md backdrop-blur-md">
        <button
          type="button"
          title={i18n._({ id: 'editor.inspection.frame', message: 'Frame building' })}
          aria-label={i18n._({ id: 'editor.inspection.frame', message: 'Frame building' })}
          className={button}
          onClick={() => frameBuilding(mode === 'Explode', mode === 'Site')}
        >
          <Scan size={15} />
        </button>
        <button
          type="button"
          className={`${button} flex items-center gap-1.5`}
          aria-expanded={open}
          onClick={() => {
            setViews(false)
            setOpen(!open)
          }}
        >
          <Layers size={14} />
          {i18n._({ id: 'editor.inspection.layers', message: 'Layers' })}
          <ChevronUp size={12} />
        </button>
        <Popover
          open={views}
          onOpenChange={(next) => {
            setViews(next)
            if (next) setOpen(false)
          }}
        >
          <PopoverTrigger asChild>
            <button
              className={`${button} flex items-center gap-1`}
              type="button"
              aria-label={i18n._({ id: 'editor.inspection.presets', message: 'View presets' })}
              aria-expanded={views}
            >
              {labels[mode] ?? mode} <ChevronUp size={12} />
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            className="flex w-36 flex-col p-1 text-xs"
            data-inspection-presets=""
          >
            {[...modes, 'All'].map((p) => (
              <button
                key={p}
                type="button"
                className="flex items-center justify-between rounded-lg px-2 py-1.5 text-left hover:bg-muted"
                aria-pressed={mode === p && !focus}
                onClick={() => {
                  setViews(false)
                  change(p)
                }}
              >
                {labels[p] ?? p}
                {mode === p && !focus && <Check size={13} />}
              </button>
            ))}
          </PopoverContent>
        </Popover>
        <button
          type="button"
          className={button}
          title={i18n._({
            id: 'editor.inspection.switch',
            message: 'Switch between whole-system and individual selection',
          })}
          onClick={() => useBimFocus.setState({ pick: pick === 'system' ? 'component' : 'system' })}
        >
          {i18n._({ id: 'editor.inspection.pick', message: 'Pick' })} ·{' '}
          {pick === 'system'
            ? i18n._({ id: 'editor.inspection.system', message: 'System' })
            : i18n._({ id: 'editor.inspection.part', message: 'Part' })}
        </button>
        {(model.showingResults || (!modes.includes(title) && title !== 'All')) && !focus && (
          <button
            type="button"
            className={`${button} flex items-center gap-1`}
            aria-label={
              model.showingResults
                ? i18n._({ id: 'editor.inspection.exitResults', message: 'Exit results' })
                : i18n._({ id: 'editor.inspection.restore', message: 'Restore building' })
            }
            onClick={() => {
              if (model.showingResults) {
                focusSystem(null)
                frameBuilding(mode === 'Explode', mode === 'Site')
              } else change('Building')
            }}
          >
            <RotateCcw size={12} />
            {model.showingResults
              ? i18n._({ id: 'editor.inspection.results', message: 'Results' })
              : (labels[title] ?? title)}
          </button>
        )}
      </div>
    </div>
  )
}
