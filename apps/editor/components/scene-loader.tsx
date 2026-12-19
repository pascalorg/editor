'use client'

// Node registry bootstrap is loaded once at the root via
// `<ClientBootstrap>` in `app/layout.tsx` — no per-page side-effect
// import here.
import { type MessageDescriptor, usePascalI18n } from '@pascal-app/core'
import {
  applySceneGraphToEditor,
  Editor,
  ItemsPanel,
  type SaveFlush,
  type SceneGraph,
  type SidebarTab,
  type SnapshotCameraData,
} from '@pascal-app/editor'
import { PascalWebXRButton } from '@webxr/plugin/pascal-editor'
import { Hammer, Layers, Package, Palette, Settings, Sparkles } from 'lucide-react'
import Image from 'next/image'
import { useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PoolSectionBanner } from '@/components/pool-section-banner'
import { registerEditorSaveFlush, registerEditorSceneReload } from '@/lib/editor-save-flush'
import { countGraphNodes, isEmptyGraphOverwrite } from '@/lib/empty-graph-guard'
import { useLocalArtifactStore } from '@/lib/local-artifact-store'
import {
  isPendingSceneGraphEcho,
  type PersistedSceneGraph,
  sceneGraphSignature,
} from '@/lib/scene-signature'
import { downloadSnapshot } from '@/lib/snapshot-download'
import { useThumbnailAutosave } from '@/lib/use-thumbnail-autosave'
import { AssistantPanel } from './assistant-panel'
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

