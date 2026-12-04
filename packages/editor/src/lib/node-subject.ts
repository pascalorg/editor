import {
  type AnyNode,
  type AnyNodeId,
  type MessageDescriptor,
  nodeRegistry,
  type PascalI18n,
  useScene,
} from '@pascal-app/core'
import { useMemo } from 'react'
import { nodeClassDescriptor, nodeLabelDescriptor } from '../i18n/node-messages'

/**
 * What a node is called: its building class when its kind names classes (the class of the
 * addressed part when `subId` names one), else its kind's label.
 */
export function nodeSubjectDescriptor(
  node: AnyNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  subId: string | null = null,
): MessageDescriptor | undefined {
  const presentation = nodeRegistry.get(node.type)?.presentation
  if (!presentation) return undefined
  const classes = presentation.classes
  const key = classes?.of(node, subId, (id) => nodes[id])
  const english = key ? classes?.labels[key] : undefined
  return english && key
    ? nodeClassDescriptor(node.type, key, english)
    : nodeLabelDescriptor(node.type, presentation.label)
}

/** A subject inside a sentence such as "Move {kind}": lower case in the current locale. */
export function subjectInSentence(subject: MessageDescriptor, i18n: PascalI18n): string {
  return i18n._(subject).toLocaleLowerCase(i18n.getLocale())
}

/**
 * `nodeSubjectDescriptor` for a node in the scene. Re-renders only when the subject changes
 * (a class or kind), not on every edit to the node.
 */
export function useNodeSubject(
  id: AnyNodeId | null | undefined,
  subId: string | null = null,
): MessageDescriptor | undefined {
  const key = useScene((s) => {
    const node = id ? s.nodes[id] : undefined
    const subject = node ? nodeSubjectDescriptor(node, s.nodes, subId) : undefined
    return subject ? JSON.stringify([subject.id, subject.message]) : null
  })
  return useMemo(() => {
    if (!key) return undefined
    const [subjectId, message] = JSON.parse(key) as [string, string]
    return { id: subjectId, message }
  }, [key])
}
