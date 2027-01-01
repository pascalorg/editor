import type {
  ReferenceDeclaration,
  ReferenceDeletePolicy,
  ReferenceNamespace,
  ReferencePresetPolicy,
  ReferenceRole,
} from '../registry/types'
import { ELEMENT_BASE_KINDS } from '../schema/element-base-kinds'
import { FREE_ELEMENT_CLASSES, HELD_ELEMENT_CLASSES } from '../schema/element-classes'
import { DRAINAGE_PEERS } from '../schema/port-link'
import { PORT_NODE_KINDS } from '../services/ports'
import { BIM_NODE_REFERENCES } from './bim-references'

/**
 * How today's code reads an inventoried reference: a plain `path`, a
 * `prefixed` value (`prefix` + id), or `linked-by`, a derived, unpersisted
 * relation computed by `relations.linkedBy`.
 */
export type ReferenceExtractor = 'path' | 'prefixed' | 'linked-by'

/** Operations that own each persisted relationship. */
export type ReferenceRemapSite =
  | 'clone-scene-graph'
  | 'clone-level-subtree'
  | 'clone-nodes-into'
  | 'scene-clipboard'
  | 'level-duplication'
  | 'wall-merge'
  | 'wall-split'
  | 'wall-topology'
  | 'delete-nodes'

/**
 * One row of the existing-reference inventory (A-02): a declaration plus
 * how today's code handles it. `kind` is a node kind, `*` for every kind whose
 * schema has `path`, or `#scene` for scene-root records (`rootNodeIds`,
 * `collections`). Derived `linked-by` rows use the path `#linkedBy`.
 */
export type ExistingReference = ReferenceDeclaration & {
  kind: string
  extractor: ReferenceExtractor
  /** `linked-by` rows: the derivation rule. */
  linkedBy?: 'endpoint-match' | 'polygon-share'
  remaps: readonly ReferenceRemapSite[]
  /** A whole project cannot keep this relation to an absent owner. */
  dropExternal?: boolean
  note?: string
}

// Hierarchy, port graphs and scoped part ids have their own consistency rules.
// Only node ids travel through the reference editor. An absent clone site means
// that operation deliberately retains the original value.
type Row = Omit<ExistingReference, 'extractor' | 'remaps'> & {
  extractor?: ExistingReference['extractor']
  remaps?: readonly ReferenceRemapSite[]
}

const row = (r: Row): ExistingReference => ({ extractor: 'path', remaps: [], ...r })

const policy = (
  namespace: ReferenceNamespace,
  role: ReferenceRole,
  onDelete: ReferenceDeletePolicy,
  onPreset: ReferencePresetPolicy,
) => ({ namespace, role, onDelete, onPreset })

const CLONES: readonly ReferenceRemapSite[] = ['clone-scene-graph', 'clone-level-subtree']
const WALL_TOPOLOGY: readonly ReferenceRemapSite[] = ['wall-merge', 'wall-split', 'wall-topology']

/** Inline `MaterialSchema` fields; each carries a texture URL and a sibling `<field>Preset`. */
const MATERIAL_FIELDS = [
  'material',
  'edgeMaterial',
  'exteriorMaterial',
  'fasciaMaterial',
  'gableLeftMaterial',
  'gableRightMaterial',
  'glassMaterial',
  'heelMaterial',
  'interiorMaterial',
  'panelMaterial',
  'railingMaterial',
  'sideMaterial',
  'topMaterial',
  'treadMaterial',
  'wallMaterial',
] as const

/** A `MaterialSchema.texture`'s maps, each an asset URL. */
const TEXTURE_MAPS = [
  'url',
  'normalMap',
  'bumpMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'displacementMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'anisotropyMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'thicknessMap',
] as const

const textureRows = (material: string) =>
  TEXTURE_MAPS.map((map) =>
    row({
      kind: '*',
      path: `${material}.texture.${map}`,
      ...policy('asset', 'content', 'keep', 'keep'),
      note: 'Texture by URL; a dangling URL renders the material without that map.',
    }),
  )

const materialRows = MATERIAL_FIELDS.flatMap((field) => [
  ...textureRows(field),
  row({
    kind: '*',
    path: `${field}Preset`,
    ...policy('material', 'content', 'keep', 'keep'),
    note: 'Library material preset name.',
  }),
])

const measurementAnchorRows = (
  kind: string,
  prefix: string,
  remaps: readonly ReferenceRemapSite[],
) => [
  row({
    kind,
    path: `${prefix}.reference.nodeId`,
    ...policy('node', 'host', 'keep', 'keep'),
    remaps,
    note: 'The anchor already carries its fallback point.',
  }),
  row({
    kind,
    path: `${prefix}.reference.featureId`,
    ...policy('surface', 'host', 'keep', 'keep'),
    owner: `${prefix}.reference.nodeId`,
    note: 'Measurement feature (face, edge or point) of the anchored node; owner-scoped, survives clone.',
  }),
]

const ELEMENT_CLONES: readonly ReferenceRemapSite[] = [...CLONES, 'clone-nodes-into']
const ELEMENT_SHAPES = [
  { kind: 'element', prefix: 'shapeSource' },
  { kind: 'element-type', prefix: 'shapeSource' },
  { kind: 'element-type', prefix: 'parts[].shape' },
]
const elementShapeReferences = ELEMENT_SHAPES.flatMap(({ kind, prefix }) => [
  ...['pin.id', 'pin.hash', 'recipeId'].map((path) =>
    row({ kind, path: `${prefix}.${path}`, ...policy('asset', 'content', 'keep', 'keep') }),
  ),
  ...[
    'source.images.thumbnail',
    ...TEXTURE_MAPS.map((key) => `plainGeometry.materialSlots[].material.texture.${key}`),
  ].map((path) =>
    row({ kind, path: `${prefix}.${path}`, ...policy('asset', 'content', 'keep', 'keep') }),
  ),
  row({
    kind,
    path: `${prefix}.plainGeometry.materialSlots[].material.id`,
    ...policy('material', 'content', 'keep', 'keep'),
  }),
])

