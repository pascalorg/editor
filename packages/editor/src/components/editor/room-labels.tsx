'use client'

import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  queryNodes,
  roomFloorElevation,
  sceneRegistry,
  sceneRoles,
  usePascalI18n,
  useScene,
  useSceneNodeSelector,
  type ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  RoomLabelAnchor3D,
  type RoomLabelEntry,
  type RoomLabelSelection,
  RoomPillChip,
  RoomPillDetail,
  RoomPillsLayer2D,
  RoomPillsLayer3D,
  roomLabelEntries,
  roomLabelsVisible,
  selectionModifiersFromEvent,
  useFadePresence,
  zoneLabel,
} from '@pascal-app/viewer/ui'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Vector3 } from 'three'
import { useShallow } from 'zustand/react/shallow'
import { useRoomRecords } from '../../hooks/use-selected-room'
import { clickZoneArea, hoverZoneArea, leaveZoneArea } from '../../lib/room-zone-routing'
import useEditor from '../../store/use-editor'
import useInteractionScope from '../../store/use-interaction-scope'
import { isViewVisible, VIEW_2D, VIEW_3D } from '../../store/view-layout'

export type RoomLabelVisibilityState = RoomLabelSelection & {
  phase: string
  mode: string
  scopeIdle: boolean
  room: unknown
  isCaptureMode: boolean
  isThumbnailCapture: boolean
}

/**
 * In the editor, the pills are the resting view of a level only inside the
 * building with the select tool idle: a room kept, a capture or a gesture in
 * flight takes them away too.
 */
export function editorRoomLabelsVisible(state: RoomLabelVisibilityState): boolean {
  return (
    state.phase === 'building' &&
    state.mode === 'select' &&
    state.scopeIdle &&
    !state.room &&
    !state.isCaptureMode &&
    !state.isThumbnailCapture &&
    roomLabelsVisible(state)
  )
}

function useRoomLabelsVisible() {
  const [isThumbnailCapture, setThumbnailCapture] = useState(false)
  useEffect(() => {
    const hide = () => setThumbnailCapture(true)
    const restore = () => setThumbnailCapture(false)
    emitter.on('thumbnail:before-capture', hide)
    emitter.on('thumbnail:after-capture', restore)
    return () => {
      emitter.off('thumbnail:before-capture', hide)
      emitter.off('thumbnail:after-capture', restore)
    }
  }, [])
  const editor = useEditor(
    useShallow((s) => ({
      phase: s.phase,
      mode: s.mode,
      room: s.room,
      isCaptureMode: s.isCaptureMode,
    })),
  )
  const scopeIdle = useInteractionScope((s) => s.scope.kind === 'idle')
  const zoneId = useViewer((s) => s.selection.zoneId)
  const focusedUnitId = useViewer((s) => s.focusedUnitId)
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const selectedTypes = useScene(
    useShallow((s) =>
      selectedIds.map((id) => (s.nodes[id as AnyNodeId] as AnyNode | undefined)?.type),
    ),
  )
  return editorRoomLabelsVisible({
    ...editor,
    scopeIdle,
    zoneId,
    focusedUnitId,
    selectedTypes,
    isThumbnailCapture,
  })
}

/**
 * One pill layer per level: the current level's fades in, a level just left
 * fades out over the next one, then unmounts.
 */
function useFadingLevels(levelId: string | null, visible: boolean) {
  const [levels, setLevels] = useState<string[]>([])
  useEffect(() => {
    if (levelId && visible) {
      setLevels((previous) => (previous.includes(levelId) ? previous : [...previous, levelId]))
    }
  }, [levelId, visible])
  const drop = useCallback(
    (id: string) => setLevels((previous) => previous.filter((level) => level !== id)),
    [],
  )
  return { levels, drop }
}

function useRoomLabelEntries(levelId: string | null): RoomLabelEntry[] {
  const rooms = useRoomRecords(levelId)
  const zones = useScene(
    useShallow((s) =>
      levelId ? queryNodes<ZoneNode>(s.nodes, { type: 'zone', parentId: levelId }) : [],
    ),
  )
  // Entries whose outline is unchanged keep their identity, so each label keeps its placement.
  const previous = useRef<RoomLabelEntry[] | undefined>(undefined)
  return useMemo(() => {
    previous.current = roomLabelEntries(rooms, zones, previous.current)
    return previous.current
  }, [rooms, zones])
}

function useLabelZone(zoneId: string) {
  const zone = useScene((s) => s.nodes[zoneId as AnyNodeId] as ZoneNode | undefined)
  return zone && zone.visible !== false ? zone : null
}

/**
 * One room's pill in the editor. Hover and click take the same rule as the
 * zone's area in the plan (`hoverZoneArea`, `clickZoneArea`); only the pill
 * itself takes the pointer.
 */