// How long the assistant's flush waits out live-update windows before it gives up.
const SAVE_FLUSH_TIMEOUT_MS = 10_000
// How soon a save held off while the assistant works is tried again.
const ASSISTANT_BUSY_RETRY_MS = 3000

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
    id: 'assistant',
    label: /* i18n */ { id: 'app.sceneLoader.assistant', message: 'Assistant' },
    component: AssistantPanel,
    mobileDefaultSnap: 0.75,
    mobileIcon: <Sparkles className="h-5 w-5" />,
    icon: <Sparkles className="h-6 w-6 text-violet-400" />,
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
  const router = useRouter()
  const searchParams = useSearchParams()
  const versionRef = useRef(meta.version)
  // Autosave's authoritative flush, handed over by the editor once it mounts.
  const editorFlushRef = useRef<SaveFlush | null>(null)
  // A save the server held off while the assistant worked on the project, to try again.
  const busyRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Whether the last save was held off for that reason: only then is it tried again.
  const heldOffRef = useRef(false)
  // Tries again until the edits are stored or a try fails for another reason (which shows as
  // usual): a try can be held off again, or skipped while a live update is applied.
  const retryWhenAssistantIdle = useCallback(() => {
    if (busyRetryRef.current) return
    const attempt = () => {
      busyRetryRef.current = setTimeout(async () => {
        if (!unsavedRef.current || !heldOffRef.current) {
          busyRetryRef.current = null
          return
        }
        await editorFlushRef.current?.({ force: true }).catch(() => {})
        // The loader went away meanwhile.
        if (busyRetryRef.current === null) return
        if (unsavedRef.current && heldOffRef.current) attempt()
        else busyRetryRef.current = null
      }, ASSISTANT_BUSY_RETRY_MS)
    }
    attempt()
  }, [])
  useEffect(
    () => () => {
      if (busyRetryRef.current) clearTimeout(busyRetryRef.current)
      busyRetryRef.current = null
    },
    [],
  )
  // The server lacks the editor's latest graph: a save was skipped (just after a live update),
  // blocked or refused, or failed. Cleared only once a save lands.
  const unsavedRef = useRef(false)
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
      try {
        const response = await fetch(`/api/scenes/${meta.id}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(versionRef.current),
          },
          body: JSON.stringify({ name }),
        })
        if (response.status === 409) {
          setConflict(true)
          return
        }
        if (!response.ok) {
          setSaveError(`Rename failed (${response.status})`)
          return
        }
        const next = (await response.json()) as SceneMeta
        versionRef.current = next.version
        setRenamedTo(next.name)
        setSaveError(null)
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'Rename failed')
      }
    },
    [meta.id],
  )

  const handleSave = useCallback(
    async (
      scene: import('@pascal-app/core/document').SerializedScene,
      options?: { keepalive?: boolean },
    ) => {
      const graphJson = scene.json
      const isRecentRemoteApply = Date.now() < suppressRemoteSaveUntilRef.current
      if (lastRemoteGraphJsonRef.current === graphJson) {
        lastRemoteGraphJsonRef.current = null
        suppressRemoteSaveUntilRef.current = 0
        // The server already has this graph: nothing is left to write.
        unsavedRef.current = false
        return
      }
      if (isRecentRemoteApply) {
        // Edits made just after a live update are not written now; the assistant's flush
        // writes them once the window has passed, before it snapshots the server.
        unsavedRef.current = true
        return
      }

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
        unsavedRef.current = true
        return
      }

      pendingGraphSignaturesRef.current.add(graphJson)
      // Set again below only when the server holds this save off.
      heldOffRef.current = false
      try {
        const response = await fetch(`/api/scenes/${meta.id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(versionRef.current),
          },
          body: new Blob(['{"name":', JSON.stringify(meta.name), ',"graph":', graphJson, '}'], {
            type: 'application/json',
          }),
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
            unsavedRef.current = true
            return
          }
          if (body?.error === 'assistant_busy') {
            // The assistant is working on the project (from another tab): save once it is done.
            heldOffRef.current = true
            unsavedRef.current = true
            retryWhenAssistantIdle()
            return
          }
          setConflict(true)
          unsavedRef.current = true
          return
        }

        if (!response.ok) {
          setSaveError(`Save failed (${response.status})`)
          unsavedRef.current = true
          return
        }

        const next = (await response.json()) as SceneMeta
        if (next.version >= versionRef.current) {
          versionRef.current = next.version
          serverNodeCountRef.current = next.nodeCount
        }
        setSaveError(null)
        // The whole graph was written, including anything skipped or refused before.
        unsavedRef.current = false
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'Save failed')
        unsavedRef.current = true
      } finally {
        pendingGraphSignaturesRef.current.delete(graphJson)
      }
    },
    [meta.id, meta.name, retryWhenAssistantIdle],
  )

  const handleSaveFlushReady = useCallback((flush: SaveFlush | null) => {
    editorFlushRef.current = flush
  }, [])

  // The assistant works on the server copy, so it starts only once the server has the editor's
  // latest graph. Autosave's own flush writes every pending edit and fails closed (a scene still
  // loading, an open version preview, a write the wipe guard blocks, a failed write). Its writes
  // land here, which can still skip one (just after a live update) or have one refused or fail:
  // `unsavedRef` records that, and the flush writes again once the live-update window has passed.
  // It throws whenever the server may lack an edit, and the assistant does not start.
  useEffect(
    () =>
      registerEditorSaveFlush(meta.id, async () => {
        const flush = editorFlushRef.current
        if (!flush) throw new Error('The editor is not ready')
        const deadline = Date.now() + SAVE_FLUSH_TIMEOUT_MS
        await flush()
        while (unsavedRef.current) {
          const wait = suppressRemoteSaveUntilRef.current - Date.now()
          if (wait > 0) {
            // Another live update meanwhile opens a new window, waited out too, up to the limit.
            if (Date.now() + wait > deadline) {
              throw new Error('The editor could not save its latest edits')
            }
            await new Promise((resolve) => setTimeout(resolve, wait))
          }
          await flush({ force: true })
          // Still unsaved with no new window open: the write was refused or failed.
          if (unsavedRef.current && Date.now() >= suppressRemoteSaveUntilRef.current) {
            throw new Error('The editor could not save its latest edits')
          }
        }
      }),
    [meta.id],
  )

  // A version of the project written elsewhere (the assistant, another tab, an undo) replaces
  // what the editor shows, unless the editor already has it.
  const applyRemoteScene = useCallback((version: number, graph: PersistedSceneGraph) => {
    if (version <= versionRef.current) return
    versionRef.current = version
    serverNodeCountRef.current = countGraphNodes(graph)
    const signature = sceneGraphSignature(graph)
    // SSE can deliver our save before its HTTP response. Reapplying that
    // graph would reset tools and selection while the user keeps editing.
    if (isPendingSceneGraphEcho(graph, pendingGraphSignaturesRef.current)) return
    lastRemoteGraphJsonRef.current = signature
    suppressRemoteSaveUntilRef.current = Date.now() + 2500
    applySceneGraphToEditor(graph)
    setConflict(false)
    setSaveError(null)
  }, [])

  // For a change the live feed did not carry (an undo whose announcement failed): read the
  // stored project and show it.
  useEffect(
    () =>
      registerEditorSceneReload(meta.id, async () => {
        const response = await fetch(`/api/scenes/${meta.id}`, { cache: 'no-store' })
        if (!response.ok) throw new Error(`The project could not be read (${response.status})`)
        const { version, graph } = (await response.json()) as {
          version: number
          graph: PersistedSceneGraph
        }
        applyRemoteScene(version, graph)
      }),
    [meta.id, applyRemoteScene],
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
      applyRemoteScene(payload.version, payload.graph)
    })

    source.addEventListener('error', () => {
      if (source.readyState === EventSource.CLOSED) {
        setSaveError('Live scene connection closed')
      }
    })

    return () => source.close()
  }, [meta.id, applyRemoteScene])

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
              onClick={() => router.refresh()}
              type="button"
            >
              {i18n._({ id: 'app.sceneLoader.reload', message: 'Reload' })}
            </button>
            <button
              className="rounded-lg border border-border px-3 py-1.5 font-medium text-xs hover:bg-accent"
              onClick={() => setConflict(false)}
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
        onSaveFlushReady={handleSaveFlushReady}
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
