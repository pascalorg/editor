type WalkthroughEvents = {
  keydown: KeyboardEvent
  keyup: KeyboardEvent
  mousemove: MouseEvent
  mousedown: MouseEvent
  click: MouseEvent
  pointerlockchange: Event
}
type PageHandlers = {
  [Type in keyof WalkthroughEvents]?: (event: WalkthroughEvents[Type]) => void
}
export type WalkthroughHandlers = PageHandlers & {
  /** Nobody listens to the page any more: what is held down will not be heard coming up. */
  end?: () => void
}

const subscribers = new Set<WalkthroughHandlers>()

/**
 * Keys and mouse of a walkthrough, on foot, flying or at the wheel. The mounted controller listens to
 * the page and passes each event on here, so what takes part in it adds no listener of its own.
 */
export function onWalkthroughEvents(handlers: WalkthroughHandlers): () => void {
  subscribers.add(handlers)
  return () => {
    subscribers.delete(handlers)
  }
}

/** As on a page: who is added by a handler waits for the next event, who is removed misses this one. */
function forEachSubscriber(call: (handlers: WalkthroughHandlers) => void) {
  for (const handlers of [...subscribers]) if (subscribers.has(handlers)) call(handlers)
}

/** The page's listener for one type of event. */
export const passWalkthroughEvent =
  <Type extends keyof WalkthroughEvents>(type: Type) =>
  (event: WalkthroughEvents[Type]) =>
    forEachSubscriber((handlers: PageHandlers) => handlers[type]?.(event))

export const endWalkthroughEvents = () => forEachSubscriber((handlers) => handlers.end?.())
