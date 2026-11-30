import { describe, expect, test } from 'bun:test'
import { parseUrdf, robotExtent, robotLinkFrames } from '@pascal-app/nodes'
import {
  ROBOT_DESCRIPTION_MAX_BYTES,
  ROBOT_MAX_JOINTS,
  ROBOT_MAX_LINKS,
  ROBOT_MAX_MESH_FILES,
  ROBOT_MAX_VISUALS,
} from './limits'

/**
 * The URDF reader refuses what it cannot read faithfully instead of drawing part of it: malformed
 * XML (a truncated download, a mismatched tag, a declaration it does not read) and joint graphs
 * that are not one tree of declared links. Errors say what is wrong and where.
 */

const link = (name: string, visual = '') =>
  `<link name="${name}">${visual ? `<visual><geometry>${visual}</geometry></visual>` : ''}</link>`
const joint = (name: string, parent: string, child: string, extra = '', type = 'continuous') =>
  `<joint name="${name}" type="${type}"><parent link="${parent}"/><child link="${child}"/>${extra}</joint>`
const robot = (body: string) => `<?xml version="1.0"?>\n<robot name="probe">\n${body}\n</robot>\n`

const ARM = robot(
  [
    link('base', '<box size="0.2 0.2 0.2"/>'),
    joint('turn', 'base', 'arm', '<axis xyz="0 0 1"/>'),
    link('arm', '<box size="0.1 0.1 0.4"/>'),
  ].join('\n'),
)

