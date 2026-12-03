/**
 * The one URDF reader: the drawn robot, its plan symbol, its footprint and the headless paths all
 * read the description it returns. Pure (no DOM, three.js or React), so it runs in the MCP, the
 * CLI and tests. Xacro is not expanded: catalogs hand expanded URDF.
 */

import {
  megabytes,
  ROBOT_DESCRIPTION_MAX_BYTES,
  ROBOT_MAX_JOINTS,
  ROBOT_MAX_LINKS,
  ROBOT_MAX_MESH_FILES,
  ROBOT_MAX_VISUALS,
} from './limits'

export type Vec3 = [number, number, number]
export type Rgba = [number, number, number, number]

export type RobotOrigin = { xyz: Vec3; rpy: Vec3 }

export type RobotJointType =
  | 'fixed'
  | 'revolute'
  | 'continuous'
  | 'prismatic'
  | 'floating'
  | 'planar'

export type RobotJoint = {
  name: string
  type: RobotJointType
  parent: string
  child: string
  /** As written; the URDF default [1, 0, 0] when absent. */
  axis: Vec3
  origin: RobotOrigin
  /**
   * Revolute and prismatic joints' `<limit>` (absent bounds are 0, as URDF has it); null otherwise.
   * A bound may be −∞ or +∞ (`-inf`, `inf`): unbounded on that side.
   */
  limits: { lower: number; upper: number } | null
  mimic?: { joint: string; multiplier: number; offset: number }
}

export type RobotGeometry =
  | { kind: 'box'; size: Vec3 }
  | { kind: 'cylinder'; radius: number; length: number }
  | { kind: 'sphere'; radius: number }
  | { kind: 'mesh'; path: string; scale: Vec3 }

export type RobotShape = { origin: RobotOrigin; geometry: RobotGeometry }

/** A visual and the colour its URDF material gives it, when it names or carries one. */
export type RobotVisual = RobotShape & { color?: Rgba }

export type RobotDescription = {
  name: string
  root: string
  links: string[]
  /** Document order. */
  joints: RobotJoint[]
  /** Every `<mesh filename>` (visual and collision), as written, unique, in document order. */
  meshes: string[]
  /** Each link's visuals, by link name. */
  visuals: Record<string, RobotVisual[]>
  /** Each link's collision shapes, by link name (read, not drawn). */
  collisions: Record<string, RobotShape[]>
}

type XmlElement = { name: string; attributes: Record<string, string>; children: XmlElement[] }

const JOINT_TYPES = new Set<string>([
  'fixed',
  'revolute',
  'continuous',
  'prismatic',
  'floating',
  'planar',
])

/** A description this reader refuses, with what is wrong and where. */
export class UrdfError extends Error {
  override name = 'UrdfError'
}

/** A record keyed by names a document supplies: no inherited keys to collide with. */
const byName = <T>(): Record<string, T> => Object.create(null) as Record<string, T>

/** A description past one of a robot's limits (`limits.ts`). */
function refuseOver(count: number, limit: number, what: string) {
  if (count > limit)
    throw new UrdfError(`The description has more than ${limit} ${what}, a robot's limit.`)
}

/**
 * Reads a URDF. Strict: the XML must be well formed (one `<robot>` document element, every tag
 * closed by its own name, no DOCTYPE or entity declaration), and the joints must hold the links in
 * one tree, which `robotTopology` checks; anything else is a `UrdfError`, as is a description
 * past a robot's limits (its size, links, joints, visuals or mesh files).
 */
