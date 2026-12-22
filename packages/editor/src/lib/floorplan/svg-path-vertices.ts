import type { FloorplanPoint } from '@pascal-app/core'

export type PathVertex = {
  point: FloorplanPoint
  /** Signed sweep, in radians, of the circular arc from this vertex to the next. */
  sweep?: number
}
type CurveControl = { command: string; point: FloorplanPoint }
export type PathOutline = { vertices: PathVertex[]; closed: boolean }

const ARGUMENT_COUNT: Record<string, number> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0,
}
const FLATTEN_TOLERANCE_M = 5e-5
const MAX_CURVE_SEGMENTS = 256

/**
 * SVG path data as vertex chains. Circular arcs stay arcs; Béziers and
 * elliptical arcs are flattened to within `FLATTEN_TOLERANCE_M`.
 */
export function readSvgPathOutlines(d: string): PathOutline[] {
  const outlines: PathOutline[] = []
  let outline: PathOutline | null = null
  let start: FloorplanPoint = [0, 0]
  let current: FloorplanPoint = [0, 0]
  let control: CurveControl | null = null

  const push = (point: FloorplanPoint) => {
    if (!outline) {
      outline = { vertices: [{ point: current }], closed: false }
      outlines.push(outline)
    }
    outline.vertices.push({ point })
    current = point
  }
  const pushCurve = (at: (t: number) => FloorplanPoint, segments: number) => {
    for (let index = 1; index <= segments; index++) push(at(index / segments))
  }

  for (const { command, relative, values } of readCommands(d)) {
    const [ox, oy] = relative ? current : [0, 0]
    const at = (index: number): FloorplanPoint => [values[index]! + ox, values[index + 1]! + oy]
    const reflected = (family: string): FloorplanPoint =>
      control && family.includes(control.command)
        ? [2 * current[0] - control.point[0], 2 * current[1] - control.point[1]]
        : current
    let nextControl: CurveControl | null = null

    switch (command) {
      case 'M':
        outline = null
        current = start = at(0)
        break
      case 'Z':
        if (outline) (outline as PathOutline).closed = true
        outline = null
        current = start
        break
      case 'L':
        push(at(0))
        break
      case 'H':
        push([values[0]! + ox, current[1]])
        break
      case 'V':
        push([current[0], values[0]! + oy])
        break
      case 'C':
      case 'S': {
        const p0 = current
        const p1 = command === 'C' ? at(0) : reflected('CS')
        const p2 = command === 'C' ? at(2) : at(0)
        const p3 = command === 'C' ? at(4) : at(2)
        const bend = Math.max(secondDifference(p0, p1, p2), secondDifference(p1, p2, p3))
        pushCurve((t) => cubicPoint(p0, p1, p2, p3, t), curveSegments(6 * bend))
        nextControl = { command, point: p2 }
        break
      }
      case 'Q':
      case 'T': {
        const p0 = current
        const p1 = command === 'Q' ? at(0) : reflected('QT')
        const p2 = command === 'Q' ? at(2) : at(0)
        pushCurve(
          (t) => quadraticPoint(p0, p1, p2, t),
          curveSegments(2 * secondDifference(p0, p1, p2)),
        )
        nextControl = { command, point: p1 }
        break
      }
      case 'A': {
        const from = current
        const end = at(5)
        const arc = readArc(from, end, values)
        if (!arc) {
          push(end)
        } else if (Math.abs(arc.rx - arc.ry) < 1e-9 * arc.rx) {
          push(end)
          const vertices = outlines.at(-1)!.vertices
          vertices[vertices.length - 2]!.sweep = arc.sweep
        } else {
          const radius = Math.max(arc.rx, arc.ry)
          pushCurve(arc.at, curveSegments(radius * arc.sweep * arc.sweep))
        }
        break
      }
    }
    control = nextControl
  }
  return outlines
}

function readCommands(d: string) {
  const commands: { command: string; relative: boolean; values: number[] }[] = []
  for (const [, letter, body] of d.matchAll(/([a-df-z])([^a-df-z]*)/gi)) {
    const command = letter!.toUpperCase()
    const count = ARGUMENT_COUNT[command]
    if (count === undefined) throw new Error(`Unsupported path command "${letter}"`)
    const values = readNumbers(body!, command === 'A')
    const relative = letter !== command
    if (count === 0) commands.push({ command, relative, values: [] })
    for (let index = 0; count > 0 && index + count <= values.length; index += count) {
      commands.push({
        // Extra pairs after a move are lines.
        command: command === 'M' && index > 0 ? 'L' : command,
        relative,
        values: values.slice(index, index + count),
      })
    }
  }
  return commands
}