const baseReferences: readonly ExistingReference[] = [
  row({
    kind: 'wall',
    path: 'links[].target',
    ...policy('node', 'connection', 'drop', 'strip'),
    targetKinds: ['wall'],
    remaps: [...CLONES, 'clone-nodes-into', 'delete-nodes', 'scene-clipboard'],
  }),
  ...Object.entries(DRAINAGE_PEERS).map(([kind, peer]) =>
    row({
      kind,
      path: 'links[].target',
      ...policy('node', 'connection', 'drop', 'strip'),
      targetKinds: [peer],
      remaps: [...CLONES, 'clone-nodes-into', 'delete-nodes', 'scene-clipboard'],
    }),
  ),
  ...PORT_NODE_KINDS.map((kind) =>
    row({
      kind,
      path: 'links[].target',
      ...policy('node', 'connection', 'drop', 'strip'),
      targetKinds: [...PORT_NODE_KINDS],
      remaps: [...CLONES, 'clone-nodes-into', 'delete-nodes', 'scene-clipboard'],
    }),
  ),
  ...[
    'procedural-item',
    'element',
    'shelf',
    'spawn',
    'robot',
    'item',
    'block',
    'column',
    'elevator',
    'hvac-equipment',
    'duct-terminal',
    'pipe-trap',
    'roof-vent',
    'cupola',
    'solar-panel',
    'chimney',
    'dormer',
    'gutter',
    'skylight',
  ].map((kind) =>
    row({
      kind,
      path: 'surfaceBinding.feature',
      extractor: 'prefixed',
      prefix: 'countertop:',
      ...policy('node', 'control', 'keep', 'keep'),
      targetKinds: ['cabinet-module'],
      remaps: ELEMENT_CLONES,
    }),
  ),
  ...[
    'procedural-item',
    'element',
    'shelf',
    'spawn',
    'robot',
    'item',
    'block',
    'column',
    'elevator',
    'hvac-equipment',
    'duct-terminal',
    'pipe-trap',
    'roof-vent',
    'cupola',
    'solar-panel',
    'chimney',
    'dormer',
    'gutter',
    'skylight',
  ].map((kind) =>
    row({
      kind,
      path: 'surfaceBinding.target',
      ...policy('node', 'control', 'keep', 'keep'),
      targetKinds: [
        'wall',
        'slab',
        'ceiling',
        'roof-segment',
        'shelf',
        'item',
        'procedural-item',
        'cabinet',
        'block',
        'column',
      ],
      remaps: ELEMENT_CLONES,
    }),
  ),
  row({
    kind: 'wall',
    path: 'top.target',
    ...policy('node', 'control', 'keep', 'keep'),
    targetKinds: ['level'],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'zone',
    path: 'top.target',
    ...policy('node', 'control', 'keep', 'keep'),
    targetKinds: ['level', 'roof'],
    remaps: ELEMENT_CLONES,
  }),
  ...['base', 'top', 'planBinding.primary', 'planBinding.secondary'].map((prefix) =>
    row({
      kind: 'element',
      path: `${prefix}.target`,
      ...policy('node', 'control', 'keep', 'keep'),
      targetKinds: prefix.startsWith('planBinding') ? ['structural-grid'] : ['level'],
      remaps: ELEMENT_CLONES,
    }),
  ),
  ...['planBinding.primary', 'planBinding.secondary'].map((prefix) =>
    row({
      kind: 'column',
      path: `${prefix}.target`,
      ...policy('node', 'control', 'keep', 'keep'),
      targetKinds: ['structural-grid'],
      remaps: ELEMENT_CLONES,
    }),
  ),
  ...['structural-grid', 'wall', 'element'].map((kind) =>
    row({
      kind,
      path: 'showOnLevels[]',
      ...policy('node', 'membership', 'drop', 'strip'),
      targetKinds: ['level'],
      remaps: ELEMENT_CLONES,
    }),
  ),
  ...elementShapeReferences,
  ...['element', 'element-type'].map((kind) =>
    row({
      kind,
      path: 'contracts.hostsOpening[].surfaceId',
      ...policy('surface', 'internal', 'keep', 'keep'),
    }),
  ),
  row({
    kind: 'element',
    path: 'containedIn',
    ...policy('node', 'hierarchy', 'cascade', 'strip'),
    targetKinds: ['level', 'building', 'site'],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'element',
    path: 'typeId',
    ...policy('node', 'internal', 'keep', 'keep'),
    targetKinds: ['element-type'],
    remaps: ELEMENT_CLONES,
    note: 'Deleting an in-use type is rejected. Subtree clones preserve external shared types; whole scenes remap them.',
  }),
  row({
    kind: 'element-type',
    path: 'parts[].typeId',
    ...policy('node', 'internal', 'keep', 'keep'),
    targetKinds: ['element-type'],
    remaps: ELEMENT_CLONES,
    note: 'Transaction validation rejects deleting a referenced type.',
  }),
  row({
    kind: 'element',
    path: 'partOf.assemblyId',
    ...policy('node', 'hierarchy', 'cascade', 'strip'),
    targetKinds: ['element', ...FREE_ELEMENT_CLASSES],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'element',
    path: 'partOf.partId',
    ...policy('part', 'internal', 'keep', 'keep'),
    owner: 'partOf.assemblyId',
  }),
  row({
    kind: 'element',
    path: 'hostedBy.hostId',
    ...policy('node', 'host', 'cascade', 'strip'),
    targetKinds: ['element', ...FREE_ELEMENT_CLASSES],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'element',
    path: 'hostedBy.hostPlacementId',
    ...policy('part', 'host', 'keep', 'keep'),
    owner: 'hostedBy.hostId',
  }),
  row({
    kind: 'element',
    path: 'hostedBy.surfaceId',
    ...policy('surface', 'host', 'keep', 'keep'),
    owner: 'hostedBy.hostId',
  }),
  row({
    kind: 'element',
    path: 'hostedBy.partKey',
    ...policy('part', 'host', 'keep', 'keep'),
    owner: 'hostedBy.hostId',
  }),
  row({
    kind: 'element',
    path: 'supportedBy.nodeId',
    ...policy('node', 'host', 'keep', 'strip'),
    sentinels: ['ground'],
    dependents: ['supportedBy.offset'],
    remaps: ELEMENT_CLONES,
    note: 'Deleting an in-use support is rejected until the link is removed.',
  }),
  row({
    kind: 'element',
    path: 'supportedBy.surfaceId',
    ...policy('surface', 'host', 'keep', 'keep'),
    owner: 'supportedBy.nodeId',
  }),
  ...['placements.rows[]', 'placements.retainedOverrides.*'].flatMap((prefix) => [
    row({
      kind: 'element',
      path: `${prefix}.slotOverrides.*`,
      ...policy('material', 'content', 'keep', 'keep'),
    }),
    row({
      kind: 'element',
      path: `${prefix}.partOverrides.*.slotOverrides.*`,
      ...policy('material', 'content', 'keep', 'keep'),
    }),
  ]),

  // ─── Hierarchy ────────────────────────────────────────────────────
  row({
    kind: '*',
    path: 'parentId',
    ...policy('node', 'hierarchy', 'cascade', 'strip'),
    remaps: [
      ...CLONES,
      'clone-nodes-into',
      'scene-clipboard',
      'level-duplication',
      ...WALL_TOPOLOGY,
    ],
  }),
  row({
    kind: '*',
    path: 'children[]',
    ...policy('node', 'hierarchy', 'drop', 'keep'),
    remaps: [
      ...CLONES,
      'clone-nodes-into',
      'scene-clipboard',
      'level-duplication',
      ...WALL_TOPOLOGY,
      'delete-nodes',
    ],
  }),
  row({
    kind: 'procedural-item',
    path: 'attachments.@key',
    dropExternal: true,
    ...policy('node', 'hierarchy', 'drop', 'keep'),
    remaps: ['clone-scene-graph', 'clone-nodes-into'],
    note: 'Record key: a hosted child id. The level-subtree clone keeps the old key.',
  }),
  row({
    kind: 'procedural-item',
    path: 'attachments.*',
    ...policy('surface', 'internal', 'drop', 'keep'),
    note: 'Recipe surface of this item that the keyed child sits on.',
  }),
  row({
    kind: '#scene',
    path: 'rootNodeIds[]',
    ...policy('node', 'hierarchy', 'drop', 'keep'),
    remaps: ['clone-scene-graph', 'delete-nodes'],
  }),

  // ─── Hosts and supports ───────────────────────────────────────────
  row({
    kind: '*',
    path: 'wallId',
    dropExternal: true,
    ...policy('node', 'host', 'cascade', 'strip'),
    targetKinds: ['wall'],
    dependents: ['side', 'wallT'],
    remaps: [...ELEMENT_CLONES, 'scene-clipboard', ...WALL_TOPOLOGY],
    note: 'Items, procedural items, doors and windows hosted as wall children.',
  }),
  row({
    kind: '*',
    path: 'roofSegmentId',
    dropExternal: true,
    ...policy('node', 'host', 'cascade', 'strip'),
    targetKinds: ['roof-segment'],
    dependents: ['roofFace', 'side'],
    remaps: ELEMENT_CLONES,
    note: 'Roof accessories, and doors/windows/items on a segment wall face.',
  }),
  row({
    kind: 'window',
    path: 'corner.partnerId',
    ...policy('node', 'connection', 'drop', 'strip'),
    targetKinds: ['window'],
    remaps: [...ELEMENT_CLONES, 'scene-clipboard'],
    note: "A corner window's other side: copied with it, the copy names the partner's copy; copied alone, or once its partner is deleted, the link is cleared.",
  }),
  row({
    kind: 'window',
    path: 'dormerId',
    ...policy('node', 'host', 'cascade', 'strip'),
    targetKinds: ['dormer'],
    dependents: ['dormerFace'],
    remaps: ELEMENT_CLONES,
  }),
  ...(['startTarget', 'endTarget'] as const).map((reference) =>
    row({
      kind: 'ramp',
      path: `${reference}.target`,
      ...policy('node', 'connection', 'keep', 'strip'),
      targetKinds: ['door', 'level'],
      dependents: [`${reference}.partId`, `${reference}.placementId`],
      remaps: ['clone-scene-graph'],
      note: 'The modeled endpoint a ramp is measured against, not its host. Missing targets remain unmatched diagnostics; the authored profile stays in place.',
    }),
  ),
  row({
    kind: 'ramp',
    path: 'terrainEffect.site.target',
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['site'],
    dependents: ['terrainEffect.site.partId', 'terrainEffect.site.placementId'],
    remaps: ['clone-scene-graph'],
    note: 'The Site whose ground this grading receipt can restore. The receipt is scene-local ownership, not reusable preset content.',
  }),
  row({
    kind: 'item',
    path: 'blockFaceId',
    ...policy('surface', 'host', 'cascade', 'strip'),
    owner: 'parentId',
    note: 'Block topology face id; owner-scoped, survives clone.',
  }),
  row({
    kind: '*',
    path: 'supportSlabId',
    dropExternal: true,
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['slab'],
    sentinels: ['ground'],
    remaps: [...ELEMENT_CLONES, 'delete-nodes'],
    note: "'ground' pins the node to the level base; deleting the slab strips the field.",
  }),
  row({
    kind: 'stair',
    path: 'deckSlabId',
    dropExternal: true,
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['slab'],
    remaps: [...ELEMENT_CLONES, 'delete-nodes'],
  }),
  row({
    kind: 'fence',
    path: 'supportSurfaceNodeId',
    ...policy('node', 'host', 'drop', 'strip'),
    remaps: [...CLONES, 'clone-nodes-into', 'delete-nodes', 'scene-clipboard'],
    note: 'A registered walking surface supporting a railing.',
  }),
  row({
    kind: 'stair',
    path: 'destinationSurfaceId',
    ...policy('node', 'host', 'drop', 'strip'),
    remaps: [...CLONES, 'clone-nodes-into', 'delete-nodes', 'scene-clipboard'],
    note: 'A registered top surface supporting a stair connection.',
  }),
  row({
    kind: 'roof',
    path: 'support.roofSegmentId',
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['roof-segment'],
    remaps: ELEMENT_CLONES,
    note: "Only on the `support.kind: 'roof'` branch.",
  }),
  row({
    kind: 'lean-to-extension',
    path: 'hostRoofId',
    dropExternal: true,
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['roof'],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'lean-to-extension',
    path: 'hostRoofSegmentId',
    dropExternal: true,
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['roof-segment'],
    dependents: ['hostRoofEdge', 'hostRoofEdgeRange', 'hostKind', 'hostHeightOffset'],
    remaps: ELEMENT_CLONES,
  }),
  row({
    kind: 'building',
    path: 'groundLevelId',
    ...policy('node', 'control', 'drop', 'keep'),
    targetKinds: ['level'],
    remaps: ['clone-scene-graph'],
    note: 'The level at grade, the ground line of the stack. A level of another building, or a deleted one, is no ground level: the line is read off the elevations again (`groundLevelOf`).',
  }),
  row({
    kind: 'lean-to-extension',
    path: 'hostSlabId',
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['slab'],
    dependents: ['hostSlabEdgeIndex', 'hostSlabEdgeT', 'hostKind', 'hostHeightOffset'],
    remaps: ['clone-scene-graph'],
  }),
  row({
    kind: '*',
    path: 'wallAttachment.wallId',
    ...policy('node', 'host', 'keep', 'strip'),
    targetKinds: ['wall'],
    dependents: [
      'wallAttachment.side',
      'wallAttachment.startUV',
      'wallAttachment.endUV',
      'wallAttachment.offset',
    ],
    remaps: ['clone-level-subtree', 'clone-scene-graph'],
    note: 'Duct and pipe runs drafted on a wall; the level-local path is the frozen pose.',
  }),
  row({
    kind: '*',
    path: 'hangerOverrides.*.hostId',
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['wall', 'ceiling'],
    remaps: ['clone-scene-graph'],
    note: 'Pinned hanger host; absent re-elects the nearest wall or ceiling.',
  }),
  row({
    kind: 'zone',
    path: 'hostZoneId',
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ELEMENT_CLONES,
    note: 'A mezzanine room: the room whose volume it stands in.',
  }),
  row({
    kind: 'floor-opening',
    path: 'hostZoneId',
    ...policy('node', 'host', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ELEMENT_CLONES,
    note: 'A hosted mezzanine opening cuts only that room’s plate.',
  }),

  // ─── Parts and topology owned by the node ─────────────────────────
  row({
    kind: '*',
    path: 'hangerOverrides.@key',
    ...policy('part', 'internal', 'drop', 'keep'),
    note: 'Hanger slot `<leg>:<index>`: an index key, not a lattice key (F3 replaces it).',
  }),
  row({
    kind: 'block',
    path: 'topology.edges[].vertexIds[]',
    ...policy('part', 'internal', 'cascade', 'keep'),
  }),
  row({
    kind: 'block',
    path: 'topology.faces[].vertexIds[]',
    ...policy('part', 'internal', 'cascade', 'keep'),
  }),

  // ─── Connections (explicit and derived) ───────────────────────────
  // Shed joints are equality labels, not node references (B3). The lean-to
  // assembly writes lean-to ids (`assembly.ts`); the bench roof-fit converter
  // writes a source face id as both owner and sole neighbour, scoping a precut
  // facet to itself. The roof system only compares them for equality.
  row({
    kind: 'roof-segment',
    path: 'shedJointOwnerId',
    ...policy('label', 'connection', 'drop', 'strip'),
    note: 'Join label of this segment: a lean-to id or a source face id. Never resolved.',
  }),
  row({
    kind: 'roof-segment',
    path: 'shedJointNeighborIds[]',
    ...policy('label', 'connection', 'drop', 'strip'),
    note: 'Owner labels this segment may miter against; empty = any sibling.',
  }),
  row({
    kind: 'wall',
    path: '#linkedBy',
    ...policy('node', 'connection', 'drop', 'strip'),
    extractor: 'linked-by',
    linkedBy: 'endpoint-match',
    targetKinds: ['wall'],
    note: 'Wall junctions: derived from coincident endpoints, never persisted; the reverse index must carry them.',
  }),
  row({
    kind: 'fence',
    path: '#linkedBy',
    ...policy('node', 'connection', 'drop', 'strip'),
    extractor: 'linked-by',
    linkedBy: 'endpoint-match',
    targetKinds: ['fence'],
  }),

  // ─── Membership ───────────────────────────────────────────────────
  row({
    kind: 'zone',
    path: 'boundaryWallIds[]',
    ...policy('node', 'membership', 'drop', 'strip'),
    remaps: ['clone-scene-graph', ...WALL_TOPOLOGY],
    note: 'The level-subtree and subtree clones copy the old wall ids into the cloned zone.',
  }),
  row({
    kind: 'zone',
    path: 'boundarySeparatorIds[]',
    ...policy('node', 'membership', 'drop', 'strip'),
    remaps: ['clone-scene-graph'],
    note: 'Derived by the structure reconciler, which rewrites it on the next pass.',
  }),
  row({
    kind: 'slab',
    path: 'zoneIds[]',
    ...policy('node', 'membership', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ELEMENT_CLONES,
    note: 'Rooms a derived plate carries; rewritten by the structure reconciler.',
  }),
  row({
    kind: 'slab',
    path: 'associatedZoneIds[]',
    ...policy('node', 'membership', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ['clone-scene-graph'],
    note: 'Rooms whose construction overlaps a manual slab, resolved once by the legacy migration.',
  }),
  row({
    kind: 'ceiling',
    path: 'zoneId',
    ...policy('node', 'membership', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ELEMENT_CLONES,
    note: 'The room a derived ceiling covers; rewritten by the structure reconciler.',
  }),
  row({
    kind: 'unit',
    path: 'members[]',
    dropExternal: true,
    ...policy('node', 'membership', 'drop', 'strip'),
    targetKinds: ['zone'],
    remaps: ['clone-scene-graph', 'level-duplication', 'delete-nodes'],
  }),
  row({
    kind: 'item',
    path: 'collectionIds[]',
    ...policy('collection', 'membership', 'drop', 'strip'),
    remaps: ['clone-scene-graph'],
    note: 'Node creation (`joinCollections`) adds a copy to the collections it names that exist and drops the rest.',
  }),
  row({
    kind: '#scene',
    path: 'collections.*.nodeIds[]',
    ...policy('node', 'membership', 'drop', 'strip'),
    remaps: ['clone-scene-graph', 'delete-nodes'],
  }),
  ...(['fromLevelId', 'toLevelId'] as const).map((path) =>
    row({
      kind: 'stair',
      path,
      ...policy('node', 'membership', 'drop', 'strip'),
      targetKinds: ['level'],
      remaps: [...ELEMENT_CLONES, 'scene-clipboard', 'delete-nodes'],
      note: 'A stair pasted onto another storey climbs from that storey.',
    }),
  ),
  ...(
    [
      'fromLevelId',
      'toLevelId',
      'defaultLevelId',
      'servedLevelIds[]',
      'disabledLevelIds[]',
      'serviceOnlyLevelIds[]',
    ] as const
  ).map((path) =>
    row({
      kind: 'elevator',
      path,
      ...policy('node', 'membership', 'drop', 'strip'),
      targetKinds: ['level'],
      remaps: [...ELEMENT_CLONES, 'scene-clipboard', 'delete-nodes'],
    }),
  ),
  row({
    kind: 'roof-segment',
    path: 'shedJointScopeId',
    ...policy('label', 'membership', 'drop', 'strip'),
    note: 'Scope label for comparing seams across roof parents; producers write a level id today.',
  }),

  // ─── Control ──────────────────────────────────────────────────────
  row({
    kind: '#scene',
    path: 'collections.*.controlNodeId',
    ...policy('node', 'control', 'drop', 'strip'),
    remaps: ['clone-scene-graph'],
    note: 'Node deletion leaves it dangling.',
  }),
  row({
    kind: 'construction-dimension',
    path: 'controllingDimensionId',
    ...policy('node', 'control', 'drop', 'strip'),
    targetKinds: ['construction-dimension'],
    remaps: [...CLONES, 'clone-nodes-into'],
  }),
  ...(['stairId', 'elevatorId', 'openingId'] as const).map((field) =>
    row({
      kind: '*',
      path: `holeMetadata[].${field}`,
      ...policy('node', 'control', 'drop', 'strip'),
      targetKinds: [
        field === 'stairId' ? 'stair' : field === 'elevatorId' ? 'elevator' : 'floor-opening',
      ],
      remaps: field === 'openingId' ? ELEMENT_CLONES : ['clone-scene-graph'],
      note: 'The cutter that owns this auto hole; its sync replaces only its own holes.',
    }),
  ),
  row({
    kind: 'ceiling',
    path: 'openingIds[]',
    ...policy('node', 'control', 'drop', 'strip'),
    targetKinds: ['floor-opening'],
    remaps: ['clone-scene-graph'],
    note: 'Openings that cut a derived ceiling; rewritten by the structure reconciler.',
  }),
  ...['base', 'top'].map((field) =>
    row({
      kind: 'floor-opening',
      path: field + '.target',
      ...policy('node', 'control', 'keep', 'keep'),
      targetKinds: ['level'],
      remaps: ELEMENT_CLONES,
    }),
  ),
  row({
    kind: 'floor-opening',
    path: 'ownerId',
    dropExternal: true,
    ...policy('node', 'control', 'cascade', 'strip'),
    remaps: ELEMENT_CLONES,
    note: 'The stair, elevator or plugin node that owns this opening and moves it with its pose.',
  }),
  row({
    kind: 'floor-opening',
    path: 'surfaceId',
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['slab', 'ceiling'],
    remaps: ['clone-scene-graph'],
    note: 'The surface an owned opening was migrated from; merge tie-break only.',
  }),
  ...(
    [
      ['legacyPlateCuts.@key', 'slab'],
      ['legacyCeilingCuts.@key', 'ceiling'],
    ] as const
  ).map(([path, target]) =>
    row({
      kind: 'floor-opening',
      path,
      ...policy('node', 'internal', 'drop', 'strip'),
      targetKinds: [target],
      remaps: target === 'slab' ? ELEMENT_CLONES : ['clone-scene-graph'],
      dropExternal: target === 'slab',
      note: 'Record key: the legacy surface whose exact cut rings this opening keeps.',
    }),
  ),
  row({
    kind: 'zone',
    path: 'floor.sourceSlabId',
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['slab'],
    remaps: ['clone-scene-graph'],
    note: 'The drawn slab this room’s floor was adopted from.',
  }),
  row({
    kind: 'zone',
    path: 'wallOverrides[].wallId',
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['wall'],
    remaps: ['clone-scene-graph'],
    note: 'A per-wall-face finish over the room’s wall material.',
  }),

  // ─── Measurements and dimensions ──────────────────────────────────
  ...measurementAnchorRows('measurement', 'measurement.points[]', [
    ...CLONES,
    'clone-nodes-into',
    'scene-clipboard',
  ]),
  ...measurementAnchorRows('measurement', 'measurement.base[]', [
    ...CLONES,
    'clone-nodes-into',
    'scene-clipboard',
  ]),
  ...measurementAnchorRows('construction-dimension', 'anchors[]', [...CLONES, 'clone-nodes-into']),

  // ─── Content: materials, assets, sources ──────────────────────────
  row({
    kind: '*',
    path: 'slots.*',
    ...policy('material', 'content', 'keep', 'keep'),
    extractor: 'prefixed',
    prefix: 'scene:',
    remaps: ['scene-clipboard'],
    note: 'Scene palette entry; clone keeps material ids by design, paste mints new ones.',
  }),
  row({
    kind: '*',
    path: 'slots.*',
    ...policy('material', 'content', 'keep', 'keep'),
    extractor: 'prefixed',
    prefix: 'library:',
    note: 'Library material; `#rrggbb` values are literal colours.',
  }),
  ...materialRows,
  ...(['legacyFaceMaterials.a', 'legacyFaceMaterials.b', 'foundation'] as const).flatMap((prefix) =>
    textureRows(`${prefix}.material`),
  ),
  ...(['legacyFaceMaterials.a', 'legacyFaceMaterials.b'] as const).map((prefix) =>
    row({
      kind: 'wall',
      path: `${prefix}.materialPreset`,
      ...policy('material', 'content', 'keep', 'keep'),
      note: 'Library material preset name of the legacy per-face finish.',
    }),
  ),
  ...(
    [
      ['zone', 'floor.finish.*'],
      ['zone', 'floor.regions[].finish.*'],
      ['zone', 'ceiling.regions[].finish.*'],
      ['ceiling', 'regions[].finish.*'],
    ] as const
  ).map(([kind, path]) =>
    row({
      kind,
      path,
      ...policy('material', 'content', 'keep', 'keep'),
      note: 'A paint finish: a MaterialRef string, or this inline material record.',
    }),
  ),
  ...(
    [
      'asset.id',
      'asset.src',
      'asset.thumbnail',
      'asset.floorPlanUrl',
      'asset.visualLods.base.url',
      'asset.visualLods.mid.url',
      'asset.visualLods.far.url',
    ] as const
  ).map((path) =>
    row({
      kind: 'item',
      path,
      ...policy('asset', 'content', 'keep', 'keep'),
      note: 'Inline catalog asset (about 1 KB per item); F8 moves it to an asset reference.',
    }),
  ),
  ...(['asset.visualLods.mid.slotIds[]', 'asset.visualLods.far.slotIds[]'] as const).map((path) =>
    row({
      kind: 'item',
      path,
      ...policy('part', 'internal', 'drop', 'keep'),
      note: "Material slot ids into the item's own slots map.",
    }),
  ),
  ...(['description.id', 'description.url', 'description.packages.*'] as const).map((path) =>
    row({
      kind: 'robot',
      path,
      ...policy('asset', 'content', 'keep', 'keep'),
      note: "The robot's catalog description: an entry, its URDF and its mesh roots, kept like an item's asset.",
    }),
  ),
  ...(['scan', 'guide'] as const).map((kind) =>
    row({ kind, path: 'url', ...policy('asset', 'content', 'keep', 'keep') }),
  ),
  row({
    kind: 'scan',
    path: 'captureSession.manifestUrl',
    ...policy('asset', 'content', 'keep', 'keep'),
  }),
  ...(['captureSession.sessionId', 'captureSession.revisionId'] as const).map((path) =>
    row({
      kind: 'scan',
      path,
      ...policy('source', 'content', 'keep', 'keep'),
      note: 'Capture provenance: stable across re-capture (R9).',
    }),
  ),
  ...(
    [
      'assembly.layers[].src',
      'assembly.backing[].src',
      'untypedBody.assembly.layers[].src',
      'untypedBody.assembly.backing[].src',
      'layerSet.layers[].src',
      'layerSet.backing[].src',
      'wallTypes[].assembly.layers[].src',
      'wallTypes[].assembly.backing[].src',
    ] as const
  ).map((path) =>
    row({
      kind: '*',
      path,
      ...policy('source', 'content', 'keep', 'strip'),
      note: 'Layer provenance (F2): a preset strips it so it never claims a source element.',
    }),
  ),
  ...(
    [
      'assembly.layers[].slot',
      'assembly.backing[].slot',
      'untypedBody.assembly.layers[].slot',
      'untypedBody.assembly.backing[].slot',
      'layerSet.layers[].slot',
      'layerSet.backing[].slot',
      'wallTypes[].assembly.layers[].slot',
      'wallTypes[].assembly.backing[].slot',
    ] as const
  ).map((path) =>
    row({
      kind: '*',
      path,
      ...policy('part', 'internal', 'drop', 'keep'),
      note: "A key into the host's own `slots`; a missing key falls back to `layer:<id>`, then the role default.",
    }),
  ),
  ...(
    [
      'assembly.presetId',
      'untypedBody.assembly.presetId',
      'layerSet.presetId',
      'wallTypes[].assembly.presetId',
    ] as const
  ).map((path) =>
    row({
      kind: '*',
      path,
      ...policy('asset', 'content', 'keep', 'keep'),
      note: 'The assembly preset a layer stack was made from.',
    }),
  ),
  row({
    kind: '*',
    path: 'buildUp.presetId',
    ...policy('asset', 'content', 'keep', 'keep'),
    note: 'The build-up preset a roof plane or ceiling took its layers from.',
  }),

  // ─── Typed provenance (D5) ────────────────────────────────────────
  row({
    kind: '*',
    path: 'provenance.refs[].id',
    ...policy('source', 'content', 'keep', 'strip'),
    note: 'Source element the node reproduces, scoped by `ns`; stripped with its whole ref so presets never claim it. Clones keep it today (I-04 re-roles copies).',
  }),
  row({
    kind: '*',
    path: 'provenance.lineage.fromIds[]',
    ...policy('label', 'internal', 'keep', 'strip'),
    note: 'Node ids this node was split, merged or copied from. History: compared, never dereferenced, kept when those nodes are deleted.',
  }),
]

/** Candidate paths that are not references, with the reason. `kind: '*'` matches every kind. */
const baseNonReferences: readonly { kind: string; path: string; reason: string }[] = [
  { kind: 'shelf', path: 'boardIds[]', reason: 'Host-local board identities, not graph links.' },
  ...['element', 'element-type'].flatMap((kind) =>
    ['params.@key', 'params.*'].map((path) => ({
      kind,
      path,
      reason: 'Authored parameter name or scalar value, not a graph link.',
    })),
  ),
  ...[
    'paramSchema[].id',
    'parts[].partId',
    'parts[].paramBindings.@key',
    'parts[].paramBindings.*',
  ].map((path) => ({
    kind: 'element-type',
    path,
    reason: 'Type-local part or parameter identity.',
  })),
  {
    kind: 'element',
    path: 'placements.retainedOverrides.@key',
    reason: 'Generator slot key, retained without eviction.',
  },
  ...['placements.rows[]', 'placements.retainedOverrides.*'].flatMap((prefix) =>
    [
      'placementId',
      'paramOverrides.@key',
      'paramOverrides.*',
      'slotOverrides.@key',
      'partOverrides.@key',
      'partOverrides.*.paramOverrides.@key',
      'partOverrides.*.paramOverrides.*',
      'partOverrides.*.slotOverrides.@key',
    ].map((path) => ({
      kind: 'element',
      path: `${prefix}.${path}`,
      reason: 'Owner-local placement, part, parameter or material-slot key; never a scene node id.',
    })),
  ),
  ...ELEMENT_SHAPES.flatMap(({ kind, prefix }) =>
    [
      'payload',
      'plainGeometry.materialSlots[].parameters.*',
      'plainGeometry.materialSlots[].parameters.@key',
      'plainGeometry.materialSlots[].slotId',
      'plainGeometry.parts[].partId',
      'source.manifest.anchors[].id',
      'source.manifest.lights[].id',
      'source.manifest.params[].id',
      'source.manifest.parts[].id',
      'source.manifest.slots[].id',
      'source.manifest.lods.lod1.slotIds[]',
      'source.manifest.lods.lod2.slotIds[]',
      'source.params.*',
      'source.params.@key',
    ].map((path) => ({
      kind,
      path: `${prefix}.${path}`,
      reason: 'Portable shape-local identity or scalar parameter, not a scene graph link.',
    })),
  ),

  { kind: '*', path: 'id', reason: "The node's own id: a definition, not a reference." },
  {
    kind: '*',
    path: 'metadata.@key',
    reason: 'Open record: its keys are discovered from source and classified in METADATA_*.',
  },
  { kind: '*', path: 'metadata.*', reason: 'See metadata.@key.' },
  { kind: '*', path: 'slots.@key', reason: 'Slot id declared by the kind or its asset.' },
  { kind: 'block', path: 'slotNames.@key', reason: 'Slot id declared by the block.' },
  { kind: 'block', path: 'slotNames.*', reason: 'Display name.' },
  ...[
    ...MATERIAL_FIELDS,
    'legacyFaceMaterials.a.material',
    'legacyFaceMaterials.b.material',
    'foundation.material',
  ].map((field) => ({
    kind: '*',
    path: `${field}.id`,
    reason: 'Optional label of an inline material; no reader dereferences it.',
  })),
  ...(
    [
      ['zone', 'floor.finish.@key'],
      ['zone', 'floor.regions[].finish.@key'],
      ['zone', 'ceiling.regions[].finish.@key'],
      ['ceiling', 'regions[].finish.@key'],
    ] as const
  ).map(([kind, path]) => ({ kind, path, reason: 'Field name of an inline material record.' })),
  ...(
    [
      ['zone', 'floor.regions[].id'],
      ['zone', 'ceiling.regions[].id'],
      ['ceiling', 'regions[].id'],
      ['wall', 'faceRegions[].id'],
    ] as const
  ).map(([kind, path]) => ({ kind, path, reason: 'Defines a paint region key.' })),
  { kind: 'block', path: 'topology.vertices[].id', reason: 'Defines a topology key.' },
  { kind: 'block', path: 'topology.edges[].id', reason: 'Defines a topology key.' },
  { kind: 'block', path: 'topology.faces[].id', reason: 'Defines a topology key.' },
  ...(
    [
      'assembly.layers[].id',
      'assembly.backing[].id',
      'untypedBody.assembly.layers[].id',
      'untypedBody.assembly.backing[].id',
      'layerSet.layers[].id',
      'layerSet.backing[].id',
      'wallTypes[].assembly.layers[].id',
      'wallTypes[].assembly.backing[].id',
    ] as const
  ).map((path) => ({
    kind: '*',
    path,
    reason: 'Defines an assembly layer key (the `#layer:<id>` address).',
  })),
  {
    kind: 'site',
    path: 'wallTypes[].id',
    reason: "Defines a project wall type's key (what a wall's `assembly.presetId` names).",
  },
  { kind: 'site', path: 'waters[].id', reason: "Defines a water body's key on its own site." },
  ...(['terrainZones[].id', 'terrainRoads.roads[].id'] as const).map((path) => ({
    kind: 'site',
    path,
    reason: "Defines a painted ground zone's or a road's key on its own site.",
  })),
  ...(['albedoUrl', 'biomeSplatUrl', 'erosionUrl', 'fogMaskUrl'] as const).map((name) => ({
    kind: 'site',
    path: `terrainGenOverlay.${name}`,
    reason: 'A generated ground texture, not a scene node.',
  })),
  {
    kind: 'site',
    path: 'surroundingBuildings[].id',
    reason: "Defines a context building's key on its own site.",
  },
  {
    kind: 'gutter',
    path: 'outlets[].id',
    reason: 'Defines an outlet key local to the gutter port.',
  },
  { kind: '*', path: 'stack[].id', reason: 'Defines a cabinet compartment key.' },
  {
    kind: 'procedural-item',
    path: 'recipe',
    reason: 'Inline versioned recipe (R7 stores recipes above 24 KiB by hash).',
  },
  { kind: 'procedural-item', path: 'parameters.@key', reason: 'Recipe parameter name.' },
  { kind: 'robot', path: 'description.packages.@key', reason: 'ROS package name of a mesh root.' },
  { kind: 'robot', path: 'jointValues.@key', reason: "URDF joint name in the robot's rest pose." },
  // Scripted nodes (an authored item, or a window or door built from code) share one `source`;
  // a room's floor script keeps the same record on its zone, a slab's surface script on its slab,
  // a wall face's script on its wall.
  ...(
    [
      ['item', 'source'],
      ['window', 'source'],
      ['door', 'source'],
      ['column', 'source'],
      ['zone', 'floor.script'],
      ['zone', 'ceiling.script'],
      ['slab', 'surfaceScript'],
      ['ceiling', 'surfaceScript'],
      ['wall', 'finishScripts.a'],
      ['wall', 'finishScripts.b'],
    ] as const
  ).flatMap(([kind, source]) => [
    ...(['anchors', 'lights', 'params', 'parts', 'slots'] as const).map((list) => ({
      kind,
      path: `${source}.manifest.${list}[].id`,
      reason: "Defines a key in a scripted node's compiled manifest, read from its script.",
    })),
    ...(['lod1', 'lod2'] as const).map((tier) => ({
      kind,
      path: `${source}.manifest.lods.${tier}.slotIds[]`,
      reason:
        "Names material slots retained by a visual LOD tier in a scripted node's compiled manifest.",
    })),
    { kind, path: `${source}.params.@key`, reason: 'Script parameter name.' },
    { kind, path: `${source}.params.*`, reason: 'Script parameter value.' },
    {
      kind,
      path: `${source}.images.thumbnail`,
      reason: `Content hash of a project artifact, like ${source}.artifact; forks carry it.`,
    },
  ]),
  { kind: 'scan', path: 'layers.@key', reason: 'Layer visibility flag name.' },
  {
    kind: 'site',
    path: 'presentation.display.disciplines.@key',
    reason: 'Discipline display filter names.',
  },
  {
    kind: 'site',
    path: 'presentation.display.families.@key',
    reason: 'Family display filter names.',
  },
  { kind: 'site', path: 'frontEdge', reason: "Index of the lot polygon's street-facing edge." },
  ...[
    'boundaries',
    'codeBasis',
    'elevation',
    'flood',
    'parcel',
    'soils',
    'structures',
    'utilities',
    'wetlands',
    'zoning',
  ].flatMap((section) => [
    { kind: 'site', path: `dossier.${section}.@key`, reason: 'Pascal Map dossier fact name.' },
    { kind: 'site', path: `dossier.${section}.*`, reason: 'Pascal Map dossier fact value.' },
  ]),
  { kind: 'site', path: 'dossier.sections.@key', reason: 'Pascal Map dossier section name.' },
  { kind: 'roof-segment', path: 'fasciaHighEdge', reason: 'Flag for the shed high-edge board.' },
  ...(['measurement.points[]', 'measurement.base[]', 'anchors[]'] as const).flatMap((prefix) => [
    { kind: '*', path: `${prefix}.reference.parameters.@key`, reason: 'Feature parameter name.' },
    { kind: '*', path: `${prefix}.reference.parameters.*`, reason: 'Feature parameter value.' },
  ]),
]

// ─── metadata.* ───────────────────────────────────────────────────────────
//
// `metadata` is an open record in the schema, so its references are found in
// the code that reads and writes it (`discoverMetadataKeys` over every editor
// source; the private generator does the same for importers). A discovered
// key matches a row path without its `metadata.` prefix and `[]` segments,
// and a key is also covered by any row beneath it (the scanner cannot see
// record values or array elements).

const meta = (path: string, r: Omit<Row, 'kind' | 'path'>) =>
  row({ kind: '*', path: `metadata.${path}`, ...r })

export const METADATA_REFERENCES: readonly ExistingReference[] = [
  ...BIM_NODE_REFERENCES.map(([path, role]) =>
    meta(`bim.${path}`, {
      ...policy('node', role, 'drop', 'strip'),
      remaps: [...ELEMENT_CLONES, 'scene-clipboard'],
      note: 'Imported occurrence link. A deviceRef without a matching node is a source label.',
    }),
  ),
  ...['sourceNodeId', 'sourceId', 'sourceIds[]', 'guid', 'ports[].connections[].guid'].map((key) =>
    meta(`bim.${key}`, {
      ...policy('source', 'content', 'keep', 'strip'),
      note: 'Original import identity, including the predecessor of a reconstructed node.',
    }),
  ),
  meta('authorSceneState.buildingId', {
    ...policy('node', 'internal', 'drop', 'strip'),
    remaps: ['clone-scene-graph', 'clone-level-subtree'],
    dependents: ['metadata.authorSceneState'],
    note: 'The building that owns this conversion; a partial copy cannot overwrite its source building.',
  }),
  meta('authorSceneWritten.ids[]', {
    ...policy('node', 'internal', 'drop', 'strip'),
    remaps: ['clone-scene-graph', 'clone-level-subtree'],
    dependents: ['metadata.authorSceneWritten'],
    note: 'On an authored level: the nodes the last conversion wrote there, so the next revision can tell a node the person deleted from one it never made.',
  }),
  meta('authorSceneWritten.keys.*', {
    ...policy('node', 'internal', 'drop', 'strip'),
    remaps: ['clone-scene-graph', 'clone-level-subtree'],
    dependents: ['metadata.authorSceneWritten'],
    note: 'On an authored level: stable source-to-node identities, so a revision keeps the nodes the person already edited.',
  }),
  meta('authorSceneBase.id', {
    ...policy('node', 'internal', 'drop', 'strip'),
    remaps: ['clone-scene-graph', 'clone-level-subtree'],
    dependents: ['metadata.authorSceneBase'],
    note: "The node as the last conversion wrote it, the base of the next revision's three-way merge; whole graph clones remap the snapshot recursively.",
  }),
  meta('managedByLeanTo', {
    ...policy('node', 'internal', 'cascade', 'strip'),
    targetKinds: ['lean-to-extension'],
    note: 'The lean-to that generated this roof, segment, column or gutter.',
  }),
  meta('nodeSelectionProxyId', {
    ...policy('node', 'control', 'drop', 'strip'),
    note: 'Selecting this node selects the proxy instead (lean-to parts, cabinet runs).',
  }),
  ...(['leanToCornerJoints', 'leanToFreestandingCanopyJoints'] as const).map((key) =>
    meta(`${key}.*.neighborId`, {
      ...policy('node', 'connection', 'drop', 'strip'),
      targetKinds: ['lean-to-extension'],
      note: 'Joined neighbour lean-to per side.',
    }),
  ),
  meta('automaticRunEndCapOwnerId', {
    ...policy('node', 'internal', 'cascade', 'strip'),
    targetKinds: ['duct-segment', 'pipe-segment'],
    dependents: ['metadata.automaticRunEndCapEndpoint'],
    note: 'The run whose open end this automatic cap closes.',
  }),
  meta('conicalSourceWallId', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['wall'],
    note: 'The wall a conical roof was generated from.',
  }),
  meta('cabinetCornerDerivedRun.sourceRunId', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['cabinet'],
    dependents: [
      'metadata.cabinetCornerDerivedRun.side',
      'metadata.cabinetCornerDerivedRun.turnSide',
      'metadata.cabinetCornerDerivedRun.role',
    ],
  }),
  meta('cabinetCornerDerivedRun.sourceModuleId', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['cabinet-module'],
  }),
  meta('cabinetCornerSourceLink.linkedRunIds[]', {
    ...policy('node', 'connection', 'drop', 'strip'),
    targetKinds: ['cabinet'],
    dependents: ['metadata.cabinetCornerSourceLink.side'],
    note: 'Deleting the last linked run drops the link (run-ops).',
  }),
  meta('cabinetPresetWidthDebtBySource.@key', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['cabinet-module'],
    note: 'Record keyed by the source module id.',
  }),
  meta('partnerIds[]', {
    ...policy('node', 'connection', 'drop', 'strip'),
    dependents: ['metadata.altJoint'],
    note: 'Fitting partners of an alternate joint.',
  }),
  meta('autoOffset.minted[]', {
    ...policy('node', 'internal', 'drop', 'strip'),
    note: 'Elbows and risers minted by an automatic offset; deleted on rewind.',
  }),
  meta('autoOffset.base[].id', {
    ...policy('node', 'internal', 'drop', 'strip'),
    note: 'Restore patches for the run and its partners.',
  }),
  meta('autoOffset.group', {
    ...policy('label', 'internal', 'drop', 'strip'),
    note: 'Offset group label.',
  }),
  meta('floorPlanUrl', { ...policy('asset', 'content', 'keep', 'keep') }),
  ...(
    [
      'expressID',
      'globalId',
      'hostWallExpressID',
      'ifcHostExpressID',
      'ifcSimplification.mergedExpressIDs[]',
    ] as const
  ).map((key) =>
    meta(key, {
      ...policy('source', 'content', 'keep', 'keep'),
      note: 'IFC provenance written by the IFC converter.',
    }),
  ),
  meta('poolManagedOpenings[].poolId', {
    ...policy('node', 'control', 'drop', 'strip'),
    note: 'Pool plugin cuts on a slab: the pool item that owns each opening.',
  }),
  meta('poolGroundOpeningFor', {
    ...policy('node', 'control', 'drop', 'strip'),
    remaps: CLONES,
    note: 'Pool plugin ground-opening slab: the pool that owns the recessed slab.',
  }),
  meta('poolGroundOpeningFor', {
    ...policy('node', 'control', 'drop', 'strip'),
    extractor: 'prefixed',
    prefix: 'pool-connection:',
    remaps: CLONES,
    note: 'Pool plugin ground-opening slab: the `pool-connection:` joint that owns the recessed slab.',
  }),
  meta('plateHoleAuthoring', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['slab'],
    note: 'The plate whose manual hole a floor opening was converted from.',
  }),
  meta('pascalNodeId', {
    ...policy('source', 'content', 'keep', 'strip'),
    note: 'Import provenance: the Pascal node id an IFC element carried in its Pascal property set, so a re-import keeps identity.',
  }),
  meta('sourceIds[]', {
    ...policy('source', 'content', 'keep', 'strip'),
    note: 'Import provenance: the source element ids an importer recorded (the /next converter writes them); find_by_type filters on them.',
  }),
  meta('balcony.id', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['slab'],
    note: 'The deck a balcony railing or deck belongs to.',
  }),
  meta('porchOf', {
    ...policy('node', 'internal', 'drop', 'strip'),
    targetKinds: ['zone'],
    dependents: ['metadata.porchPart', 'metadata.porchSeed'],
    note: "The porch room a post or beam was made for by the structure kernel (lib/porch-framing-sync), which part of its framing and its shape as made; a porch gone takes its parts with it, one edited by hand stays the user's own.",
  }),
  meta('ifcBoundaryElementIds[]', {
    ...policy('node', 'membership', 'drop', 'strip'),
    note: 'IFC4 IfcRelSpaceBoundary links imported onto a space zone.',
  }),
]