export function parseUrdf(text: string): RobotDescription {
  if (text.length > ROBOT_DESCRIPTION_MAX_BYTES)
    throw new UrdfError(
      `The description is larger than ${megabytes(ROBOT_DESCRIPTION_MAX_BYTES)}, a robot's limit.`,
    )
  const robot = parseXml(text)
  if (robot.name !== 'robot')
    throw new UrdfError(`The document element is <${robot.name}>, not <robot>.`)
  const name = robot.attributes.name
  if (!name) throw new UrdfError('The <robot> element has no name.')

  const materials = new Map<string, Rgba>()
  for (const element of childrenNamed(robot, 'material'))
    readMaterial(element, materials, 'The robot')

  const links: string[] = []
  const visuals = byName<RobotVisual[]>()
  const collisions = byName<RobotShape[]>()
  const meshes = new Set<string>()
  const linkElements = childrenNamed(robot, 'link')
  refuseOver(linkElements.length, ROBOT_MAX_LINKS, 'links')
  let shapes = 0
  for (const link of linkElements) {
    const linkName = link.attributes.name
    if (!linkName) throw new UrdfError('A <link> has no name.')
    refuseReservedName('link', linkName)
    const where = `Link ${linkName}`
    const shown: RobotVisual[] = []
    const colliding: RobotShape[] = []
    for (const element of link.children) {
      if (element.name !== 'visual' && element.name !== 'collision') continue
      refuseOver(++shapes, ROBOT_MAX_VISUALS, 'visual and collision elements')
      const geometry = readGeometry(childNamed(element, 'geometry'), where)
      if (geometry?.kind === 'mesh') meshes.add(geometry.path)
      if (!geometry) continue
      const shape = { origin: readOrigin(childNamed(element, 'origin'), where), geometry }
      if (element.name === 'collision') {
        colliding.push(shape)
        continue
      }
      const material = childNamed(element, 'material')
      const color = material ? readMaterial(material, materials, where) : undefined
      shown.push(color ? { ...shape, color } : shape)
    }
    links.push(linkName)
    visuals[linkName] = shown
    collisions[linkName] = colliding
  }

  refuseOver(meshes.size, ROBOT_MAX_MESH_FILES, 'mesh files')
  const jointElements = childrenNamed(robot, 'joint')
  refuseOver(jointElements.length, ROBOT_MAX_JOINTS, 'joints')
  const joints = jointElements.map(readJoint)
  const children = new Set(joints.map((joint) => joint.child))
  const description: RobotDescription = {
    name,
    root: links.find((link) => !children.has(link)) ?? '',
    links,
    joints,
    meshes: [...meshes],
    visuals,
    collisions,
  }
  robotTopology(description)
  return description
}

/**
 * A record keyed by a link or joint name loses `__proto__` (zod's record reader skips the key), so a
 * robot could not keep a value for it: such a description is refused rather than half stored.
 */
function refuseReservedName(kind: 'link' | 'joint', name: string) {
  if (name === '__proto__')
    throw new UrdfError(`A ${kind} is named __proto__, a name a scene cannot store values under.`)
}

function readJoint(element: XmlElement): RobotJoint {
  const name = element.attributes.name
  if (!name) throw new UrdfError('A <joint> has no name.')
  refuseReservedName('joint', name)
  const where = `Joint ${name}`
  const type = element.attributes.type
  if (!(type && JOINT_TYPES.has(type)))
    throw new UrdfError(`${where} has the unknown type ${JSON.stringify(type ?? '')}.`)
  const parent = childNamed(element, 'parent')?.attributes.link
  const child = childNamed(element, 'child')?.attributes.link
  if (!(parent && child)) throw new UrdfError(`${where} does not name its parent and child links.`)
  const limit = childNamed(element, 'limit')
  const limited = type === 'revolute' || type === 'prismatic'
  if (limited && !limit)
    throw new UrdfError(`${where} is ${type} but has no <limit>, which URDF requires for it.`)
  if (limit) {
    // Read for their form only: nothing here uses them.
    if (limit.attributes.effort !== undefined) numberAt(limit, 'effort', where, { infinite: true })
    if (limit.attributes.velocity !== undefined)
      numberAt(limit, 'velocity', where, { infinite: true })
  }
  const mimic = childNamed(element, 'mimic')
  if (mimic && !mimic.attributes.joint)
    throw new UrdfError(`${where} has a <mimic> that names no joint.`)
  const axis = childNamed(element, 'axis')
  return {
    name,
    type: type as RobotJointType,
    parent,
    child,
    // No <axis> is the x axis; an <axis> must say which (its xyz is required).
    axis: axis ? (vectorAt(axis, 'xyz', where, 3) as Vec3) : [1, 0, 0],
    origin: readOrigin(childNamed(element, 'origin'), where),
    limits:
      limited && limit
        ? {
            lower: numberAt(limit, 'lower', where, { fallback: 0, infinite: true }),
            upper: numberAt(limit, 'upper', where, { fallback: 0, infinite: true }),
          }
        : null,
    ...(mimic?.attributes.joint
      ? {
          mimic: {
            joint: mimic.attributes.joint,
            multiplier: numberAt(mimic, 'multiplier', where, { fallback: 1 }),
            offset: numberAt(mimic, 'offset', where, { fallback: 0 }),
          },
        }
      : {}),
  }
}

