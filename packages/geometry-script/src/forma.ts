import type { GeometryScriptMount, GeometryScriptParamValue } from '@pascal-app/core'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  assertScriptSize,
  finishBuild,
  type GeometryScriptCompileOutput,
  MOUNTS,
  readParamSpecs,
  resolveParams,
} from './compile'

/** Parsed `# @...` header directives from a Forma-Pipe module. */
export type FormaHeader = {
  mount: unknown
  params: unknown
  partTypes?: Record<string, string>
  anchors?: Record<string, [number, number, number]>
}

/** What a Forma runner reports for a successful run, beside the GLB it exported. */
export type FormaRun = {
  glb: Uint8Array
  mount: unknown
  /** The module's `# @params`, as written. */
  params: unknown
  /** The values Forma ran with. */
  resolved: Record<string, unknown>
  /** Optional `part:<id>` -> `userData.type` mapping declared via `# @part_types`. */
  partTypes?: Record<string, string>
  /** Optional `anchor:<id>` -> Forma Z-up `[x, y, z]` sockets declared via `# @anchors`. */
  anchors?: Record<string, [number, number, number]>
  /** The Forma version that ran it, for the artifact's provenance. */
  forma?: string
}

const DIRECTIVE_RE = /^#\s*@([a-z_]+)\s+(.+)$/

function parseJsonDirective<T>(name: string, raw: string, line: number): T {
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid @${name} directive: ${detail} (line ${line})`)
  }
}

function readPartTypes(raw: unknown, line: number): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`@part_types must be an object of { partId: type } (line ${line})`)
  }
  const out: Record<string, string> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`@part_types["${id}"] must be a non-empty string (line ${line})`)
    }
    out[id] = value.trim()
  }
  return out
}

function readAnchors(raw: unknown, line: number): Record<string, [number, number, number]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`@anchors must be an object of { anchorId: [x, y, z] } (line ${line})`)
  }
  const out: Record<string, [number, number, number]> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !value.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      throw new Error(`@anchors["${id}"] must be a finite [x, y, z] tuple (line ${line})`)
    }
    out[id] = [value[0]!, value[1]!, value[2]!]
  }
  return out
}

/**
 * Reads leading `# @mount`, `# @params`, `# @part_types`, and `# @anchors`
 * directives from a Forma-Pipe script. Because directives are ordinary `#`
 * comments, the script also runs standalone with `forma eval`.
 */
export function parseFormaHeader(code: string): FormaHeader {
  const header: FormaHeader = { mount: 'floor', params: {} }
  const lines = code.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (trimmed === '') continue
    if (!trimmed.startsWith('#')) break
    const match = DIRECTIVE_RE.exec(trimmed)
    if (!match) continue
    const directive = match[1]!
    const payload = match[2]!.trim()
    const line = index + 1
    if (directive === 'mount') {
      header.mount = payload.replace(/^["']|["']$/g, '')
    } else if (directive === 'params') {
      header.params = parseJsonDirective('params', payload, line)
    } else if (directive === 'part_types') {
      header.partTypes = readPartTypes(parseJsonDirective('part_types', payload, line), line)
    } else if (directive === 'anchors') {
      header.anchors = readAnchors(parseJsonDirective('anchors', payload, line), line)
    }
  }
  return header
}

/**
 * The run from a Forma runner's report and GLB, or the script's error
 * (with its line) thrown as the build failure the agent reads.
 */
export function formaRun(report: unknown, glb: Uint8Array | null): FormaRun {
  const result = (report ?? {}) as Record<string, unknown>
  if (result.ok !== true) {
    const error = typeof result.error === 'string' ? result.error : 'Forma did not finish'
    throw new Error(typeof result.line === 'number' ? `${error} (line ${result.line})` : error)
  }
  if (!glb) throw new Error('Forma exported no GLB')
  return {
    glb,
    mount: result.mount,
    params: result.params,
    resolved: (result.resolved ?? {}) as Record<string, unknown>,
    partTypes:
      result.partTypes && typeof result.partTypes === 'object'
        ? (result.partTypes as Record<string, string>)
        : undefined,
    anchors:
      result.anchors && typeof result.anchors === 'object'
        ? (result.anchors as Record<string, [number, number, number]>)
        : undefined,
    forma: typeof result.forma === 'string' ? result.forma : undefined,
  }
}

const sameValues = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => b[key] === value)

/**
 * Forma-Pipe identifiers cannot contain `:`, so modules name parts `part_<id>`
 * and cutters `cut_wall` / `cut_ceiling` / `cut_slab`. Restore Pascal's
 * colon-prefixed convention names and optional `partTypes` metadata before
 * handing the scene to `finishBuild`.
 */
function restoreFormaNames(
  scene: THREE.Object3D,
  partTypes?: Record<string, string>,
  anchors?: Record<string, [number, number, number]>,
) {
  scene.traverse((object) => {
    const userData = object.userData as Record<string, unknown>
    const raw = typeof userData.name === 'string' ? userData.name : object.name
    delete userData.name
    if (!raw) return
    if (raw.startsWith('part_')) {
      const id = raw.slice('part_'.length)
      object.name = `part:${id}`
      if (partTypes?.[id]) userData.type = partTypes[id]
    } else if (raw === 'cut_wall' || raw === 'cut_ceiling' || raw === 'cut_slab') {
      object.name = `cut:${raw.slice('cut_'.length)}`
    } else {
      object.name = raw
    }
  })

  if (anchors) {
    for (const [id, [x, y, z]] of Object.entries(anchors)) {
      const socket = new THREE.Object3D()
      socket.name = `anchor:${id}`
      // Forma is Z-up; its glTF 2.0 export maps (x, y, z) -> (x, z, -y).
      socket.position.set(x, z, -y)
      scene.add(socket)
    }
  }
}

/**
 * Reads what a Forma module built (the runner's GLB and report) into the same
 * artifact and manifest as a three.js or Blender build. Runs no model code, so
 * any host may call it; running the module itself is the Forma host's job.
 * Params are resolved again here and must match what the run used.
 */
export async function compileFormaBuild(input: {
  code: string
  params?: Record<string, GeometryScriptParamValue>
  run: FormaRun
  usageShape?: boolean
}): Promise<GeometryScriptCompileOutput> {
  assertScriptSize(input.code)
  const mount = (input.run.mount ?? 'floor') as GeometryScriptMount
  if (!MOUNTS.has(mount)) throw new Error(`MOUNT must be one of ${[...MOUNTS].join(', ')}`)
  const specs = readParamSpecs(input.run.params)
  const params = resolveParams(specs, input.params ?? {})
  if (!sameValues(params, input.run.resolved)) {
    throw new Error('Forma ran the module with different param values than Pascal resolved')
  }
  const bytes = input.run.glb
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const gltf = await new GLTFLoader().parseAsync(buffer as ArrayBuffer, '')
  restoreFormaNames(gltf.scene, input.run.partTypes, input.run.anchors)
  const built = gltf.scene
  built.animations = gltf.animations
  return finishBuild({
    built,
    mount,
    specs,
    params,
    code: input.code,
    language: 'forma',
    usageShape: input.usageShape,
  })
}