/** Arc flags may be written without separators ("0 01.5.5"), so they are read as single digits. */
function readNumbers(body: string, arc: boolean): number[] {
  const values: number[] = []
  const number = /[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy
  const flag = /[01]/y
  let index = 0
  while (index < body.length) {
    if (/[\s,]/.test(body[index]!)) {
      index++
      continue
    }
    const isFlag = arc && (values.length % 7 === 3 || values.length % 7 === 4)
    const pattern = isFlag ? flag : number
    pattern.lastIndex = index
    const match = pattern.exec(body)
    if (!match) throw new Error(`Unreadable path number near "${body.slice(index, index + 12)}"`)
    values.push(Number(match[0]))
    index = pattern.lastIndex
  }
  return values
}

/** Endpoint → centre arc parameters (SVG 2, appendix B.2.4). */
function readArc(from: FloorplanPoint, end: FloorplanPoint, values: readonly number[]) {
  let rx = Math.abs(values[0]!)
  let ry = Math.abs(values[1]!)
  const dx = (from[0] - end[0]) / 2
  const dy = (from[1] - end[1]) / 2
  if (rx === 0 || ry === 0 || (dx === 0 && dy === 0)) return null
  const tilt = (values[2]! * Math.PI) / 180
  const cos = Math.cos(tilt)
  const sin = Math.sin(tilt)
  const x = cos * dx + sin * dy
  const y = -sin * dx + cos * dy
  const reach = (x / rx) ** 2 + (y / ry) ** 2
  if (reach > 1) {
    rx *= Math.sqrt(reach)
    ry *= Math.sqrt(reach)
  }
  const large = values[3] === 1
  const positive = values[4] === 1
  const offset = (large === positive ? -1 : 1) * Math.sqrt(Math.max(0, 1 / Math.min(1, reach) - 1))
  // On the unit circle: chord midpoint is the origin, the centre sits beside it.
  const ux = x / rx
  const uy = y / ry
  const cx = offset * uy
  const cy = -offset * ux
  const startAngle = Math.atan2(uy - cy, ux - cx)
  const endAngle = Math.atan2(-uy - cy, -ux - cx)
  const turn = 2 * Math.PI
  const forward = (((endAngle - startAngle) % turn) + turn) % turn
  const sweep = positive ? forward : forward - turn
  const midX = (from[0] + end[0]) / 2
  const midY = (from[1] + end[1]) / 2
  return {
    rx,
    ry,
    sweep,
    at: (t: number): FloorplanPoint => {
      if (t === 1) return end
      const px = rx * (cx + Math.cos(startAngle + sweep * t))
      const py = ry * (cy + Math.sin(startAngle + sweep * t))
      return [midX + cos * px - sin * py, midY + sin * px + cos * py]
    },
  }
}

/** Chord error of n equal steps is at most |f''| / 8n². */
function curveSegments(secondDerivative: number): number {
  const segments = Math.ceil(Math.sqrt(secondDerivative / (8 * FLATTEN_TOLERANCE_M)))
  return Math.min(MAX_CURVE_SEGMENTS, Math.max(1, segments))
}

function secondDifference(a: FloorplanPoint, b: FloorplanPoint, c: FloorplanPoint): number {
  return Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1])
}

function quadraticPoint(
  a: FloorplanPoint,
  b: FloorplanPoint,
  c: FloorplanPoint,
  t: number,
): FloorplanPoint {
  const s = 1 - t
  const mix = (axis: 0 | 1) => s * s * a[axis] + 2 * s * t * b[axis] + t * t * c[axis]
  return [mix(0), mix(1)]
}

function cubicPoint(
  a: FloorplanPoint,
  b: FloorplanPoint,
  c: FloorplanPoint,
  d: FloorplanPoint,
  t: number,
): FloorplanPoint {
  const s = 1 - t
  const mix = (axis: 0 | 1) =>
    s ** 3 * a[axis] + 3 * s * s * t * b[axis] + 3 * s * t * t * c[axis] + t ** 3 * d[axis]
  return [mix(0), mix(1)]
}