/** A link's visuals: own entries only, so a link named like an object method reads none. */
export function linkVisuals(description: RobotDescription, link: string): RobotVisual[] {
  return Object.hasOwn(description.visuals, link) ? description.visuals[link]! : []
}

export type RobotTopology = {
  /** Every link, each after its parent, with the joint that holds it (null for the root). */
  links: Array<{ link: string; joint: RobotJoint | null }>
  /** Every joint, each mimic joint after the joint it follows. */
  joints: RobotJoint[]
}

const topologies = new WeakMap<RobotDescription, RobotTopology>()

/**
 * The order a description is evaluated in, checked: unique link and joint names, joints between
 * declared links, one root, every link held by one joint and reached from the root (no cycle, no
 * second tree), and mimic joints that follow existing joints without a cycle. Iterative, so a long
 * chain listed leaf first has no depth limit. Kept per description.
 */
export function robotTopology(description: RobotDescription): RobotTopology {
  const known = topologies.get(description)
  if (known) return known
  const links = new Set<string>()
  for (const link of description.links) {
    if (links.has(link)) throw new UrdfError(`Two links are named ${link}.`)
    links.add(link)
  }
  const jointsByName = new Map<string, RobotJoint>()
  const jointByChild = new Map<string, RobotJoint>()
  const childJoints = new Map<string, RobotJoint[]>()
  for (const joint of description.joints) {
    if (jointsByName.has(joint.name)) throw new UrdfError(`Two joints are named ${joint.name}.`)
    jointsByName.set(joint.name, joint)
    for (const link of [joint.parent, joint.child])
      if (!links.has(link))
        throw new UrdfError(`Joint ${joint.name} names the undeclared link ${link}.`)
    const holder = jointByChild.get(joint.child)
    if (holder)
      throw new UrdfError(
        `Link ${joint.child} is the child of both ${holder.name} and ${joint.name}.`,
      )
    jointByChild.set(joint.child, joint)
    const siblings = childJoints.get(joint.parent)
    if (siblings) siblings.push(joint)
    else childJoints.set(joint.parent, [joint])
  }
  const roots = description.links.filter((link) => !jointByChild.has(link))
  if (roots.length !== 1)
    throw new UrdfError(
      roots.length === 0
        ? 'Every link is a joint child: the joints form a cycle.'
        : `The links form ${roots.length} trees (roots ${roots.join(', ')}), not one.`,
    )
  const order: RobotTopology['links'] = [{ link: roots[0]!, joint: null }]
  for (let at = 0; at < order.length; at++)
    for (const joint of childJoints.get(order[at]!.link) ?? [])
      order.push({ link: joint.child, joint })
  if (order.length !== links.size) {
    const reached = new Set(order.map(({ link }) => link))
    const cut = description.links.filter((link) => !reached.has(link))
    throw new UrdfError(
      `Links ${cut.join(', ')} are not reached from ${roots[0]}: their joints form a cycle.`,
    )
  }

  // Mimic joints after their leaders (Kahn's algorithm over leader → follower).
  const followers = new Map<string, RobotJoint[]>()
  const waiting = new Map<RobotJoint, number>()
  for (const joint of description.joints) {
    if (!joint.mimic) continue
    if (!jointsByName.has(joint.mimic.joint))
      throw new UrdfError(`Joint ${joint.name} mimics the undeclared joint ${joint.mimic.joint}.`)
    const following = followers.get(joint.mimic.joint)
    if (following) following.push(joint)
    else followers.set(joint.mimic.joint, [joint])
    waiting.set(joint, 1)
  }
  const joints = description.joints.filter((joint) => !joint.mimic)
  for (let at = 0; at < joints.length; at++)
    for (const follower of followers.get(joints[at]!.name) ?? []) {
      waiting.delete(follower)
      joints.push(follower)
    }
  if (waiting.size > 0)
    throw new UrdfError(
      `Joints ${[...waiting.keys()].map((joint) => joint.name).join(', ')} mimic each other in a cycle.`,
    )

  const topology = { links: order, joints }
  topologies.set(description, topology)
  return topology
}

