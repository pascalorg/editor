'use client'

import { usePascalI18n } from '@pascal-app/core'
import { Play, Video } from 'lucide-react'
import { cn } from '../lib/cn'
import { FLOATING_ACTIVE } from '../lib/floating'
import { followResumable, useFollowPascal } from '../store/use-follow-pascal'
import { ActionButton } from './action-button'

/**
 * The toolbar's switch for Follow: the camera follows what the agent builds. Once the person takes
 * the camera mid-build the same button lowers and wears a play badge: one press goes back to
 * following. `turnRuns` holds that offer across the gaps between a turn's builds; `onlyToResume`
 * is for a bar with no room for the switch itself (the mobile dock), where it shows for the offer alone.
 */
export function FollowPascalToggle({
  className,
  tooltipClassName,
  turnRuns = false,
  onlyToResume = false,
}: {
  className?: string
  tooltipClassName?: string
  turnRuns?: boolean
  onlyToResume?: boolean
}) {
  const i18n = usePascalI18n()
  const on = useFollowPascal((state) => state.on)
  const setOn = useFollowPascal((state) => state.setOn)
  const resumable = useFollowPascal((state) => followResumable(state, turnRuns))
  const resume = useFollowPascal((state) => state.resume)
  if (onlyToResume && !resumable) return null
  return (
    <ActionButton
      // The switch is pressed or not; the way back is a plain action, not a pressed switch.
      aria-pressed={resumable ? undefined : on}
      className={cn(
        on && !resumable
          ? undefined
          : 'hover:bg-black/5 hover:text-violet-accent dark:hover:bg-white/8',
        className,
        // Following: raised, in the violet that marks agent state. Paused keeps the violet, lowered.
        on &&
          !resumable &&
          cn(FLOATING_ACTIVE, 'text-violet-accent hover:bg-raised dark:hover:bg-selected'),
        resumable && 'text-violet-accent',
      )}
      label={
        resumable
          ? i18n._({
              id: 'editor.actionMenu.followPascalPill.resumeFollowing',
              message: 'Resume following',
            })
          : on
            ? i18n._({
                id: 'editor.actionMenu.followPascalToggle.on',
                message: 'Follow the build: On',
              })
            : i18n._({
                id: 'editor.actionMenu.followPascalToggle.off',
                message: 'Follow the build: Off',
              })
      }
      onClick={() => (resumable ? resume() : setOn(!on))}
      size="icon"
      tooltipClassName={tooltipClassName}
      variant="ghost"
    >
      <span className="relative">
        <Video className="size-[18px]" />
        {resumable ? (
          <span className="-right-1 -bottom-1 absolute flex size-2.5 items-center justify-center rounded-full bg-violet-accent text-white">
            <Play className="size-1.5 fill-current" strokeWidth={0} />
          </span>
        ) : null}
      </span>
    </ActionButton>
  )
}
