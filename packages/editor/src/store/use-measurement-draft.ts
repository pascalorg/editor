'use client'

import { type MeasurementNode, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { create } from 'zustand'
import {
  changeMeasurement,
  createMeasurementNode,
  emptyMeasurement,
  type MeasurementDraft,
  type MeasurementDraftOwner,
  type MeasurementKind,
  type MeasurementPoint,
  measurementPayload,
} from '../lib/measurement-draft'

type Owner = MeasurementDraftOwner
type Action = Parameters<typeof changeMeasurement>[2]

function draftStore(set: (next: Partial<MeasurementDraft>) => void, get: () => MeasurementDraft) {
  const apply = (owner: Owner, action: Action) => {
    const draft = get()
    if (draft.owner && draft.owner !== owner) return false
    if (draft.levelId && draft.levelId !== useViewer.getState().selection.levelId) {
      if (action.type === 'add')
        set({ error: 'The active level changed. Start a new measurement.' })
      return false
    }
    const next = changeMeasurement(draft, owner, action)
    if (next === draft) return false
    set(next)
    return !next.error
  }
  return {
    ...emptyMeasurement('distance'),
    setKind(kind: MeasurementKind) {
      if (get().kind !== kind) set(emptyMeasurement(kind))
    },
    setHover(
      owner: Owner,
      hover: MeasurementDraft['hover'],
      axisGuide: MeasurementDraft['axisGuide'] = null,
    ) {
      const state = get()
      if (
        (state.owner && state.owner !== owner) ||
        state.vertexDrag ||
        (state.levelId && state.levelId !== useViewer.getState().selection.levelId)
      )
        return
      set({ hover, hoverOwner: hover ? owner : null, axisGuide })
    },
    beginVertexDrag: (owner: Owner, index: number) =>
      apply(owner, { type: 'grip', index, insert: false }),
    beginMidpointVertexDrag: (owner: Owner, index: number) =>
      apply(owner, { type: 'grip', index, insert: true }),
    updateDraggedVertex: (
      owner: Owner,
      hit: NonNullable<MeasurementDraft['hover']>,
      guide?: MeasurementDraft['axisGuide'],
    ) => apply(owner, { type: 'move', hit, guide }),
    finishVertexDrag: (owner: Owner) => apply(owner, { type: 'release' }),
    cancelVertexDrag: (owner: Owner) => apply(owner, { type: 'cancel' }),
    addPoint(
      owner: Owner,
      point: MeasurementPoint,
      anchor?: NonNullable<MeasurementDraft['hover']>['anchor'],
      normal?: MeasurementPoint,
    ) {
      const levelId = useViewer.getState().selection.levelId
      return !!levelId && apply(owner, { type: 'add', point, anchor, normal, levelId })
    },
    closeBase: (owner: Owner, preferred?: MeasurementPoint) =>
      apply(owner, { type: 'close', preferred }),
    setExtrusionHeight: (owner: Owner, height: number) => apply(owner, { type: 'height', height }),
    finishExtrusion: (owner: Owner) => apply(owner, { type: 'finish' }),
    removeLast: (owner: Owner) => apply(owner, { type: 'back' }),
    getCommitPayload(owner: Owner) {
      const state = get()
      return state.owner === owner && state.levelId === useViewer.getState().selection.levelId
        ? measurementPayload(state)
        : null
    },
    reset: () => set(emptyMeasurement(get().kind)),
  }
}

export const useMeasurementDraft = create<ReturnType<typeof draftStore>>(draftStore)

export function commitMeasurementDraft(owner: MeasurementDraftOwner): MeasurementNode['id'] | null {
  const draft = useMeasurementDraft.getState()
  const levelId = draft.levelId
  if (!levelId || useViewer.getState().selection.levelId !== levelId) {
    draft.reset()
    return null
  }
  const measurement = draft.getCommitPayload(owner)
  if (!measurement) return null

  const { createNode, nodes } = useScene.getState()
  const node = createMeasurementNode(measurement, nodes, levelId)
  createNode(node, levelId)
  draft.reset()
  return node.id
}

export function finishMeasurementDraft(
  owner: MeasurementDraftOwner,
  preferredNormal?: MeasurementPoint,
): boolean {
  const draft = useMeasurementDraft.getState()
  if (draft.stage === 'collecting') {
    if (draft.kind === 'distance' || draft.kind === 'angle') return false
    if (!draft.closeBase(owner, preferredNormal)) return false
    if (draft.kind === 'area' || draft.kind === 'perimeter') {
      return commitMeasurementDraft(owner) !== null
    }
    return true
  }
  if (draft.stage === 'extruding') {
    if (!draft.finishExtrusion(owner)) return false
  }
  return commitMeasurementDraft(owner) !== null
}

export function handleMeasurementDraftEscape(
  owner: MeasurementDraftOwner,
  preferredNormal?: MeasurementPoint,
): boolean {
  const draft = useMeasurementDraft.getState()
  if (draft.owner !== owner) return false

  const preserveArea = draft.kind === 'area' && draft.points.length >= 3
  if (!finishMeasurementDraft(owner, preferredNormal) && !preserveArea) draft.reset()
  return true
}
