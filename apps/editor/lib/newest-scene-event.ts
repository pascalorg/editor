/**
 * The event that stands for all of them: each holds the whole scene, so the one of the highest
 * version. Two processes may save in one order and append their events in the other, so it is not
 * always the last.
 */
export function newestSceneEvent<Event extends { version: number }>(
  events: readonly Event[],
): Event | undefined {
  return events.reduce<Event | undefined>(
    (newest, event) => (newest && newest.version > event.version ? newest : event),
    undefined,
  )
}
