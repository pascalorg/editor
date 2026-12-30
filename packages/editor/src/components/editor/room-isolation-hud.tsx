'use client'

import { usePascalI18n, useScene } from '@pascal-app/core'
import { resolveIsolatedRoom } from '@pascal-app/core/agent-operations'
import { useViewer } from '@pascal-app/viewer'
import { displayRoomName } from '@pascal-app/viewer/ui'
import { X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'

export function RoomIsolationHud() {
  const i18n = usePascalI18n()
  const isolatedZoneId = useViewer((s) => s.isolatedZoneId)
  const room = useScene(
    useShallow((s) => {
      const resolved = resolveIsolatedRoom(s.nodes, isolatedZoneId)
      return resolved ? { name: resolved.name ?? '', color: resolved.color ?? '' } : null
    }),
  )

  if (!room) return null

  const roomName =
    displayRoomName(room.name?.trim() ?? '', i18n) ||
    i18n._({ id: 'editor.roomIsolation.unnamed', message: 'Room' })

  return (
    <div
      className="pointer-events-none absolute bottom-[84px] left-3 z-50 flex"
      data-testid="room-isolation-hud"
    >
      <div
        aria-live="polite"
        className="pointer-events-auto flex items-center gap-2 rounded-full border border-border/60 bg-background/92 py-1 pr-1.5 pl-3 text-foreground text-xs shadow-elevation-4 backdrop-blur-xl"
        role="status"
      >
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full ring-1 ring-black/15 dark:ring-white/20"
          style={{ backgroundColor: room.color || '#3b82f6' }}
        />
        <span className="text-[11px] text-muted-foreground">
          {i18n._({ id: 'editor.roomIsolation.isolated', message: 'Isolated' })}
        </span>
        <span className="max-w-52 truncate font-medium text-foreground" title={roomName}>
          {roomName}
        </span>
        <span aria-hidden="true" className="h-3.5 w-px bg-border/60" />
        <button
          aria-label={i18n._({
            id: 'editor.roomIsolation.exitFor',
            message: 'Exit isolation for {roomName}',
            values: { roomName },
          })}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-medium text-[11px] text-muted-foreground transition-colors hover:bg-black/6 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/10"
          onClick={() => useViewer.getState().setIsolatedZone(null)}
          title={i18n._({
            id: 'editor.roomIsolation.exitHint',
            message: 'Exit room isolation (/ or Esc)',
          })}
          type="button"
        >
          <span>{i18n._({ id: 'editor.roomIsolation.exit', message: 'Exit (/)' })}</span>
          <X aria-hidden="true" className="h-3 w-3" />
        </button>
      </div>
    </div>
  )
}