describe('malformed XML is refused, with its position', () => {
  test('a truncated download', () => {
    const cut = ARM.slice(0, ARM.indexOf('<joint') + 40)
    expect(() => parseUrdf(cut)).toThrow(/not well-formed XML at line \d+, column \d+/)
  })

  test('a document missing its closing tags', () => {
    expect(() => parseUrdf(ARM.slice(0, ARM.lastIndexOf('</robot>')))).toThrow(
      /<robot> is not closed/,
    )
  })

  test('a mismatched close', () => {
    expect(() => parseUrdf(robot('<link name="base"><visual></link></visual>'))).toThrow(
      /<\/link> closes <visual>/,
    )
  })

  test('a DOCTYPE or an entity declaration', () => {
    expect(() => parseUrdf(`<!DOCTYPE robot [<!ENTITY a "b">]>${robot(link('base'))}`)).toThrow(
      /declaration/,
    )
  })

  test('markup it cannot account for', () => {
    for (const broken of [
      robot('<link name="base" <visual/></link>'),
      `${robot(link('base'))}<robot name="second"/>`,
      `stray ${robot(link('base'))}`,
      robot('<link name="a&b"/>'),
      robot('<link name="base" name="again"/>'),
    ])
      expect(() => parseUrdf(broken)).toThrow(/not well-formed XML/)
  })

  test("XML's lexical rules: comments, the declaration, text and references", () => {
    for (const [broken, message] of [
      [robot(`<!-- a -- b -->${link('base')}`), /-- inside a comment/],
      [robot(`<!-- ends with a dash --->${link('base')}`), /-- inside a comment/],
      [`<robot name="probe"><?xml version="1.0"?>${link('base')}</robot>`, /XML declaration/],
      [`\n<?xml version="1.0"?>${robot(link('base'))}`, /XML declaration/],
      [robot(`<link name="base">a ]]> b</link>`), /\]\]> in text/],
      [robot('<link name="&#xD800;"/>'), /&#xD800; names no character/],
      [robot('<link name="&#xFFFE;"/>'), /&#xFFFE; names no character/],
      [robot('<link name="&#0;"/>'), /&#0; names no character/],
      [robot(`<link name="base">\u0001</link>`), /U\+0001 is not an XML character/],
    ] as const)
      expect(() => parseUrdf(broken), String(broken)).toThrow(message)
  })

  test("names take all of XML's name characters, combining marks included", () => {
    const description = parseUrdf(
      robot(
        `<link name="base"><capte\u0301ur_\u00B7x:t\u0308ete r\u0308\u203F="1"/><visual><geometry><box size="1 1 1"/></geometry></visual></link>`,
      ),
    )
    expect(description.links).toEqual(['base'])
  })

  test('a well-formed URDF still reads, comments, CDATA and references included', () => {
    const description = parseUrdf(
      robot(
        `<!-- a comment --><link name="base"><visual><geometry><mesh filename="a&amp;b.stl"/></geometry></visual><![CDATA[ ignored ]]></link>`,
      ),
    )
    expect(description.links).toEqual(['base'])
    expect(description.meshes).toEqual(['a&b.stl'])
  })
})

describe('a joint graph that is not one tree is refused', () => {
  const refused: Array<[string, string, RegExp]> = [
    ['two links of one name', [link('base'), link('base')].join(''), /Two links are named base/],
    [
      'two joints of one name',
      [link('a'), link('b'), link('c'), joint('j', 'a', 'b'), joint('j', 'a', 'c')].join(''),
      /Two joints are named j/,
    ],
    [
      'an unknown joint type',
      [link('a'), link('b'), joint('j', 'a', 'b', '', 'spherical')].join(''),
      /unknown type "spherical"/,
    ],
    [
      'a joint to an undeclared link',
      [link('a'), joint('j', 'a', 'ghost')].join(''),
      /undeclared link ghost/,
    ],
    ['two roots', [link('a'), link('b')].join(''), /2 trees/],
    [
      'a link with two parents',
      [link('a'), link('b'), link('c'), joint('j1', 'a', 'c'), joint('j2', 'b', 'c')].join(''),
      /child of both j1 and j2/,
    ],
    [
      'a cycle',
      [link('r'), link('a'), link('b'), joint('j1', 'a', 'b'), joint('j2', 'b', 'a')].join(''),
      /not reached from r/,
    ],
    [
      'a mimic of no joint',
      [link('a'), link('b'), joint('j', 'a', 'b', '<mimic joint="nobody"/>')].join(''),
      /mimics the undeclared joint nobody/,
    ],
    [
      'mimic joints that follow each other',
      [
        link('a'),
        link('b'),
        link('c'),
        joint('j1', 'a', 'b', '<mimic joint="j2"/>'),
        joint('j2', 'a', 'c', '<mimic joint="j1"/>'),
      ].join(''),
      /mimic each other in a cycle/,
    ],
    [
      'a revolute joint without its required limit',
      [link('a'), link('b'), joint('elbow', 'a', 'b', '', 'revolute')].join(''),
      /Joint elbow is revolute but has no <limit>/,
    ],
  ]
  for (const [what, body, message] of refused)
    test(what, () => expect(() => parseUrdf(robot(body))).toThrow(message))

  test('a limit that leaves out lower and upper keeps the URDF defaults of 0', () => {
    const description = parseUrdf(
      robot(
        [
          link('a'),
          link('b'),
          joint('slide', 'a', 'b', '<limit effort="1" velocity="1"/>', 'prismatic'),
        ].join(''),
      ),
    )
    expect(description.joints[0]?.limits).toEqual({ lower: 0, upper: 0 })
  })
})

describe('numbers, as urdfdom reads them', () => {
  const wheel = (limit: string) =>
    robot(
      [
        link('body'),
        joint(
          'spin',
          'body',
          'wheel',
          `<axis xyz="0 0 1"/><limit ${limit} effort="24.5" velocity="114.4"/>`,
          'revolute',
        ),
        link('wheel', '<box size="0.1 0.2 0.3"/>'),
      ].join(''),
    )
  const turn = (description: ReturnType<typeof parseUrdf>, value: number) => {
    // The wheel's +X axis in the node frame (URDF z up is node y), after turning about URDF z.
    const [x, , z] = robotLinkFrames(description, { spin: value }).wheel!.axes[0]
    return Math.atan2(-z, x)
  }
  const sameTurn = (a: number, b: number) =>
    expect(Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))).toBeLessThan(1e-9)

  test('a revolute joint limited by -inf and inf is unbounded: it poses to 6 rad', () => {
    const description = parseUrdf(wheel('lower="-inf" upper="inf"'))
    expect(description.joints[0]?.limits).toEqual({ lower: -Infinity, upper: Infinity })
    sameTurn(turn(description, 6), 6)
    for (const frame of Object.values(robotLinkFrames(description, { spin: 6 })))
      for (const value of [...frame.position, ...frame.axes.flat()])
        expect(Number.isFinite(value)).toBe(true)
  })

  test('one infinite bound clamps on the finite side only', () => {
    const description = parseUrdf(wheel('lower="-1.5" upper="+Infinity"'))
    sameTurn(turn(description, -3), -1.5)
    sameTurn(turn(description, 6), 6)
  })

  test('exponents and any-case infinities read; a number that is not one is refused where it is', () => {
    const description = parseUrdf(
      robot(
        [
          link('body'),
          joint(
            'lift',
            'body',
            'top',
            '<origin xyz="3.270E-03 0 1e0"/><limit lower="-INF" upper="2.5e-1" effort="1" velocity="1"/>',
            'prismatic',
          ),
          link('top'),
        ].join(''),
      ),
    )
    expect(description.joints[0]?.origin.xyz).toEqual([0.00327, 0, 1])
    expect(description.joints[0]?.limits).toEqual({ lower: -Infinity, upper: 0.25 })
    for (const [body, message] of [
      [
        joint('j', 'a', 'b', '<origin xyz="0 abc 0"/>'),
        /Joint j: <origin> xyz is not a number: "abc"/,
      ],
      [
        joint('j', 'a', 'b', '<limit lower="nan" upper="1" effort="1" velocity="1"/>', 'revolute'),
        /Joint j: <limit> lower is not a number: "nan"/,
      ],
      [
        joint('j', 'a', 'b', '<limit lower="-1" upper="" effort="1" velocity="1"/>', 'revolute'),
        /Joint j: <limit> upper is not a number/,
      ],
      [joint('j', 'a', 'b', '<origin rpy="0 0 inf"/>'), /Joint j: <origin> rpy is not finite/],
      [joint('j', 'a', 'b', '<axis xyz="0 1"/>'), /Joint j: <axis> xyz has 2 numbers, not 3/],
      [joint('j', 'a', 'b', '<axis/>'), /Joint j: <axis> xyz is missing/],
      [
        joint('j', 'a', 'b', '<mimic joint="k" multiplier="two"/>'),
        /Joint j: <mimic> multiplier is not a number/,
      ],
    ] as const)
      expect(
        () => parseUrdf(robot([link('a'), link('b'), body].join(''))),
        String(message),
      ).toThrow(message)
    for (const [visual, message] of [
      ['<box/>', /Link a: <box> size is missing/],
      ['<box size="1 1 x"/>', /Link a: <box> size is not a number: "x"/],
      ['<cylinder radius="0.1"/>', /Link a: <cylinder> length is missing/],
      ['<sphere radius="-inf"/>', /Link a: <sphere> radius is not finite/],
      ['<mesh filename="m.stl" scale="1 2"/>', /Link a: <mesh> scale has 2 numbers, not 1 or 3/],
    ] as const)
      expect(() => parseUrdf(robot(link('a', visual))), String(message)).toThrow(message)
    expect(() =>
      parseUrdf(
        robot(
          '<link name="a"><visual><geometry><box size="1 1 1"/></geometry><material name="m"><color rgba="1 0 0"/></material></visual></link>',
        ),
      ),
    ).toThrow(/Link a: <color> rgba has 3 numbers, not 4/)
  })

  test('what URDF leaves out keeps its default: origin, axis, mimic and mesh scale', () => {
    const description = parseUrdf(
      robot(
        [
          link('a', '<mesh filename="m.stl"/>'),
          link('b'),
          link('c'),
          joint('j', 'a', 'b'),
          joint('k', 'a', 'c', '<origin xyz="1 0 0"/><mimic joint="j"/>'),
        ].join(''),
      ),
    )
    const [j, k] = description.joints
    expect(j).toMatchObject({ axis: [1, 0, 0], origin: { xyz: [0, 0, 0], rpy: [0, 0, 0] } })
    expect(k).toMatchObject({
      origin: { xyz: [1, 0, 0], rpy: [0, 0, 0] },
      mimic: { multiplier: 1, offset: 0 },
    })
    expect(description.visuals.a?.[0]?.geometry).toEqual({
      kind: 'mesh',
      path: 'm.stl',
      scale: [1, 1, 1],
    })
  })
})