/** A `<material>`'s colour: its own `<color rgba>`, else the named material's; it names the colour it carries. */
function readMaterial(
  element: XmlElement,
  materials: Map<string, Rgba>,
  where: string,
): Rgba | undefined {
  const name = element.attributes.name
  const color = childNamed(element, 'color')
  if (color) {
    const rgba = vectorAt(color, 'rgba', where, 4) as Rgba
    if (name) materials.set(name, rgba)
    return rgba
  }
  return name ? materials.get(name) : undefined
}

function readGeometry(element: XmlElement | undefined, where: string): RobotGeometry | null {
  const shape = element?.children[0]
  if (!shape) return null
  switch (shape.name) {
    case 'box':
      return { kind: 'box', size: vectorAt(shape, 'size', where, 3) as Vec3 }
    case 'cylinder':
      return {
        kind: 'cylinder',
        radius: numberAt(shape, 'radius', where),
        length: numberAt(shape, 'length', where),
      }
    case 'sphere':
      return { kind: 'sphere', radius: numberAt(shape, 'radius', where) }
    case 'mesh': {
      if (!shape.attributes.filename) return null
      // A single number is a uniform scale.
      const scale =
        shape.attributes.scale === undefined ? [1, 1, 1] : vectorAt(shape, 'scale', where, [1, 3])
      return {
        kind: 'mesh',
        path: shape.attributes.filename,
        scale: (scale.length === 1 ? [scale[0], scale[0], scale[0]] : scale) as Vec3,
      }
    }
    default:
      return null
  }
}

/** An `<origin>`: absent, or either attribute absent, is zero, as URDF has it. */
function readOrigin(element: XmlElement | undefined, where: string): RobotOrigin {
  const read = (attribute: string): Vec3 =>
    element?.attributes[attribute] === undefined
      ? [0, 0, 0]
      : (vectorAt(element, attribute, where, 3) as Vec3)
  return { xyz: read('xyz'), rpy: read('rpy') }
}

// What urdfdom reads (C `strtod`): a decimal with an optional exponent, or inf / infinity in any
// case. Each digit run can be matched one way only, so a long non-number fails in linear time.
const NUMBER = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?)$/i

/** One number as URDF writes it; anything else (NaN included) is an error naming where it is. */
function parseNumber(text: string, where: () => string): number {
  const trimmed = text.trim()
  if (!NUMBER.test(trimmed))
    throw new UrdfError(`${where()} is not a number: ${JSON.stringify(text)}.`)
  return /inf/i.test(trimmed) ? (trimmed.startsWith('-') ? -Infinity : Infinity) : Number(trimmed)
}

const located = (element: XmlElement, attribute: string, where: string) => () =>
  `${where}: <${element.name}> ${attribute}`

/**
 * A numeric attribute: required unless URDF gives it a default (`fallback`), and finite unless it
 * may be unbounded (`infinite`, a joint limit).
 */
