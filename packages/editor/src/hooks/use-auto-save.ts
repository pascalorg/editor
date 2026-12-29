'use client'

import {
  endScenePreview,
  isScenePreviewing,
  subscribeSceneCommits,
  subscribeScenePreview,
  useScene,
} from '@pascal-app/core'
import {
  SceneSerializer,
  type SerializedScene,
  StaleWorkerResultError,
} from '@pascal-app/core/document'
import { useCallback, useEffect, useRef } from 'react'
import {
  getSavedSceneDocument,
  hasSaveDrafts,
  type SceneGraph,
  saveSceneToLocalStorage,
} from '../lib/scene'

const AUTOSAVE_DEBOUNCE_MS = 1000
const MAX_RETRY_MS = 30_000
const STRUCTURAL_NODE_COUNT = 4

export function isSuspiciousNodeDrop(previousNodeCount: number, currentNodeCount: number) {
  return (
    previousNodeCount > STRUCTURAL_NODE_COUNT &&
    currentNodeCount <= STRUCTURAL_NODE_COUNT &&
    previousNodeCount - currentNodeCount > 1
  )
}

/**
 * Tracks the node count of the graph we believe is stored, which is what the
 * accidental-wipe guard measures every write against.
 *
 * The distinction that matters: a graph that came from storage is authoritative
 * and has to become the new baseline, while an edited or previewed graph must
 * not. Seeding the baseline once at mount is not enough — the hook mounts
 * before the scene has loaded, so it would sit at ~0 for the whole session and
 * `isSuspiciousNodeDrop` could never fire.
 */
export function createStoredNodeCountTracker(initialNodeCount: number) {
  let count = initialNodeCount

  return {
    get count() {
      return count
    },
    /** A graph read from storage — it defines what "populated" means from here. */
    trackLoadedGraph(nodeCount: number) {
      count = nodeCount
    },
    /**
     * `false` when the write would drop a populated scene to a bare scaffold,
     * which is an accidental full deletion far more often than an intent. The
     * caller reports the block; on `true` the write becomes the new baseline.
     */
    allowWrite(nodeCount: number, guardAgainstSceneWipe = true) {
      if (guardAgainstSceneWipe && isSuspiciousNodeDrop(count, nodeCount)) return false
      count = nodeCount
      return true
    },
  }
}

export type ExitFlushDecision = 'skip-clean' | 'skip-loading' | 'blocked-suspicious' | 'flush'

/**
 * Decides what the unload/unmount flush may do with the store's current
 * content. Pure so the wipe scenarios stay unit-testable.
 *
 * `skip-loading` is the load-bearing branch: while a scene load is in flight
 * the store passes through an intermediate `unloadScene()` state — zero nodes,
 * zero roots — that is NOT user data. A flush fired in that window (StrictMode
 * simulated unmount in dev, a quick tab close or navigation in prod) used to
 * serialize that empty store and PUT it over the server copy, wiping the scene
 * at v2. The dirty flag alone cannot protect here: document-level writes that
 * land before hydration (e.g. the host-panel default `installedPlugins` sync)
 * mark the session dirty without any user edit.
 */
export function decideExitFlush(opts: {
  isLoadingScene: boolean
  hasDirtyChanges: boolean
  storedNodeCount: number
  currentNodeCount: number
  guardAgainstSceneWipe?: boolean
}): ExitFlushDecision {
  if (!opts.hasDirtyChanges) return 'skip-clean'
  if (opts.isLoadingScene) return 'skip-loading'
  if (
    opts.guardAgainstSceneWipe !== false &&
    isSuspiciousNodeDrop(opts.storedNodeCount, opts.currentNodeCount)
  ) {
    return 'blocked-suspicious'
  }
  return 'flush'
}

export type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'paused' | 'error'

/** How long `flushSave` keeps writing while new edits keep arriving before it gives up. */
const FLUSH_TIMEOUT_MS = 10_000
/** How long `flushSave` waits before trying again while a save is held (history paused). */
const FLUSH_HELD_RETRY_MS = 50

/**
 * Why `flushSave` could not get the editor's edits written:
 * - `loading`: a scene is still loading (or only partly loaded), so the store holds nothing to write yet.
 * - `paused`: a version preview is open, and saving waits for it to close.
 * - `blocked`: the write would drop a populated scene to a bare scaffold (the wipe guard).
 * - `failed`: serializing or writing failed.
 * - `busy`: edits kept arriving, or history stayed paused, for as long as the flush waited.
 */
