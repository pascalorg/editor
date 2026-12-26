import { nodeRegistry, type Presentation } from '@pascal-app/core'
import type { PointTarget } from './types'

type AskWords = NonNullable<Presentation['ask']>

const SEVERAL: AskWords = {
  first: ['Make these match', 'Line them up', 'Space them evenly'],
  next: ['Make them bigger', 'Change their colour', 'Group them', 'Remove the second one'],
}
const AREA: AskWords = {
  first: ['What’s wrong here?', 'Make this match the reference', 'Tidy this up'],
  next: ['Add something here', 'Clear this space', 'Make it brighter', 'Change the floor here'],
}
const ANYTHING: AskWords = {
  first: ['Tell me about this', 'Change its finish', 'Remove it'],
  next: ['Make it bigger', 'Change the colour', 'Move it 50 cm', 'Duplicate it'],
}

const definitionWords = (target: PointTarget) => nodeRegistry.get(target.type)?.presentation?.ask

/** The words for what is pointed at: its definition's own. A region is an area whatever it holds. */
function wordsFor(targets: readonly PointTarget[], isRegion: boolean): AskWords {
  if (isRegion || targets.length === 0) return AREA
  if (targets.length > 1) return SEVERAL
  return definitionWords(targets[0]!) ?? ANYTHING
}

/**
 * Three chips chosen locally, with no model call, so they are there on the first frame and teach
 * what Pascal can do here (spec 2.4).
 */
export function suggestionsFor(
  targets: readonly PointTarget[],
  { isRegion = false, emptyRoom = false } = {},
): string[] {
  const { first } = wordsFor(targets, isRegion)
  return emptyRoom ? ['Furnish this room', ...first.slice(1)] : [...first]
}

/** "Ask about Kitchen…", "Ask about this window…", "Ask about these…", "Ask about this area…". */
export function placeholderFor(targets: readonly PointTarget[]): string {
  if (targets.length === 0) return 'Ask about this area…'
  if (targets.length > 1) return 'Ask about these…'
  const [only] = targets as [PointTarget]
  const words = definitionWords(only)
  if (!words) return 'Ask about this…'
  return `Ask about ${words.noun ? `this ${words.noun}` : only.name}…`
}

const plain = (words: string) =>
  words
    .trim()
    .toLowerCase()
    .replace(/[.!?…]+$/u, '')

/**
 * Three chips for asking again on what a turn just changed ("Change more"): the next things to
 * try, never the words that were just sent.
 */
export function followUpSuggestionsFor(
  targets: readonly PointTarget[],
  justAsked: string,
  isRegion = false,
): string[] {
  const sent = plain(justAsked)
  return wordsFor(targets, isRegion)
    .next.filter((chip) => plain(chip) !== sent)
    .slice(0, 3)
}
