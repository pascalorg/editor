import { refuse } from '../agent-tools/refusal'
import type { AnyNode } from '../schema'

type Fields = Readonly<Record<string, unknown>>

const RECEIPT = 'terrainEffect'

/**
 * What a caller writes on a ramp, without the receipt of the ground it moved. The ramp planners own
 * that: it says what a deletion gives back, so a caller that could clear or replace it would leave
 * the ground cut for good. Restating the stored one is what sending a read node back does, and is
 * dropped; any other is refused. `stored` is the ramp as it stands, undefined for one being created.
 */
export function withoutRampReceipt<Data extends Fields>(
  ramp: Pick<AnyNode, 'id' | 'type'>,
  data: Data,
  stored?: Fields,
): Data {
  if (ramp.type !== 'ramp' || !(RECEIPT in data)) return data
  const { [RECEIPT]: sent, ...rest } = data
  if (JSON.stringify(sent ?? null) !== JSON.stringify(stored?.[RECEIPT] ?? null))
    refuse(
      'immutable_field',
      `"${RECEIPT}" of ramp "${ramp.id}" is the record of the ground it moved, written with its grading. Leave it out: the ground follows the ramp's own fields, and comes back when it is deleted.`,
      { id: ramp.id, field: RECEIPT },
    )
  return rest as unknown as Data
}