export type SaveFlushFailure = 'loading' | 'paused' | 'blocked' | 'failed' | 'busy'

export class SaveFlushError extends Error {
  readonly reason: SaveFlushFailure
  constructor(reason: SaveFlushFailure) {
    super(`The editor's edits could not be saved (${reason})`)
    this.name = 'SaveFlushError'
    this.reason = reason
  }
}

export type SaveFlushOptions = {
  /**
   * Write the editor's graph even when autosave holds nothing unsaved: the host skipped or lost
   * a write it had accepted, so its own record says the server lacks the graph.
   */
  force?: boolean
}

/**
 * Resolves once every edit made so far has been written; rejects with a `SaveFlushError` when
 * one cannot be. Never resolves while anything is unsaved.
 */
export type SaveFlush = (options?: SaveFlushOptions) => Promise<void>

type SaveOutcome = 'saved' | 'retry' | 'paused' | 'stale' | 'blocked' | 'failed'

type SaveRunOptions = {
  /**
   * Write while the scene is read-only. Only `flushSave` asks: its host holds the editor read-only
   * so no edit lands while it works, and every other read-only lease (a scene loading, a version
   * preview, a held scene preview) is settled before the flush writes.
   */
  whileReadOnly?: boolean
}

interface UseAutoSaveOptions {
  guardAgainstSceneWipe?: boolean
  onSaveSerialized?: (scene: SerializedScene, options?: { keepalive?: boolean }) => Promise<void>
  onSave?: (scene: SceneGraph, options?: { keepalive?: boolean }) => Promise<void>
  onDirty?: () => void
  onSaveStatusChange?: (status: SaveStatus) => void
  isVersionPreviewMode?: boolean
}

/**
 * Generic autosave hook. Subscribes to the scene store and debounces saves.
 * Falls back to localStorage when no `onSave` is provided.
 *
 * ⚠️  Mount in exactly ONE component (the Editor).
 */