function numberAt(
  element: XmlElement,
  attribute: string,
  where: string,
  { fallback, infinite = false }: { fallback?: number; infinite?: boolean } = {},
): number {
  const text = element.attributes[attribute]
  const at = located(element, attribute, where)
  if (text === undefined) {
    if (fallback === undefined) throw new UrdfError(`${at()} is missing.`)
    return fallback
  }
  const value = parseNumber(text, at)
  if (!(infinite || Number.isFinite(value))) throw new UrdfError(`${at()} is not finite: ${text}.`)
  return value
}

/** A required list of finite numbers, of `length` entries (or one of the lengths given). */
function vectorAt(
  element: XmlElement,
  attribute: string,
  where: string,
  length: number | number[],
): number[] {
  const text = element.attributes[attribute]
  const at = located(element, attribute, where)
  if (text === undefined) throw new UrdfError(`${at()} is missing.`)
  const parts = text.trim() === '' ? [] : text.trim().split(/\s+/)
  const lengths = typeof length === 'number' ? [length] : length
  if (!lengths.includes(parts.length))
    throw new UrdfError(`${at()} has ${parts.length} numbers, not ${lengths.join(' or ')}.`)
  return parts.map((part) => {
    const value = parseNumber(part, at)
    if (!Number.isFinite(value)) throw new UrdfError(`${at()} is not finite: ${text}.`)
    return value
  })
}

function childNamed(element: XmlElement, name: string): XmlElement | undefined {
  return element.children.find((child) => child.name === name)
}

function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((child) => child.name === name)
}

const ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

// XML 1.0's Name characters, its white space (S) and its Char, the characters a document may hold.
const NAME_START = String.raw`:A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}`
const NAME = String.raw`[${NAME_START}][${NAME_START}\-.0-9\u00B7\u0300-\u036F\u203F-\u2040]*`
const S = '[ \\t\\r\\n]'
const NOT_A_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u
const isXmlChar = (code: number) =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff)
const OPEN_TAG = new RegExp(
  String.raw`<(${NAME})((?:${S}+${NAME}${S}*=${S}*(?:"[^"<]*"|'[^'<]*'))*)${S}*(\/?)>`,
  'uy',
)
const CLOSE_TAG = new RegExp(String.raw`<\/(${NAME})${S}*>`, 'uy')
const ATTRIBUTE = new RegExp(`${S}+(${NAME})${S}*=${S}*(?:"([^"<]*)"|'([^'<]*)')`, 'uy')
const PI_TARGET = new RegExp(String.raw`<\?(${NAME})(?:${S}|\?>)`, 'uy')
const REFERENCE = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));/y

/**
 * One URDF document element read strictly: comments, processing instructions and CDATA are
 * skipped and text is checked but not kept; anything else, or any markup that is not closed, is a
 * `UrdfError` naming the line and column. XML 1.0's lexical rules hold: only its characters, no
 * `--` inside a comment, the XML declaration only at the start, no `]]>` in text, and character
 * references only to characters.
 */
