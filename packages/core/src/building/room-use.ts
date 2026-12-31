/**
 * What a room is for: the use its zone declares (`metadata.intent`), else read from its name (as
 * `room-habitable.ts` does for windows). The patterns are the scene program's
 * (`inferRoomType`, apps/community scene-program/library.ts, English only, first match wins) with the
 * French the houses are named in, and `laundry`, which the program folds into `other`. The uses are
 * the design brief's (`ROOM_USES`), so a room the brief announces and a room the scene holds are
 * compared in one vocabulary.
 */

import type { ZoneNode } from '../schema'

/** What a room is for, in the words the scene's own room types use, with laundry besides. */
export const ROOM_USES = [
  'bedroom',
  'bathroom',
  'kitchen',
  'living',
  'dining',
  'office',
  'hallway',
  'laundry',
  'garage',
  'other',
] as const

export type RoomUse = (typeof ROOM_USES)[number]

/**
 * A name as one comparison sees it: lower case, accents stripped, curly apostrophes straight,
 * spaces collapsed ("Salle d’eau" and "salle d'eau" are one name).
 */
export function foldRoomName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** A name that opens with a circulation word is a hallway whatever follows: "Hall des chambres". */
const CIRCULATION_FIRST =
  /^(hall|halle|couloir|palier|vestibule|galerie|entree|corridor|landing|foyer|passage|degagement)\b/

/**
 * A name that ends in a circulation noun (and perhaps a number) is a hallway whatever its first word
 * says: "Study lobby", "Lower gallery", "Kitchen hall 2". One that ends in a closet is storage.
 */
const CIRCULATION_LAST =
  /\b(hall|hallway|entry|entrance|landing|corridor|foyer|vestibule|lobby|gallery|galerie|couloir|palier|entree|degagement)(?: \d+)?$/
const STORAGE_LAST = /\b(closet|dressing room|walk[- ]?in(?: closet)?)$/
/** A food store named last is storage ("Kitchen pantry"), unless joined on: "Kitchen & pantry" is a kitchen. */
const FOOD_STORE_LAST = /(?<!(?:&|\+|\/|,|\band|\bet)\s*)\b(?:pantry|larder)(?: \d+)?$/

/**
 * A bed word as a word of its own: "Bed 1", "Bedroom 2", "Chambre". A name with one and a word for what stands beside a bedroom
 * without being one (the way into it, its robe, its ensuite) is that other thing: "Bed 1 Entry" is the way into a bedroom, "Bed 3 WIR"
 * its walk-in robe. Without this the bedroom pattern, which comes before the others, takes them.
 */
const BED_WORD = /\b(?:beds?|bedrooms?|chambres?)(?![a-z])/g
const BED_ANNEX =
  /\b(?:entry|entrance|entree|hall|hallway|passage|corridor|couloir|degagement|vestibule|landing|palier|robes?|wardrobe|walk[- ]?in|wir|ensuite|en-suite)\b/

/**
 * In order, the first match wins: "family bathroom" is a bathroom, not a living room; "dressing of
 * the suite" is storage, not a bedroom. A bare "office" is an office, as the scene program has always
 * read it, though in a French house it is the pantry beside the kitchen: an office is owed no
 * window and asked for no tile, so the pantry is not wrongly held to either. A cellier is storage,
 * and so are a pantry, a larder and a cellar: none is owed a kitchen's window or appliances.
 */
const PATTERNS: readonly (readonly [RegExp, RoomUse])[] = [
  [
    /bath|shower|\bwc\b|toilet|ensuite|en-suite|powder|\bbains?\b|\bsdb\b|salle d'eau|douche|sanitaire|lavabo|lavatory|washroom|restroom/,
    'bathroom',
  ],
  [/laundry|buanderie|lingerie|utility|laverie/, 'laundry'],
  [/dressing|walk-?in|closet|wardrobe|storage|rangement|placard|cellier|mud ?room/, 'other'],
  [/bed(?!side)|nursery|chambre|\bsuite\b|dortoir|dormitory/, 'bedroom'],
  [/kitchen|cuisine|garde-manger/, 'kitchen'],
  [/dining|salle a manger/, 'dining'],
  [/living|parlou?r|lounge|family|sitting|salon|sejour|piece de vie|great room/, 'living'],
  [
    /hall|entry|entrance|landing|corridor|foyer|vestibule|lobby|gallery|stair|entree|palier|couloir|escalier|galerie|degagement|passage/,
    'hallway',
  ],
  [/office|study|\bden\b|library|workspace|bureau|bibliotheque/, 'office'],
  [/garage|carport|parking/, 'garage'],
  [/pantry|larder|\bcellar\b/, 'other'],
]

// Explicit bedroom nouns, rather than ambiguous words for any room (habitación, Zimmer, camera).
// Unicode letter boundaries also accept numbered names in Cyrillic; CJK names need no spaces.
const TRANSLATED_BEDROOM =
  /(?<!\p{L})(?:dormitorios?|schlafzimmer|camera da letto|camere da letto|quartos?|slaapkamers?|спальн(?:я|и|е|ю))(?!\p{L})|卧室|臥室|寝室/u
