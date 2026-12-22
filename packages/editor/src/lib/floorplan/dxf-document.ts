/**
 * Minimal ASCII DXF writer (AutoCAD 2000, the oldest version that carries
 * drawing units). Coordinates are metres, Y up.
 */
export type DxfVertex = {
  x: number
  y: number /** tan(sweep / 4); positive = counter-clockwise */
  bulge?: number
}

export type DxfEntity = { layer: string; dashed: boolean } & (
  | { kind: 'polyline'; vertices: readonly DxfVertex[]; closed: boolean }
  | { kind: 'line'; start: DxfVertex; end: DxfVertex }
  | { kind: 'circle'; center: DxfVertex; radius: number }
)

type Group = readonly [code: number, value: string | number]

const DASHED = 'DASHED'
const DASH_M = 0.15
const GAP_M = 0.1
const UNITS_METRES = 6
const ACI_FOREGROUND = 7

export function writeDxf(entities: readonly DxfEntity[]): string {
  let lastHandle = 0
  const handle = () => (++lastHandle).toString(16).toUpperCase()

  const { min, max } = extents(entities)
  const modelSpace = handle()
  const paperSpace = handle()
  const layers = [...new Set(entities.map((entity) => entity.layer))].filter((name) => name !== '0')

  const table = (name: string, records: (owner: string) => Group[][]): Group[] => {
    const owner = handle()
    const body = records(owner)
    return [
      [0, 'TABLE'],
      [2, name],
      [5, owner],
      [330, 0],
      [100, 'AcDbSymbolTable'],
      [70, body.length],
      ...(name === 'DIMSTYLE' ? ([[100, 'AcDbDimStyleTable']] as Group[]) : []),
      ...body.flat(),
      [0, 'ENDTAB'],
    ]
  }
  const record = (
    type: string,
    owner: string,
    subclass: string,
    name: string,
    groups: Group[],
    id = handle(),
  ): Group[] => [
    [0, type],
    [5, id],
    [330, owner],
    [100, 'AcDbSymbolTableRecord'],
    [100, subclass],
    [2, name],
    ...groups,
  ]
  const lineType = (owner: string, name: string, description: string, pattern: number[]) =>
    record('LTYPE', owner, 'AcDbLinetypeTableRecord', name, [
      [70, 0],
      [3, description],
      [72, 65],
      [73, pattern.length],
      [40, real(pattern.reduce((sum, length) => sum + Math.abs(length), 0))],
      ...pattern.flatMap((length): Group[] => [
        [49, real(length)],
        [74, 0],
      ]),
    ])
  const layer = (owner: string, name: string) =>
    record('LAYER', owner, 'AcDbLayerTableRecord', name, [
      [70, 0],
      [62, ACI_FOREGROUND],
      [6, 'Continuous'],
    ])
  const block = (owner: string, name: string): Group[] => [
    [0, 'BLOCK'],
    [5, handle()],
    [330, owner],
    [100, 'AcDbEntity'],
    [8, '0'],
    [100, 'AcDbBlockBegin'],
    [2, name],
    [70, 0],
    ...point(10, { x: 0, y: 0 }),
    [30, real(0)],
    [3, name],
    [1, ''],
    [0, 'ENDBLK'],
    [5, handle()],
    [330, owner],
    [100, 'AcDbEntity'],
    [8, '0'],
    [100, 'AcDbBlockEnd'],
  ]

  const tables = [
    ...table('VPORT', (owner) => [
      record('VPORT', owner, 'AcDbViewportTableRecord', '*Active', viewport(min, max)),
    ]),
    ...table('LTYPE', (owner) => [
      lineType(owner, 'ByBlock', '', []),
      lineType(owner, 'ByLayer', '', []),
      lineType(owner, 'Continuous', 'Solid line', []),
      lineType(owner, DASHED, 'Dashed __ __ __', [DASH_M, -GAP_M]),
    ]),
    ...table('LAYER', (owner) => ['0', ...layers].map((name) => layer(owner, name))),
    ...table('STYLE', (owner) => [
      record('STYLE', owner, 'AcDbTextStyleTableRecord', 'Standard', [
        [70, 0],
        [40, real(0)],
        [41, real(1)],
        [50, real(0)],
        [71, 0],
        [42, real(0.2)],
        [3, 'txt'],
        [4, ''],
      ]),
    ]),
    ...table('VIEW', () => []),
    ...table('UCS', () => []),
    ...table('APPID', (owner) => [
      record('APPID', owner, 'AcDbRegAppTableRecord', 'ACAD', [[70, 0]]),
    ]),
    ...table('DIMSTYLE', (owner) => [
      [
        [0, 'DIMSTYLE'],
        [105, handle()],
        [330, owner],
        [100, 'AcDbSymbolTableRecord'],
        [100, 'AcDbDimStyleTableRecord'],
        [2, 'Standard'],
        [70, 0],
      ],
    ]),
    ...table('BLOCK_RECORD', (owner) => [
      record('BLOCK_RECORD', owner, 'AcDbBlockTableRecord', '*Model_Space', [], modelSpace),
      record('BLOCK_RECORD', owner, 'AcDbBlockTableRecord', '*Paper_Space', [], paperSpace),
    ]),
  ]
  const blocks = [...block(modelSpace, '*Model_Space'), ...block(paperSpace, '*Paper_Space')]
  const drawing = entities.flatMap((entity) => entityGroups(entity, handle(), modelSpace))
  const rootDictionary = handle()
  const groupDictionary = handle()
  const objects: Group[] = [
    [0, 'DICTIONARY'],
    [5, rootDictionary],
    [330, 0],
    [100, 'AcDbDictionary'],
    [281, 1],
    [3, 'ACAD_GROUP'],
    [350, groupDictionary],
    [0, 'DICTIONARY'],
    [5, groupDictionary],
    [330, rootDictionary],
    [100, 'AcDbDictionary'],
    [281, 1],
  ]
  const header: Group[] = [
    [9, '$ACADVER'],
    [1, 'AC1015'],
    [9, '$DWGCODEPAGE'],
    [3, 'ANSI_1252'],
    [9, '$INSUNITS'],
    [70, UNITS_METRES],
    [9, '$MEASUREMENT'],
    [70, 1],
    [9, '$EXTMIN'],
    ...point(10, min),
    [30, real(0)],
    [9, '$EXTMAX'],
    ...point(10, max),
    [30, real(0)],
    [9, '$HANDSEED'],
    [5, handle()],
  ]

  return [
    ...section('HEADER', header),
    ...section('CLASSES', []),
    ...section('TABLES', tables),
    ...section('BLOCKS', blocks),
    ...section('ENTITIES', drawing),
    ...section('OBJECTS', objects),
    [0, 'EOF'] as const,
  ]
    .map(
      ([code, value]) => `${code}\r\n${typeof value === 'string' ? escapeText(value) : value}\r\n`,
    )
    .join('')
}