describe("a robot's limits", () => {
  const many = (count: number, make: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => make(index)).join('')

  test('a description past one is refused, naming it', () => {
    expect(() => parseUrdf(robot(many(ROBOT_MAX_LINKS + 1, (i) => link(`l${i}`))))).toThrow(
      `more than ${ROBOT_MAX_LINKS} links`,
    )
    expect(() =>
      parseUrdf(
        robot(link('a') + link('b') + many(ROBOT_MAX_JOINTS + 1, (i) => joint(`j${i}`, 'a', 'b'))),
      ),
    ).toThrow(`more than ${ROBOT_MAX_JOINTS} joints`)
    const box = '<visual><geometry><box size="1 1 1"/></geometry></visual>'
    expect(() =>
      parseUrdf(robot(`<link name="a">${many(ROBOT_MAX_VISUALS + 1, () => box)}</link>`)),
    ).toThrow(`more than ${ROBOT_MAX_VISUALS} visual and collision elements`)
    const mesh = (i: number) => `<visual><geometry><mesh filename="m${i}.stl"/></geometry></visual>`
    expect(() =>
      parseUrdf(robot(`<link name="a">${many(ROBOT_MAX_MESH_FILES + 1, mesh)}</link>`)),
    ).toThrow(`more than ${ROBOT_MAX_MESH_FILES} mesh files`)
    expect(() => parseUrdf(robot(' '.repeat(ROBOT_DESCRIPTION_MAX_BYTES)))).toThrow(
      'larger than 4 MB',
    )
  })

  test('a long run of digits that is not a number is refused at once', () => {
    expect(() => parseUrdf(robot(link('a', `<sphere radius="${'1'.repeat(200_000)}x"/>`)))).toThrow(
      /is not a number/,
    )
  })
})