const described = (reason: string, paths: readonly string[]) =>
  paths.map((path) => ({ path, reason }))

/** Metadata keys found in editor sources that are not references. */
export const METADATA_NON_REFERENCES: readonly { path: string; reason: string }[] = [
  {
    path: 'legacyStairTargets',
    reason: 'Unresolved historical storey and support ids kept only for recovery.',
  },
  ...described(
    'Unresolved historical drainage fields preserved for recovery. They do not drive a live attachment.',
    ['legacyDrainage', 'legacyDrainage.gutterId', 'legacyDrainage.outletId'],
  ),
  ...described('Inspection opt-in, site review flag and 3D picking policy.', [
    'inspection',
    'contextReview',
    'selection3d',
  ]),
  ...described('Imported class, display layer, room label, position and dimensions.', [
    'bim.layer',
    'bim.category',
    'bim.kind',
    'bim.room',
    'bim.box',
    'bim.location',
  ]),
  { path: 'wallMount', reason: 'Mounting method and review notes. The host is a separate link.' },
  { path: 'presetId', reason: 'Catalog entry key independent of scene node identity.' },
  { path: 'metadata.exteriorGlazing', reason: 'Boolean override for exterior glass rendering.' },
  { path: 'metadata.roomBoundary', reason: 'Boolean opt-out from room boundary detection.' },
  ...described(
    "author_scene's provenance: the payload's own ids on walls and openings, a room's seed, a level's elevation, a slab's finish, a wall's colour, and on the building the stored payload's script hash, the payload items waiting for an add_object piece (by payload id and piece id) and when it was written; none of it names a node.",
    [
      'authorScene',
      'authorScene.at',
      'authorScene.color',
      'authorScene.elevation',
      'authorScene.finish',
      'authorScene.id',
      'authorScene.payload',
      'authorScene.pending',
      'authorScene.seed',
    ],
  ),
  ...described(
    "An artifact's kind as the MCP host stores it (item, window, door, column): artifact metadata, not a node's.",
    ['kind'],
  ),
  ...described(
    "The CLI's Architect API request metadata (`pascal architect run`): the project the turn targets and its credit cap, sent to the API, never stored on a node.",
    ['pascal_max_credits', 'project_id'],
  ),
  ...described('Flag, enum, number or tag; names nothing.', [
    'annotationObstacle',
    'annotationRole',
    'attic',
    'autoGutter',
    'autoGutterSide',
    'autoName',
    'autoRidgeVent',
    'cabinetAdjacencyRevision',
    'cabinetLayoutRevision',
    'cabinetPresetNominalWidth',
    'decking',
    'deferParentRebuild',
    'drawingCoordinationLocked',
    'floor',
    'floorOwnershipMigrated',
    'floorReassignmentHeight',
    'footprintApproximated',
    'generatedBy',
    'ifcDerived',
    'ifcSplit',
    'intent',
    'isNew',
    'isTransient',
    'keepsHeight',
    'leanToDrainageSide',
    'leanToGutterArcStraightEnds',
    'leanToGutterEaveY',
    'leanToGutterMitres',
    'leanToPostIndex',
    'leanToPostSide',
    'leanToRole',
    'leanToRoofPlane',
    'legacyAutoOpeningsMigrated',
    'legacyRoomMigrationPending',
    'locked',
    'openingManaged',
    'ownerOpeningTarget',
    'plateMigration',
    'plateMigration.demoted',
    'porch',
    'renderPass',
    'role',
    'storyShell',
    'suppressedDimensionSegmentIndexes',
    'terrace',
  ]),
  ...described(
    "The site's hand-set code facts (Bones' `codeOverrides`: state, county, wind, snow…): numbers, flags and place names. Core reads only its `state`, to tell a US site from another, and names no node.",
    ['codeOverrides'],
  ),
  ...described(
    'Which building code the project follows (`irc-2021`): a profile name, never a node id. Read by the code-specific usage checks; a scene that does not name one has no jurisdiction.',
    ['codeProfile'],
  ),
  ...described('Read as a truthy flag only; no editor writer.', [
    'arrayModifier',
    'curvedWindowMaster',
    'linkedArray',
  ]),
  ...described('The owner pose an owned floor opening last followed: values, not ids.', [
    'ownerPose',
    'ownerPose.footprint',
    'ownerPose.footprint.maxX',
    'ownerPose.footprint.minX',
    'ownerPose.position',
    'ownerPose.rotation',
    'ownerPose.runLength',
    'ownerPose.width',
  ]),
  ...described('Display or authoring label written by the MCP tools.', ['name']),
  ...described('IFC attribute copy: a value or IFC label, not an id.', [
    'elevation',
    'height',
    'sillHeight',
    'sourceColor',
    'typeName',
    'polygon',
    'material',
    'materialLayers',
    'ifcName',
    'ifcOriginalOpening',
    'ifcOriginalOpening.position',
    'ifcOriginalOpening.width',
    'ifcType',
    'ifcLayerSet',
    'ifcProfileSet',
    'objectType',
    'predefinedType',
    'operationType',
    'ifcSimplification.mergedWallCount',
  ]),
  ...described(
    "The source IFC's property sets and element quantities, carried for the writer to re-emit: set and property names with scalar values, and quantities with their kind; none of it names a node.",
    ['ifcPsets', 'ifcQuantities', 'properties'],
  ),
  ...described('MCP template descriptor metadata, not scene-node metadata.', ['id', 'description']),
  ...described(
    'A `holeMetadata` entry held in a local named `metadata`; inventoried as holeMetadata[].',
    ['stairId', 'elevatorId', 'openingId', 'source', 'metadata'],
  ),
  ...described('A `holeMetadata` array held in a local named `metadata`: an array method.', [
    'flatMap',
  ]),
  ...described('Print-export artifact metadata, not scene-node metadata.', ['status']),
  ...described('Script build provenance metadata, not scene-node metadata.', ['mount']),
  ...described(
    'Transient plain-geometry descriptors, not persisted scene-node metadata. Surface ownership is regenerated from the current node ids on every build.',
    [
      '__fromGeometry',
      'batch',
      'motionGroup',
      'paintRole',
      'authoredMaterial',
      'paletteIndex',
      'proceduralMotion',
      'shadowOnly',
      'wallFinish',
      'wearsCeilingFinish',
      'ranges',
      'view',
      'slotId',
      'surfaceNodeId',
      'pascalExport',
      'pascalFenceGateLeaf',
      'pascalFenceGateLeaf.openRotationY',
    ],
  ),
  ...described(
    'Architect run request metadata the CLI sends to and reads back from the Responses API (hosted project id, credit cap), not scene-node metadata.',
    ['pascal_max_credits', 'project_id'],
  ),
  ...described('Derived floorplan drawing metadata, not scene-node metadata.', [
    'at',
    'buildingId',
    'levelM',
    'side',
    'sitePlan',
    'textSizePt',
  ]),
  ...described(
    "A room's declaration of artificial light and mechanical ventilation (set_zone_intent): booleans, not ids.",
    ['daylight'],
  ),
  ...described('Site-plan facts kept on the node: values, not ids.', [
    'flatwork',
    'flatworkDims',
    'services',
    'streetNames',
    'terrainSample',
  ]),
  ...described(
    "A probe table's texture held in a field named `metadata`, not scene-node metadata.",
    ['value', 'value.image', 'value.image.data', 'value.version'],
  ),
  ...described('Registry extension key, not scene-node metadata.', ['pascal:editor/floorplan']),
  ...described('Next.js page metadata export, not scene-node metadata.', [
    'robots',
    'robots.index',
    'title',
  ]),
  ...described('An authored object: what it stands in for, as add_object was told.', ['reason']),
  ...described('Balcony state: a snapshot, flag or label; names nothing.', [
    'balcony.options',
    'balcony.role',
    'balcony.source',
    'balcony.guardBoundaryIndices',
    'balcony.hiddenByStyle',
    'balcony.options.depth',
    'balcony.options.railing',
  ]),
]

