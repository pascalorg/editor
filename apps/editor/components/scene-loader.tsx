'use client'

// Node registry bootstrap is loaded once at the root via
// `<ClientBootstrap>` in `app/layout.tsx` — no per-page side-effect
// import here.
import { type MessageDescriptor, usePascalI18n, useScene } from '@pascal-app/core'
import {
  applySceneGraphToEditor,
  Editor,
  ItemsPanel,
  type SceneGraph,
  type SidebarTab,
  type SnapshotCameraData,
} from '@pascal-app/editor'
import { PascalWebXRButton } from '@webxr/plugin/pascal-editor'
import { Hammer, Layers, Package, Palette, Settings } from 'lucide-react'
import Image from 'next/image'
import { useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PoolSectionBanner } from '@/components/pool-section-banner'
import { countGraphNodes, isEmptyGraphOverwrite } from '@/lib/empty-graph-guard'
import { useLocalArtifactStore } from '@/lib/local-artifact-store'
import {
  conflictVersionOf,
  createPendingSave,
  createSaveConflictTracker,
  createWriteQueue,
  reloadEditor,
  sendRename,
} from '@/lib/save-conflict'
import {
  isPendingSceneGraphEcho,
  type PersistedSceneGraph,
  sceneGraphSignature,
} from '@/lib/scene-signature'
import { downloadSnapshot } from '@/lib/snapshot-download'
import { useThumbnailAutosave } from '@/lib/use-thumbnail-autosave'
import { BuildTab } from './build-tab'
import { EditorNavbar } from './editor-navbar'
import { KitchenCommands } from './kitchen-browser'
import { PaintPanel } from './paint-panel'
import { EditorViewerToolbarLeft, EditorViewerToolbarRight } from './viewer-toolbar'
import { useWebXRFeature, useWebXRInstalled, WebXRFeatureRuntime } from './webxr-feature-gate'

export interface SceneMeta {
  id: string
  name: string
  projectId: string | null
  thumbnailUrl: string | null
  version: number
  createdAt: string
  updatedAt: string
  ownerId: string | null
  sizeBytes: number
  nodeCount: number
}

// The open-source editor only ships the built-in catalog (no uploaded items),
// so the item source chips and tag filters add nothing — drop them and keep
// the panel to plain categories.
function EditorItemsPanel() {
  return <ItemsPanel showSourceFilter={false} showTagFilters={false} />
}

const SIDEBAR_TABS: (Omit<SidebarTab, 'label'> & {
  label: MessageDescriptor
  component: React.ComponentType
})[] = [
  {
    id: 'site',
    label: /* i18n */ { id: 'app.sceneLoader.scene', message: 'Scene' },
    component: () => null, // Built-in SitePanel handles this
    mobileDefaultSnap: 0.5,
    mobileIcon: <Layers className="h-5 w-5" />,
    icon: (
      <Image
        alt=""
        className="h-8 w-8 object-contain"
        height={32}
        src="/icons/scene.webp"
        width={32}
      />
    ),
  },
  {
    id: 'build',
    label: /* i18n */ { id: 'app.sceneLoader.build', message: 'Build' },
    component: BuildTab,
    mobileDefaultSnap: 0.5,
    mobileIcon: <Hammer className="h-5 w-5" />,
    icon: (
      <Image
        alt=""
        className="h-8 w-8 object-contain"
        height={32}
        src="/icons/build.webp"
        width={32}
      />
    ),
  },
  {
    id: 'paint',
    label: /* i18n */ { id: 'app.sceneLoader.paint', message: 'Paint' },
    component: PaintPanel,
    mobileDefaultSnap: 0.5,
    mobileIcon: <Palette className="h-5 w-5" />,
    icon: (
      <Image
        alt=""
        className="h-8 w-8 object-contain"
        height={32}
        src="/icons/paint.webp"
        width={32}
      />
    ),
  },
  {
    id: 'items',
    label: /* i18n */ { id: 'app.sceneLoader.items', message: 'Items' },
    component: EditorItemsPanel,
    mobileDefaultSnap: 0.5,
    mobileIcon: <Package className="h-5 w-5" />,
    icon: (
      <Image
        alt=""
        className="h-8 w-8 object-contain"
        height={32}
        src="/icons/couch.webp"
        width={32}
      />
    ),
  },
  {
    id: 'settings',
    label: /* i18n */ { id: 'app.sceneLoader.settings', message: 'Settings' },
    component: () => null,
    mobileDefaultSnap: 0.5,
    mobileIcon: <Settings className="h-5 w-5" />,
    icon: (
      <Image
        alt=""
        className="h-8 w-8 object-contain"
        height={32}
        src="/icons/settings.webp"
        width={32}
      />
    ),
  },
]

