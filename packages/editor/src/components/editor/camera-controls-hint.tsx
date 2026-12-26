'use client'

import { Icon } from '@iconify/react'
import { type MessageDescriptor, usePascalI18n } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { FLOATING_SURFACE, Tooltip, TooltipContent, TooltipTrigger } from '@pascal-app/viewer/ui'
import { type HINT_KEY_NAMES, toolHintKey, toolHintKeyDescriptor } from '../../i18n/node-messages'
import { cn } from '../../lib/utils'
import { type CameraHintAction, useCameraHintFocus } from '../../store/use-camera-hint-focus'
import useEditor from '../../store/use-editor'
import { TOP_MENU_CLEARANCE } from '../ui/action-menu/placement'

const CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY = 'editor-camera-controls-hint-dismissed:v1'

type ShortcutKey = {
  value: string
}

type CameraControlHint = {
  action: CameraHintAction
  keys: ShortcutKey[]
  alternativeKeys?: ShortcutKey[]
}

const CAMERA_CONTROL_HINTS: CameraControlHint[] = [
  {
    action: 'Pan',
    keys: [{ value: 'Space' }, { value: 'Left click' }],
    alternativeKeys: [{ value: 'Middle click' }],
  },
  { action: 'Rotate', keys: [{ value: 'Right click' }] },
  { action: 'Zoom', keys: [{ value: 'Scroll' }] },
]

const CAMERA_SHORTCUT_KEY_META: Record<
  string,
  { icon?: string; label: MessageDescriptor; text?: string }
> = {
  'Left click': {
    icon: 'ph:mouse-left-click-fill',
    label: hintKeyName('Left click'),
  },
  'Middle click': {
    icon: 'qlementine-icons:mouse-middle-button-16',
    label: hintKeyName('Middle click'),
  },
  'Right click': {
    icon: 'ph:mouse-right-click-fill',
    label: hintKeyName('Right click'),
  },
  Scroll: {
    icon: 'qlementine-icons:mouse-middle-button-16',
    label: hintKeyName('Scroll wheel'),
  },
  Space: {
    icon: 'lucide:space',
    label: hintKeyName('Space'),
  },
}

export function readCameraControlsHintDismissed(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    return window.localStorage.getItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeCameraControlsHintDismissed(dismissed: boolean) {
  if (typeof window === 'undefined') {
    return
  }

  try {
    if (dismissed) {
      window.localStorage.setItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY, '1')
      return
    }

    window.localStorage.removeItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY)
  } catch {}
}

/** Key names shared with the tool HUD (`editor.toolHint.key.*`). */
function hintKeyName(key: (typeof HINT_KEY_NAMES)[number]): MessageDescriptor {
  return toolHintKeyDescriptor(key) ?? { id: key, message: key }
}

const CAMERA_HINT_ACTION_LABELS: Record<CameraHintAction, MessageDescriptor> = {
  Pan: /* i18n */ { id: 'editor.cameraHint.pan', message: 'Pan' },
  Rotate: /* i18n */ { id: 'editor.cameraHint.rotate', message: 'Rotate' },
  Zoom: /* i18n */ { id: 'editor.cameraHint.zoom', message: 'Zoom' },
}

function InlineShortcutKey({ shortcutKey }: { shortcutKey: ShortcutKey }) {
  const i18n = usePascalI18n()
  const entry = CAMERA_SHORTCUT_KEY_META[shortcutKey.value]
  const meta = entry ? { ...entry, label: i18n._(entry.label) } : undefined

  if (meta?.icon) {
    return (
      <span
        aria-label={meta.label}
        className="inline-flex items-center text-foreground/90"
        role="img"
        title={meta.label}
      >
        <Icon aria-hidden="true" color="currentColor" height={16} icon={meta.icon} width={16} />
        <span className="sr-only">{meta.label}</span>
      </span>
    )
  }

  return (
    <span className="font-medium text-[11px] text-foreground/90">
      {meta?.text ?? toolHintKey(shortcutKey.value, i18n)}
    </span>
  )
}

function ShortcutSequence({ keys }: { keys: ShortcutKey[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {keys.map((key, index) => (
        <div className="flex items-center gap-1" key={`${key.value}-${index}`}>
          {index > 0 ? <span className="text-[10px] text-dim-foreground">+</span> : null}
          <InlineShortcutKey shortcutKey={key} />
        </div>
      ))}
    </div>
  )
}

function CameraControlHintItem({ hint }: { hint: CameraControlHint }) {
  const i18n = usePascalI18n()
  return (
    <div className="flex min-w-0 flex-col items-center gap-1.5 px-4 text-center first:pl-0 last:pr-0">
      <span className="font-medium text-[11px] text-dim-foreground">
        {i18n._(CAMERA_HINT_ACTION_LABELS[hint.action])}
      </span>
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        <ShortcutSequence keys={hint.keys} />
        {hint.alternativeKeys ? (
          <>
            <span className="text-[10px] text-dim-foreground">/</span>
            <ShortcutSequence keys={hint.alternativeKeys} />
          </>
        ) : null}
      </div>
    </div>
  )
}

/**
 * How the camera moves with a mouse. Not shown where the main pointer is a finger, and only its close
 * button takes the pointer: what is under the rest is still drawn on.
 */
export function ViewerCanvasControlsHint({
  belowTopMenu = false,
  onDismiss,
}: {
  belowTopMenu?: boolean
  onDismiss: () => void
}) {
  const i18n = usePascalI18n()
  const all = CAMERA_CONTROL_HINTS
  // A host teaching one gesture at a time narrows this to the one it is asking
  // for, and to nothing once it is done. Null — the default — is all of them.
  const focus = useCameraHintFocus((state) => state.actions)
  // What is selected has its action menu over it, which can stand right where the hint does.
  const selected = useViewer((state) => state.selection.selectedIds.length > 0)
  const room = useEditor((state) => state.room !== null)
  const hints =
    focus === null
      ? selected || room
        ? []
        : all
      : all.filter((hint) => focus.includes(hint.action))

  if (hints.length === 0) {
    return null
  }

  return (
    <div
      className={cn(
        'pointer-events-none absolute left-1/2 z-40 [@media(pointer:coarse)]:hidden max-w-[calc(100%-2rem)] -translate-x-1/2',
        !belowTopMenu && 'top-14',
      )}
      style={belowTopMenu ? { top: TOP_MENU_CLEARANCE } : undefined}
    >
      <section
        aria-label={i18n._({ id: 'editor.cameraControlsHint', message: 'Camera controls hint' })}
        className={cn('flex items-start gap-3 rounded-[12px] px-3.5 py-2.5', FLOATING_SURFACE)}
      >
        <div
          className="grid min-w-0 flex-1 items-start divide-x divide-border"
          style={{ gridTemplateColumns: `repeat(${hints.length}, minmax(0, 1fr))` }}
        >
          {hints.map((hint) => (
            <CameraControlHintItem hint={hint} key={hint.action} />
          ))}
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={i18n._({
                id: 'editor.dismissCameraControlsHint',
                message: 'Dismiss camera controls hint',
              })}
              className="pointer-events-auto flex h-5 shrink-0 items-center justify-center self-center border-border border-l pl-3 text-dim-foreground transition-colors hover:text-foreground"
              onClick={onDismiss}
              type="button"
            >
              <Icon
                aria-hidden="true"
                color="currentColor"
                height={14}
                icon="lucide:x"
                width={14}
              />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8}>
            {i18n._({ id: 'editor.dismiss', message: 'Dismiss' })}
          </TooltipContent>
        </Tooltip>
      </section>
    </div>
  )
}
