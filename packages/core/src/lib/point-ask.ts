import { create } from 'zustand'
import type { PointAskSubmit, PointAskSubmitResult } from '../agent-operations/point-context'

// The door between Point and ask's scene side and whoever answers it (the hosted chat). The open
// source editor has no chat, so the mode is offered only while a host has registered a handler:
// `useHasPointAskHandler` drives the toolbar button and the C key.

export type PointAskHandler = (submit: PointAskSubmit) => Promise<PointAskSubmitResult>

const useHandlerStore = create<{ handler: PointAskHandler | null }>(() => ({ handler: null }))
const useSaveHandlerStore = create<{ handler: PointAskHandler | null }>(() => ({ handler: null }))

/** The chat registers on mount; the returned function unregisters it (only its own registration). */
export function registerPointAskHandler(handler: PointAskHandler): () => void {
  useHandlerStore.setState({ handler })
  return () => {
    if (useHandlerStore.getState().handler === handler) useHandlerStore.setState({ handler: null })
  }
}

/**
 * Registers a distinct "Save comment" (pin without asking Architect) handler for `Cmd/Ctrl+Enter`
 * and custom note composers; unregisters only its own registration.
 */
export function registerPointAskSaveHandler(handler: PointAskHandler): () => void {
  useSaveHandlerStore.setState({ handler })
  return () => {
    if (useSaveHandlerStore.getState().handler === handler) {
      useSaveHandlerStore.setState({ handler: null })
    }
  }
}

export function useHasPointAskHandler(): boolean {
  return useHandlerStore((state) => state.handler !== null)
}

export function hasPointAskHandler(): boolean {
  return useHandlerStore.getState().handler !== null
}

export function useHasPointAskSaveHandler(): boolean {
  return useSaveHandlerStore((state) => state.handler !== null)
}

export function hasPointAskSaveHandler(): boolean {
  return useSaveHandlerStore.getState().handler !== null
}

async function invokeRegisteredHandler(
  handler: PointAskHandler | null,
  submit: PointAskSubmit,
  unavailableMessage: string,
): Promise<PointAskSubmitResult> {
  if (!handler) {
    return {
      ok: false,
      code: 'unavailable',
      message: unavailableMessage,
    }
  }
  try {
    return await handler(submit)
  } catch (error) {
    return {
      ok: false,
      code: 'error',
      message: error instanceof Error ? error.message : 'Pascal could not take this ask.',
    }
  }
}

/** Hands an ask to the registered handler; with none, the person is told it is unavailable. */
export async function submitPointAsk(submit: PointAskSubmit): Promise<PointAskSubmitResult> {
  return invokeRegisteredHandler(
    useHandlerStore.getState().handler,
    submit,
    'Point and ask needs the chat, which is not available here.',
  )
}

/** Hands a save-only comment to the registered save handler without invoking the ask handler. */
export async function submitPointAskSave(submit: PointAskSubmit): Promise<PointAskSubmitResult> {
  return invokeRegisteredHandler(
    useSaveHandlerStore.getState().handler,
    submit,
    'Saving comments is not available here.',
  )
}