/** Opens the drawing zoomed to its extents. */
function viewport(min: DxfVertex, max: DxfVertex): Group[] {
  const aspect = 1.6
  const height = Math.max(max.y - min.y, (max.x - min.x) / aspect, 1) * 1.1
  return [
    [70, 0],
    ...point(10, { x: 0, y: 0 }),
    ...point(11, { x: 1, y: 1 }),
    ...point(12, { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2 }),
    ...point(16, { x: 0, y: 0 }),
    [36, real(1)],
    ...point(17, { x: 0, y: 0 }),
    [37, real(0)],
    [40, real(height)],
    [41, real(aspect)],
    [42, real(50)],
  ]
}

function section(name: string, groups: readonly Group[]): Group[] {
  return [[0, 'SECTION'], [2, name], ...groups, [0, 'ENDSEC']]
}

function entityGroups(entity: DxfEntity, handle: string, owner: string): Group[] {
  const common = (type: string, subclass: string): Group[] => [
    [0, type],
    [5, handle],
    [330, owner],
    [100, 'AcDbEntity'],
    [8, entity.layer],
    ...(entity.dashed ? ([[6, DASHED]] as Group[]) : []),
    [100, subclass],
  ]
  switch (entity.kind) {
    case 'line':
      return [
        ...common('LINE', 'AcDbLine'),
        ...point(10, entity.start),
        [30, real(0)],
        ...point(11, entity.end),
        [31, real(0)],
      ]
    case 'circle':
      return [
        ...common('CIRCLE', 'AcDbCircle'),
        ...point(10, entity.center),
        [30, real(0)],
        [40, real(entity.radius)],
      ]
    case 'polyline':
      return [
        ...common('LWPOLYLINE', 'AcDbPolyline'),
        [90, entity.vertices.length],
        [70, entity.closed ? 1 : 0],
        ...entity.vertices.flatMap((vertex): Group[] => [
          ...point(10, vertex),
          ...(vertex.bulge ? ([[42, real(vertex.bulge)]] as Group[]) : []),
        ]),
      ]
  }
}