const RoomPill = memo(function RoomPill({
  entry,
  view,
  elements,
}: {
  entry: RoomLabelEntry
  view: '2d' | '3d'
  elements: Map<string, HTMLElement>
}) {
  const i18n = usePascalI18n()
  const zone = useLabelZone(entry.zoneId)
  const handleClick = useCallback(
    (event: Parameters<typeof selectionModifiersFromEvent>[0]) =>
      clickZoneArea(entry.zoneId, selectionModifiersFromEvent(event)),
    [entry.zoneId],
  )
  const handleHover = useCallback(
    (event: Parameters<typeof selectionModifiersFromEvent>[0]) =>
      hoverZoneArea(entry.zoneId, selectionModifiersFromEvent(event)),
    [entry.zoneId],
  )
  const handleLeave = useCallback(() => leaveZoneArea(entry.zoneId), [entry.zoneId])
  // A pill that disappears under the cursor (its click selected something)
  // fires no leave: end the hover it set.
  useEffect(() => () => leaveZoneArea(entry.zoneId), [entry.zoneId])
  if (!zone) return null
  return (
    <RoomPillChip
      areaM2={entry.area}
      color={zone.color}
      elements={elements}
      name={zoneLabel(zone, i18n)}
      onClick={handleClick}
      onHover={handleHover}
      onLeave={handleLeave}
      view={view}
      zoneId={entry.zoneId}
    />
  )
})

function RoomDetail({ entry, view }: { entry: RoomLabelEntry; view: '2d' | '3d' }) {
  const i18n = usePascalI18n()
  const zone = useLabelZone(entry.zoneId)
  if (!zone) return null
  return (
    <RoomPillDetail
      areaM2={entry.area}
      color={zone.color}
      name={zoneLabel(zone, i18n)}
      view={view}
      zoneId={entry.zoneId}
    />
  )
}

const renderDetail2D = (entry: RoomLabelEntry) => <RoomDetail entry={entry} view="2d" />
const renderDetail3D = (entry: RoomLabelEntry) => <RoomDetail entry={entry} view="3d" />
const renderLabel2D = (entry: RoomLabelEntry, elements: Map<string, HTMLElement>) => (
  <RoomPill elements={elements} entry={entry} view="2d" />
)
const renderLabel3D = (
  entry: RoomLabelEntry,
  anchors: Map<string, Vector3>,
  elements: Map<string, HTMLElement>,
) => <EditorRoomLabel3D anchors={anchors} elements={elements} entry={entry} />

/** Light name-and-area pills over each room and drawn zone of the active level. */
export function RoomLabels3D() {
  const levelId = useViewer((s) => s.selection.levelId)
  const sceneShown = useEditor((s) => isViewVisible(s, VIEW_3D))
  // In element-first 3D views the projected HTML labels can cover the
  // exterior openings. The plan and room list keep their normal targets.
  const elementPicking = useSceneNodeSelector((nodes) => {
    const level = levelId ? nodes[levelId as AnyNodeId] : undefined
    if (!sceneRoles.level.node(level)) return false
    return level.children.some((id) => {
      const node = nodes[id as AnyNodeId]
      return (
        sceneRoles.wall.node(node) &&
        (node.metadata as { selection3d?: string } | null)?.selection3d === 'element'
      )
    })
  })
  const visible = useRoomLabelsVisible() && sceneShown && !elementPicking
  const { levels, drop } = useFadingLevels(levelId, visible)
  return levels.map((id) => (
    <LevelRoomLabels3D key={id} levelId={id} onGone={drop} shown={visible && id === levelId} />
  ))
}

function LevelRoomLabels3D({
  levelId,
  shown,
  onGone,
}: {
  levelId: string
  shown: boolean
  onGone: (levelId: string) => void
}) {
  const handleGone = useCallback(() => onGone(levelId), [levelId, onGone])
  const levelObject = useCallback(() => sceneRegistry.nodes.get(levelId), [levelId])
  const present = useFadePresence(shown, handleGone)
  const entries = useRoomLabelEntries(present ? levelId : null)
  if (!present) return null
  return (
    <RoomPillsLayer3D
      entries={entries}
      levelObject={levelObject}
      renderDetail={renderDetail3D}
      renderLabel={renderLabel3D}
      shown={shown}
    />
  )
}

const EditorRoomLabel3D = memo(function EditorRoomLabel3D({
  entry,
  anchors,
  elements,
}: {
  entry: RoomLabelEntry
  anchors: Map<string, Vector3>
  elements: Map<string, HTMLElement>
}) {
  const floorY = useScene((s) => roomFloorElevation(s.nodes, entry.zoneId))
  return (
    <RoomLabelAnchor3D anchors={anchors} entry={entry} floorY={floorY}>
      <RoomPill elements={elements} entry={entry} view="3d" />
    </RoomLabelAnchor3D>
  )
})

/** The same pills over the 2D plan, for the plan's active level. */
export function RoomLabels2D({ levelId }: { levelId: string | null }) {
  const planShown = useEditor((s) => isViewVisible(s, VIEW_2D))
  const visible = useRoomLabelsVisible() && planShown
  const { levels, drop } = useFadingLevels(levelId, visible)
  return levels.map((id) => (
    <LevelRoomLabels2D key={id} levelId={id} onGone={drop} shown={visible && id === levelId} />
  ))
}

function LevelRoomLabels2D({
  levelId,
  shown,
  onGone,
}: {
  levelId: string
  shown: boolean
  onGone: (levelId: string) => void
}) {
  const handleGone = useCallback(() => onGone(levelId), [levelId, onGone])
  const present = useFadePresence(shown, handleGone)
  const entries = useRoomLabelEntries(present ? levelId : null)
  if (!present) return null
  return (
    <RoomPillsLayer2D
      entries={entries}
      renderDetail={renderDetail2D}
      renderLabel={renderLabel2D}
      shown={shown}
    />
  )
}