function parseXml(source: string): XmlElement {
  const fail = (message: string, at: number): never => {
    const before = source.slice(0, at).split('\n')
    throw new UrdfError(
      `The URDF is not well-formed XML at line ${before.length}, column ${(before.at(-1)?.length ?? 0) + 1}: ${message}`,
    )
  }
  const decode = (value: string, at: number) => {
    let out = ''
    let from = 0
    for (let amp = value.indexOf('&'); amp >= 0; amp = value.indexOf('&', from)) {
      REFERENCE.lastIndex = amp
      const reference = REFERENCE.exec(value)
      if (!reference) return fail('an & that starts no character reference', at + amp)
      const [whole, hex, decimal, entity] = reference
      const code = hex ? Number.parseInt(hex, 16) : decimal ? Number.parseInt(decimal, 10) : null
      const character =
        code === null
          ? ENTITIES.get(entity!)
          : isXmlChar(code)
            ? String.fromCodePoint(code)
            : undefined
      if (character === undefined)
        return fail(`the reference ${whole} names no character`, at + amp)
      out += value.slice(from, amp) + character
      from = amp + whole.length
    }
    return out + value.slice(from)
  }

  const invalid = source.search(NOT_A_CHAR)
  if (invalid >= 0)
    fail(
      `U+${source.codePointAt(invalid)!.toString(16).toUpperCase().padStart(4, '0')} is not an XML character`,
      invalid,
    )

  const stack: XmlElement[] = []
  let root: XmlElement | null = null
  const start = source.charCodeAt(0) === 0xfeff ? 1 : 0
  let index = start
  while (index < source.length) {
    const next = source.indexOf('<', index)
    const end = next < 0 ? source.length : next
    if (end > index) {
      const text = source.slice(index, end)
      const stray = stack.length === 0 ? text.search(/[^ \t\r\n]/) : -1
      if (stray >= 0) fail('text outside the document element', index + stray)
      const terminator = text.indexOf(']]>')
      if (terminator >= 0) fail(']]> in text', index + terminator)
      decode(text, index)
      index = end
      continue
    }
    const skip = (open: string, close: string, what: string) => {
      const stop = source.indexOf(close, index + open.length)
      if (stop < 0) fail(`an unterminated ${what}`, index)
      index = stop + close.length
    }
    if (source.startsWith('<!--', index)) {
      // A comment holds no `--`: the first one must end it.
      const dashes = source.indexOf('--', index + 4)
      if (dashes < 0) fail('an unterminated comment', index)
      if (source[dashes + 2] !== '>') fail('-- inside a comment', dashes)
      index = dashes + 3
    } else if (source.startsWith('<![CDATA[', index)) {
      if (stack.length === 0) fail('character data outside the document element', index)
      skip('<![CDATA[', ']]>', 'CDATA section')
    } else if (source.startsWith('<!', index))
      fail('a declaration (DOCTYPE and entity declarations are not read)', index)
    else if (source.startsWith('<?', index)) {
      PI_TARGET.lastIndex = index
      const target =
        PI_TARGET.exec(source)?.[1] ?? fail('a processing instruction with no target', index)
      if (target.toLowerCase() === 'xml' && index !== start)
        fail('an XML declaration that is not at the start of the document', index)
      skip('<?', '?>', 'processing instruction')
    } else if (source.startsWith('</', index)) {
      CLOSE_TAG.lastIndex = index
      const close = CLOSE_TAG.exec(source) ?? fail('a malformed closing tag', index)
      const open = stack.pop() ?? fail(`</${close[1]}> closes no element`, index)
      if (open.name !== close[1]) fail(`</${close[1]}> closes <${open.name}>`, index)
      index = CLOSE_TAG.lastIndex
    } else {
      OPEN_TAG.lastIndex = index
      const open = OPEN_TAG.exec(source) ?? fail('a malformed tag', index)
      if (stack.length === 0 && root) fail('a second document element', index)
      const attributes = byName<string>()
      const raw = open[2] ?? ''
      const at = index + 1 + open[1]!.length
      ATTRIBUTE.lastIndex = 0
      for (let match = ATTRIBUTE.exec(raw); match; match = ATTRIBUTE.exec(raw)) {
        const name = match[1]!
        if (Object.hasOwn(attributes, name))
          fail(`the attribute ${name} is repeated`, at + match.index)
        attributes[name] = decode(match[2] ?? match[3] ?? '', at + match.index)
      }
      const element: XmlElement = { name: open[1]!, attributes, children: [] }
      const parent = stack.at(-1)
      if (parent) parent.children.push(element)
      else root = element
      if (!open[3]) stack.push(element)
      index = OPEN_TAG.lastIndex
    }
  }
  if (stack.length > 0) fail(`<${stack.at(-1)!.name}> is not closed`, source.length)
  return root ?? fail('there is no document element', source.length)
}
