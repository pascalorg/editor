import { create } from 'zustand'

/** Progress of a "Send to Blender" hand-off (or a "Pull from Blender"). Lives outside the
 * settings panel so switching tabs mid-send neither drops the lock nor loses the outcome. */
export type SendToAppStep = 'probing' | 'exporting' | 'sending' | 'importing' | 'pulling'

export type SendToAppMessage = { tone: 'info' | 'error'; text: string }

/** Which button the current step belongs to: both share the lock, each shows only its own progress. */
export type SendToAppAction = 'send' | 'pull'

type SendToAppState = {
  step: SendToAppStep | null
  action: SendToAppAction | null
  message: SendToAppMessage | null
  setStep: (step: SendToAppStep | null, action?: SendToAppAction) => void
  setMessage: (message: SendToAppMessage | null) => void
  /** Blender change batches already applied: pulling one twice would copy twice. */
  pulledBatches: ReadonlySet<string>
  markPulled: (batch: string) => void
}

export const useSendToApp = create<SendToAppState>((set) => ({
  step: null,
  action: null,
  message: null,
  setStep: (step, action = 'send') => set({ step, action: step ? action : null }),
  setMessage: (message) => set({ message }),
  pulledBatches: new Set(),
  markPulled: (batch) =>
    set(({ pulledBatches }) => ({ pulledBatches: new Set([...pulledBatches, batch]) })),
}))
