import { create, type StateCreator, type StoreApi } from 'zustand'
import type { Preview } from '../document/types'
import { equal } from '../document/values'
import { liveSceneDocument } from './scene-document-owner'

const same = <T extends object>(last: object | undefined, value: T) =>
  last && equal(last, value) ? (last as T) : value

/**
 * Each legacy preview store owns one channel; other owners remain visible and independently
 * cancellable. `drawn` is the same store for what draws the scene: empty while a picture is taken,
 * and with the children each host has then, which nobody holds.
 */
export function createTransientFacade<T extends object>(
  owner: string,
  channels: Partial<Record<keyof T, keyof Preview>>,
  config: StateCreator<T>,
  followersFor?: (preview: Preview) => NonNullable<Preview['overrides']>,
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
  const differ = (a: T, b: T) =>
    Object.keys(channels).some((key) => a[key as keyof T] !== b[key as keyof T])
  let said: Preview = {}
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
    const merged = { ...transient.proposed() }
    const state = store.getState()
    if (followersFor && (merged.overrides || merged.transforms)) {
      const { overrides = {} } = merged
      const shown = { ...overrides }
      const known = (state as { overrides?: Map<string, object> }).overrides
      // What follows from other nodes; what an owner says of this one goes before it.
      for (const [id, patch] of Object.entries(followersFor(merged)))
        shown[id] = same(known?.get(id), { ...patch, ...overrides[id] })
      merged.overrides = shown
    }
    said = merged
    const next = read(state, merged)
    if (differ(state, next)) setState(next)
  })
  const drawn = create<T>((_set, get, api) => config(() => {}, get, api))
  const draw = (told: boolean) => {
    const last = drawn.getState()
    const shown = transient.held ? {} : { ...said }
    if (followersFor && !transient.held) {
      const known = (last as { overrides?: Map<string, object> }).overrides
      const overrides: Record<string, object> = { ...shown.overrides }
      for (const [id, list] of Object.entries(transient.childLists()))
        overrides[id] = same(known?.get(id), { ...overrides[id], ...list })
      shown.overrides = overrides as Preview['overrides']
    }
    const next = read(last, shown)
    if (told || differ(last, next)) drawn.setState(next)
  }
  store.subscribe(() => draw(true))
  transient.subscribe(() => draw(false))
  return Object.assign(store, { drawn })
}
