import {
  BoxGeometry,
  type BufferGeometry,
  CylinderGeometry,
  Group,
  LoadingManager,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  SphereGeometry,
  SRGBColorSpace,
  type Texture,
  Vector3,
} from 'three'
import { locateRobotMesh, RobotAssetRefused, redactRobotUrl } from './descriptions'
import { createRobotDisposer } from './dispose'
import { robotLinkFrames } from './kinematics'
import { megabytes, ROBOT_MESHES_MAX_BYTES } from './limits'
import { RobotReadFailed, readRobotAsset, untilAborted } from './transport'
import { linkVisuals, type Rgba, type RobotDescription, type RobotGeometry } from './urdf'
import { forEachObject } from './walk'

export type RobotMeshFormat = 'stl' | 'dae' | 'obj' | 'gltf'

/**
 * Loads one mesh file. `material` is the visual's URDF material, for meshes that carry none of
 * their own (urdf-loader's mesh callback contract). A loader that refuses a URL rejects with
 * `RobotAssetRefused`; `signal` aborts its read when the robot is replaced or taken down.
 */
export type RobotMeshLoader = (
  url: string,
  format: RobotMeshFormat,
  material: Material,
  signal?: AbortSignal,
) => Promise<Object3D>

export type RobotObject = {
  /** The robot node's frame: mount it at the identity under the node's group. */
  root: Object3D
  /** One object per URDF link, holding only that link's visuals. */
  links: Record<string, Object3D>
  /**
   * Mesh references not requested, or refused, and why: no package root, a path that leaves its
   * root or the description's origin, an unknown format, or the editor's asset policy (also for a
   * file a mesh names, whose URL is then the path).
   */
  unresolved: Array<{ link: string; path: string; reason: string }>
  /** Mesh loads that failed, and why; complete once `ready` settles. */
  failed: Array<{ link: string; url: string; reason: string }>
  /** Settles (never rejects) when every mesh request has, or once the robot is abandoned. */
  ready: Promise<void>
  /** Re-places every link for these joint values, without rebuilding or reloading anything. */
  pose(jointValues: Readonly<Record<string, number>>): void
}

const DEFAULT_COLOR: Rgba = [0.78, 0.79, 0.81, 1]
// Mesh files requested at once: what a browser fetches from one origin in parallel.
const MESH_LOADS = 6

const FORMATS: Record<string, RobotMeshFormat> = {
  stl: 'stl',
  dae: 'dae',
  obj: 'obj',
  gltf: 'gltf',
  glb: 'gltf',
}

