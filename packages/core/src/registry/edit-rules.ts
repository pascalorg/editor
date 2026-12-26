import type { AnyNode } from '../schema/types'

type Nodes = Readonly<Record<string, AnyNode>>

/** What a rule adds to an edit. A field set to `undefined` is removed. */
export type EditRuleChanges = {
  update?: readonly { id: string; data: Readonly<Record<string, unknown>> }[]
  create?: readonly { node: AnyNode; parentId: string }[]
  remove?: readonly string[]
}

export type SettledEdit = {
  before: Nodes
  after: Nodes
  changed: Iterable<string>
  /**
   * The edit may be one part of a larger change its writer sends in several: what looks left
   * behind here may come in the next part. Nothing can be created or removed.
   */
  partial?: boolean
  /**
   * The edit is an undo or a redo: it gives back what a step took as it was. A rule may still fit to
   * the scene of now what it works out, and leaves alone what a person chose.
   */
  restores?: boolean
}

/**
 * Something derived from other nodes that an edit of those brings along (`Plugin.editRules`). It
 * runs once the edit has settled, inside the same change, so the edit and what it brings are one
 * commit and one undo step for whoever writes it. A proposed inverse can settle against the
 * current scene. Replaying a complete commit already carries the result and skips the rule.
 * This is a pure function of the two scenes. An edit that leaves nothing to write returns null.
 */
export type EditRule = {
  id: string
  settle(edit: SettledEdit): EditRuleChanges | null
}

const rules = new Map<string, EditRule>()

/** Registering an id again replaces that rule. Returns its removal. */
export function registerEditRule(rule: EditRule): () => void {
  rules.set(rule.id, rule)
  return () => {
    if (rules.get(rule.id) === rule) rules.delete(rule.id)
  }
}

export function editRules(): readonly EditRule[] {
  return [...rules.values()]
}
