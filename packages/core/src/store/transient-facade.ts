import { create, type StateCreator, type StoreApi } from 'zustand'
import type { Preview } from '../document/types'
import { liveSceneDocument } from './scene-document-owner'

/** Each legacy preview store owns one channel; other owners remain visible and independently cancellable. */
export function createTransientFacade<T extends object>(
  owner: string,
  channels: Partial<Record<keyof T, keyof Preview>>,
  config: StateCreator<T>,
  followersFor?: (
    overrides: NonNullable<Preview['overrides']>,
  ) => NonNullable<Preview['overrides']>,
) {
  const transient = liveSceneDocument.transient
  const read = (state: T, preview: Preview | undefined): T => {
    const next = { ...state }
    for (const [field, channel] of Object.entries(channels)) {
      const values = preview?.[channel as keyof Preview] as Record<string, unknown> | undefined
      const map = new Map(Object.entries(values ?? {}))
      const previous = (state as Record<string, unknown>)[field] as Map<string, unknown>
      Object.assign(next, {
        [field]:
          previous?.size === map.size && [...map].every(([id, value]) => previous.get(id) === value)
            ? previous
            : map,
      })
    }
    return next
  }
  let write: StoreApi<T>['setState']
  const store = create<T>((_set, get, api) => {
    write = ((partial: T | Partial<T> | ((state: T) => T | Partial<T>)) => {
      const local = read(get(), transient.read(owner))
      const patch = typeof partial === 'function' ? partial(local) : partial
      if (patch === local) return
      const before = get()
      const next = { ...local, ...patch }
      const preview: Preview = {}
      for (const [field, channel] of Object.entries(channels)) {
        const values = (next as Record<string, unknown>)[field] as Map<string, unknown>
        if (values.size) Object.assign(preview, { [channel as string]: Object.fromEntries(values) })
      }
      if (Object.keys(preview).length) transient.publish(owner, preview, { transfer: true })
      else transient.clear(owner)
      // Legacy clear calls notify even when already empty; preview systems use that boundary
      // to settle their own publications before the transform channel is cleared.
      if (get() === before) _set({ ...before })
    }) as StoreApi<T>['setState']
    return config(write, get, api)
  })
  const setState = store.setState
  store.setState = write!
  transient.subscribe(() => {
    const merged: Preview = {}
    for (const [, preview] of transient.entries()) {
      for (const channel of Object.values(channels) as (keyof Preview)[]) {
        const values = preview[channel]
        if (!values) continue
        if (channel === 'overrides') {
          const overrides = { ...merged.overrides }
          for (const [id, value] of Object.entries(values))
            overrides[id] = overrides[id] ? { ...overrides[id], ...value } : value
          merged.overrides = overrides
        } else Object.assign(merged, { [channel]: { ...merged[channel], ...values } })
      }
    }
    if (merged.overrides && followersFor) {
      const followers = followersFor(merged.overrides)
      if (Object.keys(followers).length) merged.overrides = { ...followers, ...merged.overrides }
    }
    const state = store.getState(),
      next = read(state, merged)
    if (
      Object.keys(channels).some(
        (key) => (state as Record<string, unknown>)[key] !== (next as Record<string, unknown>)[key],
      )
    )
      setState(next)
  })
  return store
}
