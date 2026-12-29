import { roomProbeBindings } from './room-pmrem'

/**
 * What changes in the frame a room's reflection cube starts or stops serving the materials: they
 * swap it for the lamp highlights of the analytic fallback, so an image kept from before is stale.
 */
export function probePublication(renderer: object): unknown[] {
  const { metadata, roomCount } = roomProbeBindings(renderer)
  return [metadata.value, metadata.value.version, roomCount.value]
}
