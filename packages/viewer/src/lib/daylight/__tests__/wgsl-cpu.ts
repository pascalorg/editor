/**
 * Runs the plain-function subset of WGSL that the Ultra kernels use, so that a test can check the
 * numbers of the shipped source without a GPU. It computes in doubles, knows of types only what a
 * whole number divides to, and validates none: a mistake that only a WGSL compiler rejects still
 * needs `PASCAL_ULTRA_GPU`.
 */
type Value = number | boolean | Value[]
export type CpuTexture = {
  /** `textureDimensions` */
  size?: number[]
  /** `textureLoad`: integer coordinates. */
  load?(coord: number[]): number[]
  /** `textureSampleLevel`: normalized coordinates. */
  sample?(coord: number[]): number[]
  /** `textureSampleCompare`: the share of the texels that `reference` passes. */
  compare?(coord: number[], reference: number): number
}
type Matrix = { columns: number[][] }
type Fn = (...args: never[]) => unknown

const TOKEN =
  /\s+|\/\/[^\n]*|(\d+\.?\d*(?:e[+-]?\d+)?[fiu]?|\w+|<=|>=|==|!=|&&|\|\||[-+*/]=|\+\+|->|[^\s])/gi
const PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '<': 3,
  '>': 3,
  '<=': 3,
  '>=': 3,
  '+': 4,
  '-': 4,
  '*': 5,
  '/': 5,
  '%': 5,
}
const BINARY: Record<string, (a: number, b: number) => number | boolean> = {
  '==': (a, b) => a === b,
  '!=': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '>': (a, b) => a > b,
  '<=': (a, b) => a <= b,
  '>=': (a, b) => a >= b,
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '//': (a, b) => Math.trunc(a / b),
  '%': (a, b) => a % b,
}

const WHOLE = /^(?:i32|u32|vec[234][iu])$/

/** Applies a scalar function per component, repeating scalars as WGSL does. */
function each(f: (...args: any[]) => Value, ...args: any[]): any {
  const vector = args.find(Array.isArray)
  if (!vector) return f(...args)
  return vector.map((_, i) => f(...args.map((arg) => (Array.isArray(arg) ? arg[i] : arg))))
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const dot = (a: number[], b: number[]) => sum(a.map((v, i) => v * b[i]!))
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi)
const isMatrix = (value: any): value is Matrix => value?.columns !== undefined
const transpose = ({ columns }: Matrix): Matrix => ({
  columns: columns[0]!.map((_, row) => columns.map((column) => column[row]!)),
})
function multiply(a: any, b: any): any {
  if (!isMatrix(a) && isMatrix(b)) return b.columns.map((column) => dot(a, column))
  if (!isMatrix(a)) return each(BINARY['*']!, a, b)
  if (isMatrix(b)) return { columns: b.columns.map((column) => multiply(a, column)) }
  return transpose(a).columns.map((row) => dot(row, b))
}

const vector =
  (size: number) =>
  (...args: Value[]) => {
    const flat = args.flat() as number[]
    return flat.length === 1 ? new Array(size).fill(flat[0]) : flat.slice(0, size)
  }
const BUILTINS: Record<string, any> = {
  vec2f: vector(2),
  vec3f: vector(3),
  vec4f: vector(4),
  vec2i: (...args: Value[]) => each(Math.trunc, vector(2)(...args)),
  vec3i: (...args: Value[]) => each(Math.trunc, vector(3)(...args)),
  mat3x3f: (...columns: number[][]) => ({ columns }),
  mat4x4f: (...columns: number[][]) => ({ columns }),
  bool: Boolean,
  f32: Number,
  i32: Math.trunc,
  u32: Math.trunc,
  transpose,
  dot,
  length: (v: number[]) => Math.sqrt(dot(v, v)),
  normalize: (v: number[]) => v.map((x) => x / Math.sqrt(dot(v, v))),
  cross: ([a, b, c]: number[], [x, y, z]: number[]) => [
    b! * z! - c! * y!,
    c! * x! - a! * z!,
    a! * y! - b! * x!,
  ],
  array: (...items: Value[]) => items,
  any: (v: boolean[]) => v.some(Boolean),
  all: (v: boolean[]) => v.every(Boolean),
  select: (no: Value, yes: Value, pick: boolean | boolean[]) =>
    Array.isArray(pick) ? each((a, b, c) => (c ? b : a), no, yes, pick) : pick ? yes : no,
  fract: (x: Value) => each((v) => v - Math.floor(v), x),
  // Halves go to the even neighbour, unlike Math.round.
  round: (x: Value) =>
    each((v) => (Math.abs(v % 1) === 0.5 ? 2 * Math.round(v / 2) : Math.round(v)), x),
  exp2: (x: Value) => each((v) => 2 ** v, x),
  inverseSqrt: (x: Value) => each((v) => 1 / Math.sqrt(v), x),
  clamp: (x: Value, lo: Value, hi: Value) => each(clamp, x, lo, hi),
  mix: (a: Value, b: Value, t: Value) => each((x, y, w) => x * (1 - w) + y * w, a, b, t),
  smoothstep: (lo: Value, hi: Value, x: Value) =>
    each(
      (a, b, v) => {
        const t = clamp((v - a) / (b - a), 0, 1)
        return t * t * (3 - 2 * t)
      },
      lo,
      hi,
      x,
    ),
  textureDimensions: (texture: CpuTexture) => texture.size!,
  textureLoad: (texture: CpuTexture, coord: number[]) => texture.load!(coord),
  textureSampleLevel: (texture: CpuTexture, _: unknown, coord: number[]) => texture.sample!(coord),
  textureSampleCompare: (texture: CpuTexture, _: unknown, coord: number[], reference: number) =>
    texture.compare!(coord, reference),
}
for (const name of [
  'abs',
  'min',
  'max',
  'sqrt',
  'exp',
  'pow',
  'sin',
  'cos',
  'floor',
  'log2',
] as const)
  BUILTINS[name] = (...args: Value[]) =>
    each(Math[name] as Fn as (...a: number[]) => number, ...args)