const bare = (path: string) => path.replace(/^metadata\./, '').replace(/\[\]/g, '')

/**
 * Whether a discovered metadata key is classified: a row at that path, a
 * dependent of a row, or a row beneath it.
 */
export function metadataKeyClassified(
  key: string,
  references: readonly ReferenceDeclaration[],
  nonReferences: readonly { path: string }[],
): boolean {
  const paths = references.flatMap((r) => [r.path, ...(r.dependents ?? [])]).map(bare)
  return (
    paths.some((p) => p === key || p.startsWith(`${key}.`)) ||
    nonReferences.some((r) => bare(r.path) === key)
  )
}

// Only the generic envelope contributes shared fields. In particular, a
// distribution node's links must never spread to unrelated class views.
function withClassViews<T extends { kind: string; path: string }>(entries: readonly T[]): T[] {
  const seen = new Set(entries.map(({ kind, path }) => `${kind}:${path}`))
  const views = [...entries]
  const byKind = new Map<string, T[]>()
  for (const row of entries) {
    const group = byKind.get(row.kind) ?? []
    group.push(row)
    byKind.set(row.kind, group)
  }
  for (const row of byKind.get('element') ?? []) {
    for (const kind of [...FREE_ELEMENT_CLASSES, ...Object.keys(ELEMENT_BASE_KINDS)]) {
      if (
        row.path.startsWith('shapeSource.') &&
        Object.hasOwn(ELEMENT_BASE_KINDS, kind) &&
        !HELD_ELEMENT_CLASSES.some((held) => held === kind)
      )
        continue
      if (!seen.has(`${kind}:${row.path}`)) views.push({ ...row, kind })
    }
  }
  return views
}
export const EXISTING_REFERENCES = withClassViews(baseReferences)
export const NON_REFERENCES = withClassViews(baseNonReferences)

// Index the declarations once. Keep wildcard rows shared across every schema.
const byKind = new Map<string, ExistingReference[]>()
for (const ref of [...EXISTING_REFERENCES, ...METADATA_REFERENCES]) {
  if (ref.kind === '#scene' || ref.extractor === 'linked-by') continue
  const entries = byKind.get(ref.kind) ?? []
  entries.push(ref)
  byKind.set(ref.kind, entries)
}
export function referencesForKind(kind: string) {
  // Once each: a link rewritten twice is not found the second time, and dropped.
  return [...new Set([...(byKind.get('*') ?? []), ...(byKind.get(kind) ?? [])])]
}