interface SceneLoaderProps {
  initialScene: SceneGraph
  meta: SceneMeta
}

interface LiveSceneEvent {
  eventId: number
  sceneId: string
  version: number
  kind: string
  createdAt: string
  graph: PersistedSceneGraph
}

/**
 * `?disable=postFx` is read at post-processing module load, so it only takes
 * effect on a full page load. Reading it here as well lets the flag survive a
 * client-side navigation, since `disablePostFx` is a live prop.
 */
function isLightPreviewQuery(searchParams: URLSearchParams): boolean {
  const disable = searchParams.get('disable') ?? ''
  return disable.split(',').some((p) => p.trim() === 'postFx')
}

export function SceneLoader(props: SceneLoaderProps) {
  const webXRInstalled = useWebXRInstalled()
  // The editor follows its host's `.dark` class, and this app keeps the editor
  // dark: the page root carries it from the first paint, and <body> for the
  // menus and dialogs the editor portals there.
  useEffect(() => {
    document.body.classList.add('dark')
    return () => document.body.classList.remove('dark')
  }, [])
  return (
    <WebXRFeatureRuntime enabled={webXRInstalled}>
      <SceneEditor {...props} />
    </WebXRFeatureRuntime>
  )
}

function SceneEditor({ initialScene, meta: initialMeta }: SceneLoaderProps) {
  const i18n = usePascalI18n()
  const catalogVersion = i18n.getVersion()
  // biome-ignore lint/correctness/useExhaustiveDependencies: labels re-translate on a locale switch or a late registerMessages
  const sidebarTabs = useMemo(
    () => SIDEBAR_TABS.map((tab) => ({ ...tab, label: i18n._(tab.label) })),
    [i18n, catalogVersion],
  )
  // A rename must reach the autosave body, which sends `meta.name`.
  const [renamedTo, setRenamedTo] = useState<string | null>(null)
  const meta = useMemo(
    () => (renamedTo === null ? initialMeta : { ...initialMeta, name: renamedTo }),
    [initialMeta, renamedTo],
  )
  const vr = useWebXRFeature()
  useLocalArtifactStore()
  useThumbnailAutosave({ sceneId: meta.id, enabled: true })
  const searchParams = useSearchParams()
  // The version saves are sent against, and whether a refused save needs the conflict prompt:
  // only when the editor is not already showing the version that won (`lib/save-conflict.ts`).
  // It also keeps the name a save sends: a rename moves it with the version, before the next
  // render, so a save started in between cannot write the old name back at the new version.
  const [conflictTracker] = useState(() => createSaveConflictTracker(meta.version, meta.name))
  // Counts renames: only the latest is sent again after a refusal, or reports an error.
  const renameCountRef = useRef(0)
  // This editor's saves and renames go out one at a time, each against the version the one before
  // it stored: sent side by side, both carry the same `If-Match`, and the one that lands second is
  // refused by the editor's own write, which would raise the conflict prompt for nothing.
  const [oneWriteAtATime] = useState(createWriteQueue)
  const [pendingSave] = useState(() =>
    createPendingSave<import('@pascal-app/core/document').SerializedScene>(),
  )
  // A rename refused while the editor was behind: sent again once the live feed brings the write
  // that won (the prompt then closes), unless a newer rename started meanwhile.
  const pendingRenameRef = useRef<{ name: string; rename: number } | null>(null)
  const handleRenameRef = useRef<(name: string) => Promise<void>>(async () => {})
  // Node count of the graph the server is known to hold. Guards against the
  // autosave wipe class: a save fired from a not-yet-hydrated (empty) editor
  // store must never overwrite a populated server copy.
  const serverNodeCountRef = useRef(meta.nodeCount)
  const lastRemoteGraphJsonRef = useRef<string | null>(null)
  const pendingGraphSignaturesRef = useRef(new Set<string>())
  const suppressRemoteSaveUntilRef = useRef(0)
  const [conflict, setConflict] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const lightPreview = isLightPreviewQuery(searchParams)

  const handleLoad = useCallback(async () => initialScene, [initialScene])

  const handleRename = useCallback(
    async (name: string) => {
      const send = () =>
        fetch(`/api/scenes/${meta.id}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(conflictTracker.saveVersion),
          },
          body: JSON.stringify({ name }),
        })
      const rename = ++renameCountRef.current
      const isLatest = () => renameCountRef.current === rename
      pendingRenameRef.current = null
      try {
        const response = await oneWriteAtATime(() => sendRename(send, conflictTracker, isLatest))
        if (response === 'refused') {
          if (isLatest()) pendingRenameRef.current = { name, rename }
          setConflict(conflictTracker.open)
          return
        }
        if (response === 'superseded') return
        if (response === 'raced') {
          if (isLatest())
            setSaveError('Rename failed: the scene changed meanwhile, please try again')
          return
        }
        if (!response.ok) {
          if (isLatest()) setSaveError(`Rename failed (${response.status})`)
          return
        }
        const next = (await response.json()) as SceneMeta
        // In the server's order: a newer graph or rename may have landed while this was in flight.
        conflictTracker.stored(next.version, next.name)
        setRenamedTo(conflictTracker.name)
        if (isLatest()) setSaveError(null)
      } catch (error) {
        if (isLatest()) setSaveError(error instanceof Error ? error.message : 'Rename failed')
      }
    },
    [meta.id, conflictTracker, oneWriteAtATime],
  )
  handleRenameRef.current = handleRename

  const saveScene = useCallback(
    async (
      scene: import('@pascal-app/core/document').SerializedScene,
      options?: { keepalive?: boolean },
    ) => {
      const graphJson = scene.json
      const isRecentRemoteApply = Date.now() < suppressRemoteSaveUntilRef.current
      if (lastRemoteGraphJsonRef.current === graphJson) {
        lastRemoteGraphJsonRef.current = null
        suppressRemoteSaveUntilRef.current = 0
        return
      }
      if (isRecentRemoteApply) return

      // Wipe guard: never PUT an empty graph over a populated server copy.
      // An empty serialization here means the editor store was not hydrated
      // (load in flight or failed), not that the user deleted everything.
      const outgoingNodeCount = scene.nodeCount
      if (isEmptyGraphOverwrite(outgoingNodeCount, serverNodeCountRef.current)) {
        console.error(
          `[scene-loader] Blocked autosave: refusing to overwrite scene ${meta.id} ` +
            `(${serverNodeCountRef.current} nodes on the server) with an empty graph.`,
        )
        setSaveError('Autosave blocked: the editor tried to save an empty scene')
        return
      }

      pendingGraphSignaturesRef.current.add(graphJson)
      try {
        const response = await fetch(`/api/scenes/${meta.id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(conflictTracker.saveVersion),
          },
          body: new Blob(
            ['{"name":', JSON.stringify(conflictTracker.name), ',"graph":', graphJson, '}'],
            {
              type: 'application/json',
            },
          ),
          // `keepalive` lets the request outlive a page unload (the autosave
          // flush on refresh/close). Browsers cap keepalive bodies at 64KB, so
          // only the unload flush opts in — normal debounced saves omit it and
          // can carry arbitrarily large scenes.
          keepalive: options?.keepalive,
        })

        if (response.status === 409) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null
          if (body?.error === 'empty_graph_rejected') {
            // Server-side wipe guard (defense in depth behind the client-side
            // check above) — not a concurrent-session conflict.
            console.error(
              `[scene-loader] Server rejected an empty-graph save for scene ${meta.id}.`,
            )
            setSaveError('Autosave blocked: the editor tried to save an empty scene')
            return
          }
          // No prompt when the write that beat this save (an agent's, another tab's) already
          // reached the editor over the live connection and replaced its scene.
          conflictTracker.refused(conflictVersionOf(body))
          setConflict(conflictTracker.open)
          return
        }

        if (!response.ok) {
          setSaveError(`Save failed (${response.status})`)
          return
        }

        const next = (await response.json()) as SceneMeta
        if (next.version >= conflictTracker.saveVersion) {
          conflictTracker.stored(next.version)
          serverNodeCountRef.current = next.nodeCount
        }
        setSaveError(null)
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'Save failed')
      } finally {
        pendingGraphSignaturesRef.current.delete(graphJson)
      }
    },
    [meta.id, conflictTracker],
  )

  const handleSave = useCallback(
    (
      scene: import('@pascal-app/core/document').SerializedScene,
      options?: { keepalive?: boolean },
    ) => {
      if (options?.keepalive) {
        // The unload flush goes at once (the page is leaving and cannot wait its turn) with the
        // newest graph, which it claims: nothing queued sends an older one after it.
        pendingSave.take()
        return saveScene(scene, options)
      }
      pendingSave.offer(scene)
      return oneWriteAtATime(async () => {
        const newest = pendingSave.take()
        if (newest) await saveScene(newest)
      })
    },
    [saveScene, oneWriteAtATime, pendingSave],
  )

  useEffect(() => {
    const source = new EventSource(`/api/scenes/${meta.id}/events`)

    source.addEventListener('scene', (event) => {
      let payload: LiveSceneEvent
      try {
        payload = JSON.parse((event as MessageEvent<string>).data) as LiveSceneEvent
      } catch {
        return
      }
      if (payload.sceneId !== meta.id) return
      if (payload.version <= conflictTracker.saveVersion) return

      const nodeCount = countGraphNodes(payload.graph)
      // SSE can deliver our save before its HTTP response. Reapplying that
      // graph would reset tools and selection while the user keeps editing.
      if (isPendingSceneGraphEcho(payload.graph, pendingGraphSignaturesRef.current)) {
        conflictTracker.stored(payload.version)
        serverNodeCountRef.current = nodeCount
        return
      }
      const previousRemoteGraph = lastRemoteGraphJsonRef.current
      const previousSuppressUntil = suppressRemoteSaveUntilRef.current
      lastRemoteGraphJsonRef.current = sceneGraphSignature(payload.graph)
      suppressRemoteSaveUntilRef.current = Date.now() + 2500
      // A failure once the editor's scene was replaced (a new load, `hydrationId`) leaves the new
      // graph, at least partly, in the editor: its version counts as shown, and the next save does
      // not raise the prompt for a write already on screen. One before it (a scene from a newer
      // Pascal, a graph that cannot be prepared) leaves the older scene, which is not shown.
      let partialError: unknown = null
      const loadedBefore = useScene.getState().hydrationId
      const shown = conflictTracker.applyGraph(payload.version, () => {
        try {
          applySceneGraphToEditor(payload.graph)
        } catch (error) {
          if (useScene.getState().hydrationId === loadedBefore) throw error
          partialError = error
        }
      })
      if (!shown.ok) {
        // The editor still shows the older scene (e.g. one saved by a newer Pascal), so it
        // stays at the older version: its next save is refused and raises the prompt.
        lastRemoteGraphJsonRef.current = previousRemoteGraph
        suppressRemoteSaveUntilRef.current = previousSuppressUntil
        setSaveError(
          shown.error instanceof Error
            ? shown.error.message
            : 'The latest version of this scene could not be shown',
        )
        return
      }
      serverNodeCountRef.current = nodeCount
      // A graph waiting to be saved is the one it replaced.
      pendingSave.drop()
      setConflict(conflictTracker.open)
      setSaveError(
        partialError === null
          ? null
          : partialError instanceof Error
            ? partialError.message
            : 'The latest version of this scene could not be shown in full',
      )
      // The write that refused a rename is now shown: send the rename again against it.
      const pending = pendingRenameRef.current
      if (pending && !conflictTracker.open) {
        pendingRenameRef.current = null
        if (renameCountRef.current === pending.rename) void handleRenameRef.current(pending.name)
      }
    })

    source.addEventListener('error', () => {
      if (source.readyState === EventSource.CLOSED) {
        setSaveError('Live scene connection closed')
      }
    })

    return () => source.close()
  }, [meta.id, conflictTracker, pendingSave])

  const handleThumb = useCallback(
    async (blob: Blob, cameraData: SnapshotCameraData) => {
      if (cameraData.captureMode) {
        await downloadSnapshot(meta.projectId ?? 'default', meta.name, blob, cameraData)
        return
      }
      if (cameraData.requestId) return
      await fetch(`/api/scenes/${meta.id}/thumbnail`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/webp' },
        body: blob,
      }).catch(() => {})
    },
    [meta.id, meta.name, meta.projectId],
  )

  return (
    <div className="dark relative h-screen w-screen">
      {conflict && (
        <div className="dark pointer-events-auto absolute top-14 left-1/2 z-50 w-full max-w-md -translate-x-1/2 rounded-lg border border-border bg-background p-4 text-foreground shadow-xl">
          <h2 className="font-semibold text-sm">
            {i18n._({
              id: 'app.sceneLoader.anotherSessionSavedFirstRefresh',
              message: 'Another session saved first — refresh?',
            })}
          </h2>
          <p className="mt-1 text-muted-foreground text-xs">
            {i18n._({
              id: 'app.sceneLoader.yourChangesHavenTBeenSaved',
              message: "Your changes haven't been saved. Reload to pick up the latest version.",
            })}
          </p>
          <div className="mt-3 flex items-center gap-2">
            <button
              className="rounded-lg bg-primary px-3 py-1.5 font-medium text-primary-foreground text-xs hover:bg-primary/90"
              onClick={() => reloadEditor()}
              type="button"
            >
              {i18n._({ id: 'app.sceneLoader.reload', message: 'Reload' })}
            </button>
            <button
              className="rounded-lg border border-border px-3 py-1.5 font-medium text-xs hover:bg-accent"
              onClick={() => {
                conflictTracker.dismissed()
                setConflict(false)
                if (pendingRenameRef.current) {
                  pendingRenameRef.current = null
                  setSaveError('Rename not saved: another session saved first')
                }
              }}
              type="button"
            >
              {i18n._({ id: 'app.sceneLoader.dismiss', message: 'Dismiss' })}
            </button>
          </div>
        </div>
      )}
      {saveError && !conflict && (
        <div className="dark pointer-events-auto absolute top-14 left-1/2 z-50 w-full max-w-md -translate-x-1/2 rounded-lg border border-destructive/50 bg-background px-4 py-2 text-center shadow-xl">
          <p className="font-medium text-destructive text-xs">{saveError}</p>
        </div>
      )}
      <KitchenCommands />
      <Editor
        disablePostFx={lightPreview}
        immersive={vr?.session ? vr.immersive : undefined}
        layoutVersion="v2"
        navbarSlot={<EditorNavbar name={meta.name} onRename={handleRename} sceneId={meta.id} />}
        onLoad={handleLoad}
        onSaveSerialized={handleSave}
        onThumbnailCapture={handleThumb}
        projectId={meta.projectId ?? 'default'}
        projectName={meta.name}
        sidebarTabs={sidebarTabs}
        viewerBanner={<PoolSectionBanner />}
        viewerToolbarLeft={<EditorViewerToolbarLeft />}
        viewerToolbarRight={
          <EditorViewerToolbarRight
            vrButton={
              vr ? (
                <PascalWebXRButton
                  className="flex h-8 w-8 items-center justify-center text-muted-foreground hover:bg-accent disabled:opacity-50"
                  feature={vr}
                />
              ) : null
            }
            vrLabel="Enter VR"
          />
        }
      />
    </div>
  )
}