const RUNTIME = {
  ...BUILTINS,
  binary: (op: string, a: any, b: any) => (op === '*' ? multiply(a, b) : each(BINARY[op]!, a, b)),
  negate: (a: Value) => each((v) => -v, a),
  member(value: number[], name: string) {
    const parts = [...name].map((c) => value['xyzwrgba'.indexOf(c) % 4]!)
    return parts.length === 1 ? parts[0] : parts
  },
}

/** Translates every function of `source`, which may read `bindings`, to JavaScript, by name. */
export function compileWgsl(
  source: string,
  bindings: Record<string, CpuTexture> = {},
): Record<string, (...args: any[]) => any> {
  const tokens = [...source.matchAll(TOKEN)].flatMap(([, token]) => (token ? [token] : []))
  let at = 0
  const peek = () => tokens[at]
  const next = () => tokens[at++]!
  const accept = (token: string) => peek() === token && Boolean(next())
  const expect = (token: string) => {
    const found = next()
    if (found !== token) throw new Error(`WGSL: expected ${token}, found ${found} at ${at}`)
  }
  /** Whether what was read last is a whole number, and the names that hold one. */
  let whole = false
  const wholes = new Set<string>()
  const declare = (name: string) => (whole ? wholes.add(name) : wholes.delete(name))
  function skipType() {
    whole = WHOLE.test(peek()!)
    for (let depth = 0; depth > 0 || !['=', ',', ')', ';', '{'].includes(peek()!); ) {
      const token = next()
      depth += Number(token === '<') - Number(token === '>')
    }
  }
  function list(end: string) {
    const items: string[] = []
    while (!accept(end)) {
      items.push(expression())
      accept(',')
    }
    return items
  }
  function operand(): string {
    if (accept('-')) return `$.negate(${operand()})`
    if (accept('!')) return `!${operand()}`
    let code: string
    if (accept('(')) {
      code = expression()
      expect(')')
    } else {
      const token = next()
      whole = /^\d+[iu]?$/.test(token) || wholes.has(token)
      if (/^\d/.test(token)) code = String(Number.parseFloat(token))
      else if (token === 'true' || token === 'false') code = token
      else if (accept('(')) {
        code = `${Object.hasOwn(BUILTINS, token) ? `$.${token}` : `_${token}`}(${list(')')})`
        whole = WHOLE.test(token)
      } else code = `_${token}`
    }
    for (;;) {
      if (accept('.')) code = `$.member(${code},'${next()}')`
      else if (accept('[')) {
        const of = whole
        code += `[${expression()}]`
        expect(']')
        whole = of
      } else return code
    }
  }
  function expression(minimum = 1): string {
    let left = operand()
    for (let rank = PRECEDENCE[peek()!]; rank && rank >= minimum; rank = PRECEDENCE[peek()!]) {
      let op = next()
      const of = whole
      const right = expression(rank + 1)
      whole &&= of && rank > 3
      if (op === '/' && whole) op = '//'
      left = rank < 3 ? `(${left}${op}${right})` : `$.binary('${op}',${left},${right})`
    }
    return left
  }
  function simple(): string {
    const token = next()
    if (token === 'let' || token === 'var') {
      const name = next()
      const typed = accept(':')
      if (typed) skipType()
      if (typed) declare(name)
      const value = accept('=') ? `=${expression()}` : ''
      if (!typed) declare(name)
      return `let _${name}${value}`
    }
    if (token === 'return') return `return ${expression()}`
    if (token === 'break' || token === 'continue') return token
    if (accept('[')) {
      const index = expression()
      expect(']')
      expect('=')
      return `_${token}=_${token}.with(${index},${expression()})`
    }
    const op = next()
    if (op === '++') return `_${token}++`
    const value = expression()
    return `_${token}=${op === '=' ? value : `$.binary('${op[0]}',_${token},${value})`}`
  }
  function block(): string {
    expect('{')
    let code = '{'
    while (!accept('}')) code += statement()
    return `${code}}`
  }
  function statement(): string {
    if (accept('if')) {
      const test = operand()
      const body = block()
      if (!accept('else')) return `if(${test})${body}`
      return `if(${test})${body}else ${peek() === 'if' ? statement() : block()}`
    }
    if (accept('for')) {
      expect('(')
      const init = simple()
      expect(';')
      const test = expression()
      expect(';')
      const step = simple()
      expect(')')
      return `for(${init};${test};${step})${block()}`
    }
    const code = simple()
    expect(';')
    return `${code};`
  }
  const names: string[] = []
  let code = ''
  while (at < tokens.length) {
    expect('fn')
    const name = next()
    names.push(name)
    expect('(')
    const params: string[] = []
    while (!accept(')')) {
      const param = next()
      params.push(`_${param}`)
      expect(':')
      skipType()
      declare(param)
      accept(',')
    }
    expect('->')
    skipType()
    code += `function _${name}(${params})${block()}`
  }
  const bound = Object.keys(bindings).map((name) => `_${name}`)
  const body = `${code};return {${names.map((name) => `${name}:_${name}`)}}`
  return new Function('$', ...bound, body)(RUNTIME, ...Object.values(bindings))
}