// クローゼット folds to クロセット: the existing fold removes voicing and vowel-length marks.
const TRANSLATED_BEDROOM_ANNEXES: readonly (readonly [RegExp, RoomUse])[] = [
  [
    /(?<!\p{L})(?:bano|aseo|banho|badezimmer|bad|bagno|banheiro|casa de banho|badkamer|ванная|ваннои|санузел)(?!\p{L})|浴室|卫生间|衛生間|洗手间|洗手間|風呂|トイレ/u,
    'bathroom',
  ],
  [
    /(?<!\p{L})(?:pasillo|flur|gang|corridoio|corredor|overloop|коридор|прихожая)(?!\p{L})|走廊|过道|過道|廊下/u,
    'hallway',
  ],
  [
    /(?<!\p{L})(?:armario|vestidor|schrank|kleiderschrank|ankleide|ankleidezimmer|armadio|guardaroba|guardarropa|guarda-roupa|roupeiro|closet|kast|kledingkast|inloopkast|гардероб|гардеробная|шкаф)(?!\p{L})|衣柜|衣櫃|衣帽间|衣帽間|クロセット|押し?入/u,
    'other',
  ],
]

/** The use a room's name gives it; `other` when the name says none. */
function originalRoomUse(folded: string): RoomUse | undefined {
  if (CIRCULATION_FIRST.test(folded) || CIRCULATION_LAST.test(folded)) return 'hallway'
  if (STORAGE_LAST.test(folded) || FOOD_STORE_LAST.test(folded)) return 'other'
  if (BED_ANNEX.test(folded) && folded.match(BED_WORD)) {
    const beside = originalRoomUse(
      folded
        .replace(BED_WORD, ' ')
        .replace(/\b\d+\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    if (beside !== 'bedroom') return beside ?? 'other'
  }
  for (const [pattern, use] of PATTERNS) if (pattern.test(folded)) return use
  return undefined
}

/** Original matches, including explicit storage, always precede the new bedroom vocabulary. */
export function roomUseOfName(name: string): RoomUse {
  const folded = foldRoomName(name)
  const original = originalRoomUse(folded)
  if (original !== undefined) return original
  if (/\bguest room\b|\bkids'? room\b/.test(folded)) return 'bedroom'
  const translatedBedroom = TRANSLATED_BEDROOM.test(folded)
  if (translatedBedroom) {
    for (const [pattern, use] of TRANSLATED_BEDROOM_ANNEXES) if (pattern.test(folded)) return use
    if (BED_ANNEX.test(folded)) return roomUseOfName(folded.replace(TRANSLATED_BEDROOM, ' '))
  }
  return translatedBedroom ? 'bedroom' : 'other'
}

/**
 * The uses a zone's `metadata.intent` declares in one word. Only words the name patterns above
 * would not read the same way, or would read as nothing, need an entry.
 */
const INTENT_USES: Readonly<Record<string, RoomUse>> = {
  storage: 'other',
  store: 'other',
  pantry: 'other',
  larder: 'other',
  cellar: 'other',
  workshop: 'other',
  nave: 'other',
  choir: 'other',
  chancel: 'other',
  sanctuary: 'other',
  chapel: 'other',
  other: 'other',
  utility: 'laundry',
  parlour: 'living',
  parlor: 'living',
  circulation: 'hallway',
}

/**
 * What a zone is for: the use its `metadata.intent` declares, else the one its name gives. An intent
 * that names no use known here ("cosy") leaves the name to say.
 */
export function roomUseOfZone(zone: Pick<ZoneNode, 'name' | 'metadata'>): RoomUse {
  const declared = zone.metadata?.intent
  if (typeof declared === 'string') {
    const intent = foldRoomName(declared.replace(/[-_]/g, ' '))
    if (Object.hasOwn(INTENT_USES, intent)) return INTENT_USES[intent]!
    const use = originalRoomUse(intent)
    if (use !== undefined) return use
  }
  return roomUseOfName(zone.name ?? '')
}

const OUTDOOR_USE =
  /\b(outdoor|outside|exterior|terrace|balcony|patio|porch|courtyard|garden|open air|alfresco|veranda|verandah|deck|pergola|carport|void|shaft|crawl ?space|non ?habitable|uninhabitable|unoccupied)\b/i

/** A room that is not indoors: open on a side, or named or declared for an outdoor or unoccupied space (porch, alfresco, balcony, void). */
export const isOutdoorRoom = (zone: Pick<ZoneNode, 'name' | 'occupancy' | 'enclosureStatus'>) =>
  zone.enclosureStatus === 'open' ||
  OUTDOOR_USE.test(`${zone.occupancy ?? ''} ${zone.name ?? ''}`.replace(/[-_]/g, ' '))

/** Rooms that are wet: tiled floors or walls are expected of them. */
export const isWetRoomUse = (use: RoomUse) => use === 'bathroom' || use === 'laundry'

/** Rooms whose walls meet a finished floor in view: the ones skirting is expected in. */
export const isSkirtedRoomUse = (use: RoomUse) =>
  use === 'bedroom' || use === 'living' || use === 'dining' || use === 'office' || use === 'hallway'