/** Where the arc between two vertices reaches furthest left, right, up and down. */
function arcExtremes(from: DxfVertex, to: DxfVertex): DxfVertex[] {
  const bulge = from.bulge ?? 0
  if (bulge === 0) return []
  const [dx, dy] = [to.x - from.x, to.y - from.y]
  const offset = (1 - bulge * bulge) / (4 * bulge)
  const center = { x: (from.x + to.x) / 2 - dy * offset, y: (from.y + to.y) / 2 + dx * offset }
  const radius = Math.hypot(from.x - center.x, from.y - center.y)
  return [
    { x: center.x + radius, y: center.y },
    { x: center.x - radius, y: center.y },
    { x: center.x, y: center.y + radius },
    { x: center.x, y: center.y - radius },
    // A counter-clockwise arc lies to the right of its chord.
  ].filter(({ x, y }) => (dx * (y - from.y) - dy * (x - from.x)) * bulge < 0)
}

function extents(entities: readonly DxfEntity[]): { min: DxfVertex; max: DxfVertex } {
  const min = { x: Infinity, y: Infinity }
  const max = { x: -Infinity, y: -Infinity }
  const add = ({ x, y }: DxfVertex, margin = 0) => {
    min.x = Math.min(min.x, x - margin)
    min.y = Math.min(min.y, y - margin)
    max.x = Math.max(max.x, x + margin)
    max.y = Math.max(max.y, y + margin)
  }
  for (const entity of entities) {
    if (entity.kind === 'circle') {
      add(entity.center, entity.radius)
      continue
    }
    const vertices = entity.kind === 'line' ? [entity.start, entity.end] : entity.vertices
    for (const [index, vertex] of vertices.entries()) {
      add(vertex)
      const next = vertices[index + 1] ?? vertices[0]!
      for (const extreme of arcExtremes(vertex, next)) add(extreme)
    }
  }
  return Number.isFinite(min.x) ? { min, max } : { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } }
}

function point(code: number, { x, y }: DxfVertex): Group[] {
  return [
    [code, real(x)],
    [code + 10, real(y)],
  ]
}

/** Fixed notation, a tenth of a micron: DXF readers differ on exponents and `-0`. */
function real(value: number): string {
  if (!Number.isFinite(value))
    throw new Error('The floor plan has a coordinate that is not a number.')
  const text = value.toFixed(7).replace(/0+$/, '').replace(/\.$/, '.0')
  return text === '-0.0' ? '0.0' : text
}

/** AutoCAD 2000 files are code-page text; anything beyond ASCII is written as \\U+XXXX. */
function escapeText(value: string): string {
  return value.replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\U+${unit.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  )
}