function meshFormat(path: string): RobotMeshFormat | null {
  const file = path.split(/[?#]/)[0] ?? ''
  const extension = file.slice(file.lastIndexOf('.') + 1).toLowerCase()
  return Object.hasOwn(FORMATS, extension) ? FORMATS[extension]! : null
}

function primitive(geometry: Exclude<RobotGeometry, { kind: 'mesh' }>): BufferGeometry {
  switch (geometry.kind) {
    case 'box':
      return new BoxGeometry(...geometry.size)
    case 'cylinder':
      // A URDF cylinder's axis is its frame's z; three's is y.
      return new CylinderGeometry(geometry.radius, geometry.radius, geometry.length, 32).rotateX(
        Math.PI / 2,
      )
    case 'sphere':
      return new SphereGeometry(geometry.radius, 32, 16)
  }
}

/**
 * The robot as a three.js tree, built from its description and placed by `robotLinkFrames`, the
 * kinematics every headless path uses. Primitive visuals are built at once; each mesh visual is
 * asked of `loadMesh` by the URL `resolveRobotMeshUrl` gives, added under its visual's origin and
 * scale when it arrives, then handed to `onMesh`.
 */
export function buildRobotObject(
  description: RobotDescription,
  jointValues: Readonly<Record<string, number>>,
  options: {
    location?: { url?: string; packages?: Record<string, string> }
    loadMesh?: RobotMeshLoader
    /**
     * Abandons the robot (its description was replaced, or it was taken down): reads in flight are
     * aborted, none is started, and what still arrives is freed instead of added.
     */
    signal?: AbortSignal
    /** Each loaded mesh file, once it is in the tree. */
    onMesh?: (object: Object3D) => void
  },
): RobotObject {
  const { loadMesh = loadRobotMesh, location = {}, signal, onMesh } = options
  const root = new Group()
  root.name = description.name
  const links = Object.create(null) as Record<string, Object3D>
  const unresolved: RobotObject['unresolved'] = []
  const failed: RobotObject['failed'] = []
  const loads: Promise<void>[] = []
  const materials = new Map<string, MeshStandardMaterial>()
  const materialOf = (color: Rgba = DEFAULT_COLOR) => {
    const key = color.join(' ')
    let material = materials.get(key)
    if (!material) {
      material = new MeshStandardMaterial({ roughness: 0.6, metalness: 0.1 })
      material.color.setRGB(color[0], color[1], color[2], SRGBColorSpace)
      if (color[3] < 1) {
        material.transparent = true
        material.opacity = color[3]
      }
      material.userData.robotUrdfMaterial = true
      materials.set(key, material)
    }
    return material
  }
  // A queue read from a cursor: a robot of thousands of meshes never shifts it.
  let loading = 0
  const queued: Array<() => void> = []
  let next = 0
  const slot = () =>
    new Promise<void>((resolve) => {
      if (loading < MESH_LOADS) {
        loading++
        resolve()
      } else queued.push(resolve)
    })
  const free = () => {
    if (next < queued.length) queued[next++]!()
    else {
      loading--
      queued.length = 0
      next = 0
    }
  }
  // Abandoned: every waiting load starts at once, sees the signal and ends.
  signal?.addEventListener('abort', () => {
    while (next < queued.length) queued[next++]!()
  })

  const files = new Map<string, { read: Promise<Object3D>; taken: boolean }>()
  // What the robot's decoded meshes hold, file by file: past the limit no more are kept.
  let decoded = 0
  const readFile = async (
    url: string,
    format: RobotMeshFormat,
    material: Material,
  ): Promise<Object3D> => {
    await slot()
    let loading: Promise<Object3D> | null = null
    try {
      if (signal?.aborted) throw new RobotReadFailed(url, 'the robot was taken down')
      loading = loadMesh(url, format, material, signal)
      // A loader that does not hear the signal holds nothing up: its file is freed if it comes.
      const loaded = await untilAborted(loading, signal)
      decoded += geometryBytes(loaded)
      if (signal?.aborted || decoded > ROBOT_MESHES_MAX_BYTES) {
        discardMesh(loaded, material)
        if (signal?.aborted) throw new RobotReadFailed(url, 'the robot was taken down')
        throw new RobotAssetRefused(
          url,
          `the robot's meshes come to more than ${megabytes(ROBOT_MESHES_MAX_BYTES)}`,
        )
      }
      return loaded
    } catch (error) {
      if (signal?.aborted)
        loading?.then(
          (late) => discardMesh(late, material),
          () => {},
        )
      throw error
    } finally {
      free()
    }
  }

  for (const name of description.links) {
    const link = new Group()
    link.name = name
    for (const visual of linkVisuals(description, name)) {
      const holder = new Group()
      holder.position.fromArray(visual.origin.xyz)
      // URDF rpy is Rz(yaw) · Ry(pitch) · Rx(roll): three's 'ZYX' order.
      holder.rotation.set(visual.origin.rpy[0], visual.origin.rpy[1], visual.origin.rpy[2], 'ZYX')
      const { geometry } = visual
      if (geometry.kind !== 'mesh') {
        holder.add(new Mesh(primitive(geometry), materialOf(visual.color)))
        link.add(holder)
        continue
      }
      const target = locateRobotMesh(geometry.path, location)
      const format = meshFormat(geometry.path)
      if ('reason' in target || !format) {
        unresolved.push({
          link: name,
          path: geometry.path,
          reason: 'reason' in target ? target.reason : 'its format is not one robots load',
        })
        continue
      }
      holder.scale.fromArray(geometry.scale)
      link.add(holder)
      const material = materialOf(visual.color)
      // A file named by many visuals in the same colour is read and decoded once; the others
      // draw copies that share its geometry.
      const key = `${format} ${target.url} ${material.uuid}`
      const file = files.get(key) ?? { read: readFile(target.url, format, material), taken: false }
      files.set(key, file)
      loads.push(
        (async () => {
          try {
            const loaded = await file.read
            if (signal?.aborted) return
            const drawn = file.taken ? loaded.clone() : loaded
            file.taken = true
            holder.add(drawn)
            onMesh?.(drawn)
          } catch (error) {
            if (signal?.aborted) return
            if (error instanceof RobotAssetRefused)
              unresolved.push({ link: name, path: error.url, reason: error.reason })
            else
              failed.push({
                link: name,
                url: target.url,
                reason:
                  error instanceof RobotReadFailed
                    ? error.reason
                    : error instanceof Error
                      ? error.message
                      : String(error),
              })
          }
        })(),
      )
    }
    root.add(link)
    links[name] = link
  }

  const basis = new Matrix4()
  const axes = [new Vector3(), new Vector3(), new Vector3()] as const
  const pose = (values: Readonly<Record<string, number>>) => {
    for (const [name, frame] of Object.entries(robotLinkFrames(description, values))) {
      const link = links[name]!
      basis
        .makeBasis(
          axes[0].fromArray(frame.axes[0]),
          axes[1].fromArray(frame.axes[1]),
          axes[2].fromArray(frame.axes[2]),
        )
        .setPosition(...frame.position)
        .decompose(link.position, link.quaternion, link.scale)
    }
  }
  pose(jointValues)

  return {
    root,
    links,
    unresolved,
    failed,
    ready: Promise.all(loads).then(() => undefined),
    pose,
  }
}

/** What a loaded file's geometry holds in memory: every attribute and index, once each. */
function geometryBytes(root: Object3D): number {
  const counted = new Set<BufferGeometry>()
  let bytes = 0
  forEachObject(root, (object) => {
    const geometry = (object as Mesh).geometry as BufferGeometry | undefined
    if (!geometry || counted.has(geometry)) return
    counted.add(geometry)
    for (const attribute of Object.values(geometry.attributes))
      bytes +=
        (attribute as { array?: ArrayLike<number> & { byteLength?: number } }).array?.byteLength ??
        0
    bytes += geometry.index?.array.byteLength ?? 0
  })
  return bytes
}

/**
 * How many of a subtree's objects draw something: a mesh with a face, a line with a segment,
 * points with a point, within their draw ranges, an instanced mesh with an instance, each visible.
 * A loaded file that counts none (an empty OBJ, a zero-face STL) leaves its robot nothing to show.
 */
export function drawnParts(root: Object3D): number {
  let count = 0
  // Iterative, and an invisible object hides what it holds.
  const stack: Object3D[] = [root]
  while (stack.length > 0) {
    const object = stack.pop()!
    if (!object.visible) continue
    const drawn = object as Mesh & { isLine?: boolean; isPoints?: boolean; count?: number }
    const geometry = drawn.geometry as BufferGeometry | undefined
    const needs = drawn.isMesh ? 3 : drawn.isLine ? 2 : drawn.isPoints ? 1 : 0
    const noInstance = (drawn as { isInstancedMesh?: boolean }).isInstancedMesh && drawn.count === 0
    if (needs > 0 && geometry && !noInstance) {
      const vertices = geometry.index
        ? geometry.index.count
        : (geometry.getAttribute('position')?.count ?? 0)
      const { start, count: range } = geometry.drawRange
      if (Math.min(range, vertices - start) >= needs) count++
    }
    for (const child of object.children) stack.push(child)
  }
  return count
}

const materialsOf = (object: Object3D) => {
  const { material } = object as Object3D & { material?: Material | Material[] }
  return material ? (Array.isArray(material) ? material : [material]) : []
}

/** Frees a loaded mesh file that is not kept, but never the URDF material it was handed. */
function discardMesh(object: Object3D, handed?: Material) {
  createRobotDisposer().object(object, (drawn) =>
    materialsOf(drawn).filter((owned) => owned !== handed),
  )
}

// What a refused sub-request is answered with: nothing, decoded where it is, never fetched.
const NOTHING = 'data:,'

/**
 * The loading manager a mesh file is parsed under: every file it would pull in (a Collada
 * texture, a glTF buffer or image named by URI) is listed in `refused` and answered with nothing.
 * Only a glTF's own embedded images pass, as the object URLs its loader makes from the bytes
 * already read, until `close` (the parse settled, failed or was abandoned): it revokes them, and
 * one that comes after is revoked and answered with nothing.
 */
function subRequests(embeddedImages: boolean) {
  const refused: string[] = []
  const objectUrls = new Set<string>()
  let closed = false
  const manager = new LoadingManager()
  manager.setURLModifier((requested) => {
    if (embeddedImages && requested.startsWith('blob:')) {
      if (!closed) {
        objectUrls.add(requested)
        return requested
      }
      URL.revokeObjectURL(requested)
      return NOTHING
    }
    refused.push(requested)
    return NOTHING
  })
  return {
    manager,
    refused,
    close() {
      closed = true
      for (const objectUrl of objectUrls) URL.revokeObjectURL(objectUrl)
      objectUrls.clear()
    },
  }
}

/** A glTF buffer or image given by URI (a GLB's own buffer has none), or null. */
function namedByUri(json: {
  buffers?: Array<{ uri?: string }>
  images?: Array<{ uri?: string }>
}): string | null {
  for (const entry of [...(json.buffers ?? []), ...(json.images ?? [])])
    if (typeof entry?.uri === 'string') return entry.uri
  return null
}

/** Drops every texture of an object's materials (Collada textures are never read). */
function withoutTextures(root: Object3D) {
  forEachObject(root, (object) => {
    for (const material of materialsOf(object)) {
      const slots = material as unknown as Record<string, Texture | null>
      for (const [slot, value] of Object.entries(slots))
        if (value?.isTexture) {
          value.dispose()
          slots[slot] = null
          material.needsUpdate = true
        }
    }
  })
}

type Parse = (
  bytes: ArrayBuffer,
  url: string,
  material: Material | undefined,
  signal: AbortSignal | undefined,
) => Promise<Object3D>

/**
 * Three's parser for a mesh format, its loader imported on first use. Each parses bytes already
 * read: no loader is handed a URL.
 */
async function meshParser(format: RobotMeshFormat): Promise<Parse> {
  switch (format) {
    case 'stl': {
      const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js')
      return async (bytes, _url, material) =>
        new Mesh(
          new STLLoader(subRequests(false).manager).parse(bytes),
          material ?? new MeshStandardMaterial(),
        )
    }
    case 'obj': {
      const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js')
      return async (bytes, _url, material) => {
        const group = new OBJLoader(subRequests(false).manager).parse(
          new TextDecoder().decode(bytes),
        )
        if (!material) return group
        // The file's own materials give way to the URDF's; one the loader shared between
        // meshes is freed once, and one a line or points still draws with is kept.
        const replaced = new Set<Material>()
        forEachObject(group, (object) => {
          const mesh = object as Mesh
          if (!mesh.isMesh) return
          for (const own of materialsOf(mesh)) replaced.add(own)
          mesh.material = material
        })
        forEachObject(group, (object) => {
          for (const used of materialsOf(object)) replaced.delete(used)
        })
        for (const own of replaced) own.dispose()
        return group
      }
    }
    case 'dae': {
      const { ColladaLoader } = await import('three/examples/jsm/loaders/ColladaLoader.js')
      return async (bytes, url) => {
        const collada = new ColladaLoader(subRequests(false).manager).parse(
          new TextDecoder().decode(bytes),
          '',
        )
        if (!collada) throw new Error(`${redactRobotUrl(url)} is not a Collada document`)
        const { scene } = collada
        withoutTextures(scene)
        scene.position.set(0, 0, 0)
        scene.quaternion.identity()
        return scene
      }
    }
    case 'gltf': {
      const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
      return async (bytes, _url, _material, signal) => {
        const requests = subRequests(true)
        const { manager, refused } = requests
        signal?.addEventListener('abort', requests.close, { once: true })
        const loader = new GLTFLoader(manager).register((parser) => {
          const uri = namedByUri(parser.json)
          if (uri !== null)
            throw new RobotAssetRefused(
              uri,
              "a glTF's buffers and images are read only from inside its own .glb, and this one names a file",
            )
          return { name: 'pascal_self_contained' }
        })
        const parsed = new Promise<Object3D>((resolve, reject) => {
          try {
            loader.parse(bytes, '', (gltf) => resolve(gltf.scene), reject)
          } catch (error) {
            reject(error)
          }
        }).finally(() => {
          requests.close()
          signal?.removeEventListener('abort', requests.close)
        })
        const scene = await parsed
        if (refused.length > 0) {
          discardMesh(scene)
          throw new RobotAssetRefused(refused[0]!, 'a glTF reads no file but its own')
        }
        return scene
      }
    }
  }
}

/**
 * Loads a mesh file: its bytes read by `readRobotAsset` (the asset policy, the resolver, no
 * redirect, `ROBOT_MESH_MAX_BYTES`), then parsed by three's loader for its format, imported on
 * first use, under a loading manager that fetches nothing (`subRequests`); none of it outlasts
 * `signal`, and what a parse abandoned still makes is freed. STL and OBJ (whose MTL
 * is not read) carry no material of their own and take `material`; Collada keeps its materials
 * without their textures; glTF keeps its own, embedded images included, and must be a
 * self-contained .glb. A Collada scene's up-axis turn is undone, as urdf-loader does: URDF meshes
 * are in their link's frame as authored.
 */
export async function loadRobotMesh(
  url: string,
  format: RobotMeshFormat,
  material?: Material,
  signal?: AbortSignal,
): Promise<Object3D> {
  // The loader is imported even when the read fails, and while it is under way; neither the
  // import nor the parse outlasts `signal`.
  const [parse, bytes] = await untilAborted(
    Promise.allSettled([meshParser(format), readRobotAsset(url, signal)]),
    signal,
  )
  if (bytes.status === 'rejected') throw bytes.reason
  if (parse.status === 'rejected') throw parse.reason
  const parsing = parse.value(bytes.value, url, material, signal)
  // Abandoned mid-parse: what it still makes is freed when it comes.
  parsing.then(
    (late) => {
      if (signal?.aborted) discardMesh(late, material)
    },
    () => {},
  )
  return untilAborted(parsing, signal)
}
