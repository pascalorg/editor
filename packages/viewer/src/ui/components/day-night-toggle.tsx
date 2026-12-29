'use client'

import { usePascalI18n } from '@pascal-app/core'
import { Pause, Play } from 'lucide-react'
import useViewer from '../../store/use-viewer'
import { cn } from '../lib/cn'

/** Starts and pauses the sun's run through whole days. `labelled` writes it out beside the icon. */
export function DayNightToggle({
  className,
  labelled = false,
}: {
  className?: string
  labelled?: boolean
}) {
  const i18n = usePascalI18n()
  const cycling = useViewer((s) => s.dayNightCycle)
  const Icon = cycling ? Pause : Play
  const action = cycling
    ? i18n._({ id: 'viewer.daylight.cycle.pause', message: 'Pause day and night' })
    : i18n._({ id: 'viewer.daylight.cycle.play', message: 'Play day and night' })
  return (
    <button
      aria-label={action}
      className={cn(
        'flex items-center gap-1.5 rounded-full px-2 transition-colors',
        cycling
          ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        className,
      )}
      onClick={() => useViewer.getState().toggleDayNightCycle()}
      title={labelled ? undefined : action}
      type="button"
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {labelled ? action : null}
    </button>
  )
}