describe('large and unusual descriptions', () => {
  test('a long chain listed leaf first poses without a recursion limit', () => {
    const count = ROBOT_MAX_LINKS - 1
    const parts: string[] = []
    for (let i = count; i > 0; i--)
      parts.push(
        link(`l${i}`),
        joint(`j${i}`, `l${i - 1}`, `l${i}`, '<origin xyz="0 0 0.001"/>', 'fixed'),
      )
    parts.push(link('l0', '<box size="0.1 0.1 0.1"/>'))
    const description = parseUrdf(robot(parts.join('')))
    expect(description.root).toBe('l0')
    const frames = robotLinkFrames(description, {})
    expect(frames[`l${count}`]?.position[1]).toBeCloseTo(count * 0.001, 6)
    expect(robotExtent(description, {})).not.toBeNull()
  })

  test("names that are an object's own keys pose like any other", () => {
    const description = parseUrdf(
      robot(
        [
          link('hasOwnProperty', '<box size="0.1 0.1 0.1"/>'),
          joint('toString', 'hasOwnProperty', 'constructor', '<axis xyz="0 0 1"/>'),
          link('constructor', '<box size="0.1 0.1 0.1"/>'),
        ].join(''),
      ),
    )
    const frames = robotLinkFrames(description, {})
    expect(Object.keys(frames).sort()).toEqual(['constructor', 'hasOwnProperty'])
    for (const frame of Object.values(frames))
      for (const value of [...frame.position, ...frame.axes.flat()])
        expect(Number.isFinite(value)).toBe(true)
    const rest = robotLinkFrames(description, { toString: 0 })
    expect(robotLinkFrames(description, Object.create({ toString: 1 }))).toEqual(rest)
  })

  test('a link or joint named __proto__ is refused: a scene could not store its value', () => {
    expect(() => parseUrdf(robot(link('__proto__')))).toThrow(/link is named __proto__/)
    expect(() =>
      parseUrdf(robot([link('a'), link('b'), joint('__proto__', 'a', 'b')].join(''))),
    ).toThrow(/joint is named __proto__/)
  })
})