export function useAutoSave({
  guardAgainstSceneWipe = true,
  onSave,
  onSaveSerialized,
  onDirty,
  onSaveStatusChange,
  isVersionPreviewMode = false,
}: UseAutoSaveOptions): {
  beginSceneLoad: () => void
  completeSceneLoad: () => void
  saveNow: () => void
  flushSave: SaveFlush
} {
  const saveTimeoutRef = useRef<NodeJS.Timeout | undefined>(undefined)
  const isSavingRef = useRef(false)
  // Starts TRUE: the scene is "loading" from mount until the Editor's load
  // effect completes its first hydration. The Editor's load effect runs
  // several hooks AFTER this one (hook order), so store writes in that gap —
  // e.g. `useHostPanels` syncing default `installedPlugins` on mount — must
  // not mark the session dirty or arm a save: the store still holds the empty
  // pre-hydration state, and flushing it wipes the scene server-side.
  const isLoadingSceneRef = useRef(true)
  const pendingSaveRef = useRef(false)
  const executeSaveRef = useRef<((options?: SaveRunOptions) => Promise<SaveOutcome>) | null>(null)
  // The save being written right now, so a flush can wait for it.
  const inFlightSaveRef = useRef<Promise<SaveOutcome> | null>(null)
  const hasDirtyChangesRef = useRef(false)
  const loadEpochRef = useRef(0)

  // Keep latest callback/value refs so the stable subscription always uses current values
  const onSaveRef = useRef(onSave)
  const onSaveSerializedRef = useRef(onSaveSerialized)
  onSaveSerializedRef.current = onSaveSerialized
  const onDirtyRef = useRef(onDirty)
  const onSaveStatusChangeRef = useRef(onSaveStatusChange)
  const isVersionPreviewModeRef = useRef(isVersionPreviewMode)
  const guardAgainstSceneWipeRef = useRef(guardAgainstSceneWipe)

  useEffect(() => {
    onSaveRef.current = onSave
  }, [onSave])
  useEffect(() => {
    onDirtyRef.current = onDirty
  }, [onDirty])
  useEffect(() => {
    onSaveStatusChangeRef.current = onSaveStatusChange
  }, [onSaveStatusChange])
  useEffect(() => {
    isVersionPreviewModeRef.current = isVersionPreviewMode
  }, [isVersionPreviewMode])
  useEffect(() => {
    guardAgainstSceneWipeRef.current = guardAgainstSceneWipe
  }, [guardAgainstSceneWipe])

  const setSaveStatus = useCallback((status: SaveStatus) => {
    onSaveStatusChangeRef.current?.(status)
  }, [])

  // Stable subscription to scene changes
  useEffect(() => {
    const serializer =
      typeof Worker === 'undefined' || (onSaveRef.current && !onSaveSerializedRef.current)
        ? undefined
        : new SceneSerializer(useScene.document)
    const storedNodeCount = createStoredNodeCountTracker(useScene.document.nodeCount)
    const observedCommits = new WeakSet<object>()
    let dirtyCommit: object | undefined
    let exitingCommit: object | undefined
    let retryDelay = AUTOSAVE_DEBOUNCE_MS
    /** What took nodes away since the last save was not the person's own edit, nor an undo. */
    let unexplained = false
    /** How many nodes are left when it was. */
    let explainedCount: number | undefined
    const stopTrackingLoads = useScene.document.subscribe(() => {
      if (isLoadingSceneRef.current && !useScene.document.isPartialLoad && !isScenePreviewing())
        storedNodeCount.trackLoadedGraph(useScene.document.nodeCount)
    })

    function schedule(delay = AUTOSAVE_DEBOUNCE_MS) {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = setTimeout(() => {
        saveTimeoutRef.current = undefined
        void executeSave()
      }, delay)
    }

    function retry() {
      setSaveStatus('error')
      if (!hasDirtyChangesRef.current || pendingSaveRef.current) return
      schedule(retryDelay)
      retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2)
    }

    function executeSave({ whileReadOnly = false }: SaveRunOptions = {}): Promise<SaveOutcome> {
      // A write already in flight only arms the follow-up; a flush waits on that write itself.
      if (isSavingRef.current) {
        pendingSaveRef.current = true
        return Promise.resolve('retry')
      }
      const save = writeSave(whileReadOnly)
      inFlightSaveRef.current = save
      void save.finally(() => {
        if (inFlightSaveRef.current === save) inFlightSaveRef.current = null
      })
      return save
    }

    async function writeSave(whileReadOnly: boolean): Promise<SaveOutcome> {
      // A held scene preview is on screen, not in the document: wait for it to end.
      if (isScenePreviewing()) {
        pendingSaveRef.current = true
        return 'retry'
      }
      if (
        isLoadingSceneRef.current ||
        useScene.document.isPartialLoad ||
        isVersionPreviewModeRef.current ||
        !useScene.temporal.getState().isTracking ||
        (useScene.getState().readOnly && !whileReadOnly)
      ) {
        pendingSaveRef.current = true
        setSaveStatus('paused')
        return 'paused'
      }

      const savingCommit = dirtyCommit
      exitingCommit = undefined
      const trustedCount = explainedCount
      const savingEpoch = loadEpochRef.current
      isSavingRef.current = true
      pendingSaveRef.current = false
      setSaveStatus('saving')
      let serialized: SerializedScene | undefined
      let sceneGraph: SceneGraph | undefined
      try {
        if (serializer && (onSaveSerializedRef.current || !onSaveRef.current)) {
          serialized = await serializer.checkpoint(
            hasSaveDrafts() ? getSavedSceneDocument() : undefined,
          )
          if (
            loadEpochRef.current !== savingEpoch ||
            isLoadingSceneRef.current ||
            useScene.document.isPartialLoad
          )
            return 'stale'
        } else {
          sceneGraph = getSavedSceneDocument() as SceneGraph
          if (onSaveSerializedRef.current)
            serialized = {
              json: JSON.stringify(sceneGraph),
              nodeCount: Object.keys(sceneGraph.nodes).length,
            }
        }

        // Draft-filtered payloads can omit nodes still present in the live document.
        const currentNodeCount = serialized?.nodeCount ?? Object.keys(sceneGraph!.nodes).length
        const previousNodeCount = storedNodeCount.count
        if (
          guardAgainstSceneWipeRef.current &&
          trustedCount !== currentNodeCount &&
          isSuspiciousNodeDrop(previousNodeCount, currentNodeCount)
        ) {
          console.warn(
            `[autosave] Blocked: scene dropped from ${previousNodeCount} to ${currentNodeCount} nodes. Likely accidental deletion.`,
          )
          setSaveStatus('error')
          return 'blocked'
        }

        if (serialized && onSaveSerializedRef.current) await onSaveSerializedRef.current(serialized)
        else if (onSaveRef.current) await onSaveRef.current(sceneGraph!)
        else if (serialized) localStorage.setItem('pascal-editor-scene', serialized.json)
        else saveSceneToLocalStorage(sceneGraph!)
        if (loadEpochRef.current !== savingEpoch) return 'stale'
        storedNodeCount.trackLoadedGraph(currentNodeCount)
        retryDelay = AUTOSAVE_DEBOUNCE_MS
        if (dirtyCommit === savingCommit) {
          hasDirtyChangesRef.current = false
          unexplained = false
        }
        setSaveStatus(hasDirtyChangesRef.current ? 'pending' : 'saved')
        return 'saved'
      } catch (error) {
        if (loadEpochRef.current !== savingEpoch) return 'stale'
        if (error instanceof StaleWorkerResultError) {
          pendingSaveRef.current = true
          return 'retry'
        }
        retry()
        return 'failed'
      } finally {
        if (loadEpochRef.current === savingEpoch) {
          isSavingRef.current = false
          if (pendingSaveRef.current) {
            pendingSaveRef.current = false
            setSaveStatus('pending')
            schedule()
          }
        }
      }
    }

    executeSaveRef.current = executeSave

    const unsubscribe = subscribeSceneCommits((commit) => {
      if (useScene.document.isPartialLoad || observedCommits.has(commit.patch)) return
      observedCommits.add(commit.patch)
      if (isLoadingSceneRef.current) {
        storedNodeCount.trackLoadedGraph(useScene.document.nodeCount)
        return
      }
      if (isScenePreviewing() || commit.origin !== 'local') return
      if (isVersionPreviewModeRef.current) {
        setSaveStatus('paused')
        return
      }
      // Late plugin registration changes defaults, not the user's authored install state.
      const patch = commit.patch
      if (
        patch.pluginInstallState?.explicit === false &&
        !patch.nodeCreates.length &&
        !patch.nodeDeletes.length &&
        !patch.nodeUpdates.length &&
        !patch.materialChanges.length &&
        !patch.collectionChanges?.length &&
        !patch.pluginChanges?.length &&
        !patch.orderChanges?.length &&
        !patch.childOrders?.length &&
        !patch.rootNodeIds
      )
        return
      dirtyCommit = commit.patch
      retryDelay = AUTOSAVE_DEBOUNCE_MS
      // An edit keeps the project's root. A scene swapped out from under the editor brings its own.
      const removes = patch.nodeDeletes.length > patch.nodeCreates.length
      if (commit.replay) unexplained = false
      else if (removes && (commit.author || patch.nodeDeletes.some(({ node }) => !node.parentId)))
        unexplained = true
      explainedCount = unexplained ? undefined : useScene.document.nodeCount
      hasDirtyChangesRef.current = true
      onDirtyRef.current?.()
      setSaveStatus('pending')

      if (isSavingRef.current) {
        pendingSaveRef.current = true
        return
      }

      schedule()
    })

    // Flush any unsaved change while the page is going away. The network
    // save MUST set `keepalive` — a normal fetch is cancelled by the browser
    // the moment the page unloads, so a quick refresh right after an edit
    // would otherwise drop the change entirely. `pagehide` fires in cases
    // (mobile Safari, bfcache) where `beforeunload` does not.
    function flushOnExit() {
      // What is on screen may be a preview: write the live scene, never that.
      endScenePreview()
      if (
        isVersionPreviewModeRef.current ||
        !hasDirtyChangesRef.current ||
        exitingCommit === dirtyCommit ||
        !useScene.temporal.getState().isTracking ||
        useScene.getState().readOnly
      )
        return
      const loading = isLoadingSceneRef.current || useScene.document.isPartialLoad
      const document = loading ? null : getSavedSceneDocument()
      const currentNodeCount =
        !document || document.nodes === useScene.getState().nodes
          ? useScene.document.nodeCount
          : Object.keys(document.nodes).length
      const previousNodeCount = storedNodeCount.count
      const decision = decideExitFlush({
        isLoadingScene: loading,
        hasDirtyChanges: hasDirtyChangesRef.current,
        storedNodeCount: previousNodeCount,
        currentNodeCount,
        guardAgainstSceneWipe:
          guardAgainstSceneWipeRef.current && explainedCount !== currentNodeCount,
      })
      if (decision === 'skip-clean') return
      if (decision === 'skip-loading') {
        console.warn(
          '[autosave] Skipped unload flush: a scene load is in flight, the store content is transient. Nothing user-authored is lost.',
        )
        return
      }
      if (decision === 'blocked-suspicious') {
        console.warn(
          `[autosave] Blocked unload flush: scene dropped from ${previousNodeCount} to ${currentNodeCount} nodes. Likely accidental deletion.`,
        )
        setSaveStatus('error')
        return
      }
      const {
        nodes,
        rootNodeIds,
        collections,
        materials,
        installedPlugins,
        familyVersions,
        quarantine,
      } = document!
      const flushingEpoch = loadEpochRef.current

      const flushingCommit = dirtyCommit
      exitingCommit = flushingCommit
      const sceneGraph = {
        nodes,
        rootNodeIds,
        collections,
        materials,
        installedPlugins,
        familyVersions,
        quarantine,
      } as SceneGraph
      const exitSave = onSaveSerializedRef.current
        ? onSaveSerializedRef.current(
            { json: JSON.stringify(sceneGraph), nodeCount: currentNodeCount },
            { keepalive: true },
          )
        : onSaveRef.current?.(sceneGraph, { keepalive: true })
      if (exitSave) {
        exitSave
          .then(() => {
            if (loadEpochRef.current === flushingEpoch && exitingCommit === flushingCommit)
              storedNodeCount.trackLoadedGraph(currentNodeCount)
          })
          .catch(() => {
            if (
              loadEpochRef.current !== flushingEpoch ||
              exitingCommit !== flushingCommit ||
              dirtyCommit !== flushingCommit ||
              !hasDirtyChangesRef.current
            )
              return
            exitingCommit = undefined
            if (!isSavingRef.current) retry()
          })
      } else {
        saveSceneToLocalStorage(sceneGraph)
        storedNodeCount.trackLoadedGraph(currentNodeCount)
        hasDirtyChangesRef.current = false
      }
    }

    window.addEventListener('beforeunload', flushOnExit)
    window.addEventListener('pagehide', flushOnExit)

    // A keepalive request is best effort. A restored page still needs a
    // confirmed write, including when navigation was cancelled.
    function wake() {
      if (
        !hasDirtyChangesRef.current ||
        isSavingRef.current ||
        isLoadingSceneRef.current ||
        isVersionPreviewModeRef.current ||
        useScene.getState().readOnly ||
        !useScene.temporal.getState().isTracking
      )
        return
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
      void executeSave()
    }
    function visibilityChanged() {
      if (document.visibilityState === 'visible') wake()
    }
    window.addEventListener('pageshow', wake)
    window.addEventListener('online', wake)
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', visibilityChanged)
    const resume = () => {
      if (pendingSaveRef.current && !saveTimeoutRef.current) wake()
    }
    const stopWatchingHistory = useScene.temporal.subscribe((state, previous) => {
      if (state.isTracking && !previous.isTracking) resume()
    })
    const stopWatchingLock = useScene.subscribe((state, previous) => {
      if (previous.readOnly && !state.readOnly) resume()
    })

    // A save that came due under a held preview was deferred; the live scene is back.
    const stopWatchingPreview = subscribeScenePreview((previewing) => {
      if (previewing || !pendingSaveRef.current || isSavingRef.current) return
      if (isLoadingSceneRef.current || saveTimeoutRef.current) return
      executeSaveRef.current?.()
    })

    return () => {
      stopWatchingHistory()
      stopWatchingLock()
      window.removeEventListener('pageshow', wake)
      window.removeEventListener('online', wake)
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', visibilityChanged)
      stopWatchingPreview()
      stopTrackingLoads()
      executeSaveRef.current = null
      window.removeEventListener('beforeunload', flushOnExit)
      window.removeEventListener('pagehide', flushOnExit)
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
      flushOnExit()
      loadEpochRef.current++
      isSavingRef.current = false
      unsubscribe()
      serializer?.dispose()
    }
  }, [setSaveStatus])

  // Handle version preview mode transitions
  useEffect(() => {
    if (isVersionPreviewMode) {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
      if (hasDirtyChangesRef.current) {
        pendingSaveRef.current = true
      }
      setSaveStatus('paused')
      return
    }

    if (isSavingRef.current) return

    if (hasDirtyChangesRef.current) {
      setSaveStatus('pending')
      if (!saveTimeoutRef.current) {
        saveTimeoutRef.current = setTimeout(() => {
          saveTimeoutRef.current = undefined
          executeSaveRef.current?.()
        }, AUTOSAVE_DEBOUNCE_MS)
      }
      return
    }

    setSaveStatus('saved')
  }, [isVersionPreviewMode, setSaveStatus])

  // Imperative flush for the save shortcut: drop the debounce and write now,
  // through the same `executeSave` so the wipe guard and status callbacks stay
  // in the loop. A write already in flight only arms the follow-up.
  const saveNow = useCallback(() => {
    if (isLoadingSceneRef.current || useScene.document.isPartialLoad) return
    endScenePreview()

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
    }

    if (isSavingRef.current) {
      pendingSaveRef.current = true
      return
    }

    executeSaveRef.current?.()
  }, [])

  // The authoritative flush for a host that works on the stored copy (the assistant): it writes
  // through the same `executeSave`, so the wipe guard and status callbacks stay in the loop, and
  // it fails closed. A scene still loading, an open version preview, a blocked or failed write
  // and edits that never settle all reject; nothing short of a written graph resolves.
  const flushSave = useCallback<SaveFlush>(async ({ force = false } = {}) => {
    const deadline = Date.now() + FLUSH_TIMEOUT_MS
    let mustWrite = force
    for (;;) {
      if (isLoadingSceneRef.current || useScene.document.isPartialLoad)
        throw new SaveFlushError('loading')
      if (isVersionPreviewModeRef.current) throw new SaveFlushError('paused')
      const inFlight = inFlightSaveRef.current
      if (inFlight) {
        // Whatever it wrote, edits may have arrived meanwhile: look again once it is done.
        await inFlight
        continue
      }
      if (!mustWrite && !hasDirtyChangesRef.current && !pendingSaveRef.current) return
      if (Date.now() > deadline) throw new SaveFlushError('busy')
      // What is on screen may be a preview: the live scene is what gets written.
      endScenePreview()
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
      const execute = executeSaveRef.current
      if (!execute) throw new SaveFlushError('failed')
      // Its host holds the editor read-only while it works: that hold does not hold the flush.
      const outcome = await execute({ whileReadOnly: true })
      if (outcome === 'blocked' || outcome === 'failed') throw new SaveFlushError(outcome)
      if (outcome === 'saved') mustWrite = false
      // A save held while history is paused waits for that to lift.
      if (outcome === 'paused')
        await new Promise((resolve) => setTimeout(resolve, FLUSH_HELD_RETRY_MS))
      // `retry`, `stale` and `paused` go round again: the checks above settle them.
    }
  }, [])

  const beginSceneLoad = useCallback(() => {
    loadEpochRef.current++
    if (isSavingRef.current) {
      isSavingRef.current = false
      pendingSaveRef.current = false
      hasDirtyChangesRef.current = false
    }
    isLoadingSceneRef.current = true
  }, [])

  // Call as soon as the store holds the loaded graph — hydration is data, not
  // a frame. Gating this on requestAnimationFrame kept a tab loaded while
  // hidden (no frames ever run) "loading" indefinitely: every later edit was
  // adopted as the loaded baseline, so nothing autosaved and the exit flush
  // had nothing dirty to write.
  const completeSceneLoad = useCallback(() => {
    isLoadingSceneRef.current = false
    // A save that came due mid-load was deferred; the store now holds real
    // data, so write it rather than leave the status parked on 'paused'.
    if (pendingSaveRef.current && !isSavingRef.current && !saveTimeoutRef.current) {
      executeSaveRef.current?.()
    }
  }, [])

  return { beginSceneLoad, completeSceneLoad, saveNow, flushSave }
}
