import { EXISTING_REFERENCES } from '../contracts/reference-inventory'

/** Editable scene references with graph validators; tree and derived fields stay separate. */
export const SCENE_REFERENCE_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    EXISTING_REFERENCES.filter(
      (reference) =>
        reference.namespace === 'node' &&
        (reference.path === 'typeId' || reference.path.endsWith('.target')),
    ).map((reference) => [reference.path, Object.freeze([...(reference.targetKinds ?? [])])]),
  ),
)
