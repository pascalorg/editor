'use client'

import { usePascalI18n, useScene } from '@pascal-app/core'
import { NewerSceneVersionError } from '@pascal-app/core/scene-migrations'
import { SceneLoadFailed } from '@pascal-app/viewer/ui'

export function SceneUpgradeNotice() {
  const i18n = usePascalI18n()
  const held = useScene((state) => state.quarantine)
  if (!held || Object.keys(held.nodes).length === 0) return null
  return (
    <div
      className="pointer-events-auto absolute left-1/2 top-16 z-40 max-w-md -translate-x-1/2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-950 shadow"
      role="status"
    >
      {i18n._({
        id: 'editor.sceneUpgradeNotice.objectsKept',
        message: 'Some objects could not be upgraded. They are hidden and kept in the file.',
      })}
    </div>
  )
}

export function SceneLoadFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof Error && 'code' in error && error.code === 'newer_scene_version') {
    return (
      <div
        className="absolute inset-0 flex items-center justify-center bg-background px-6 text-center text-sm"
        role="alert"
      >
        {new NewerSceneVersionError().message}
      </div>
    )
  }
  if (error instanceof Error && 'code' in error && error.code === 'scene_objects_held') {
    return (
      <div
        className="absolute inset-0 flex items-center justify-center bg-background px-6 text-center text-sm"
        role="alert"
      >
        Scene objects could not be upgraded.
      </div>
    )
  }
  return <SceneLoadFailed className="bg-background" onRetry={onRetry} />
}
