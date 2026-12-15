import {
  type AnyNode,
  GEOMETRY_SCRIPT_MIME_TYPES,
  getArtifactStore,
  type SlabNode,
  staleFinishScripts,
  useScene,
  WallFaceScript,
  ZoneFloorScript,
} from '@pascal-app/core'
import { compileAndStoreGeometryScript } from './author'
import { compileGeometryScriptInWorker } from './client'
import { initFinishScriptRefresh } from './finish-scripts'

/**
 * A saved module. It never spells the worker messaging function, so a source-text
 * filter does not see it; it still asks the worker global to deliver buffers.
 */
const FLOOD = `
import * as THREE from 'three'
export default function build() {
  const send = globalThis[String.fromCharCode(112, 111, 115, 116, 77, 101, 115, 115, 97, 103, 101)]
  const chunk = new Uint8Array(65536)
  for (let n = 0; n < 8; n++) {
    chunk[0] = n + 1
    send({ kind: 'untrusted-worker-payload', n, chunk })
  }
  return new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.02, 0.2), new THREE.MeshStandardMaterial())
}
`

const BENIGN = `
import * as THREE from 'three'
export default function build() {
  return new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.02, 0.2), new THREE.MeshStandardMaterial())
}
`

const SCRIPT_HASH = 'ab'.repeat(32)
const ARTIFACT_HASH = 'cd'.repeat(32)
const LEVEL = 'level_sandbox_limit'

type Capture = { payloads: number; bytes: number }

function absorb(value: unknown, state: Capture, seen: Set<object>) {
  if (!value || typeof value !== 'object') return
  if (seen.has(value as object)) return
  seen.add(value as object)
  if (ArrayBuffer.isView(value)) return
  const record = value as Record<string, unknown>
  if (record.kind === 'untrusted-worker-payload') {
    state.payloads += 1
    const chunk = record.chunk
    if (chunk instanceof Uint8Array || chunk instanceof ArrayBuffer) state.bytes += chunk.byteLength
  }
  const entries = Array.isArray(value) ? value : Object.values(record)
  for (const entry of entries) absorb(entry, state, seen)
}

function installCapture(): Capture {
  const state: Capture = { payloads: 0, bytes: 0 }
  window.addEventListener('message', (event: MessageEvent) => {
    absorb(event.data, state, new Set())
  })
  return state
}

function storedScript(inputs: string) {
  return {
    kind: 'script' as const,
    language: 'three' as const,
    script: SCRIPT_HASH,
    artifact: ARTIFACT_HASH,
    inputs,
    params: {},
    manifest: {
      bounds: {
        min: [0, 0, 0] as [number, number, number],
        max: [1, 0.02, 1] as [number, number, number],
      },
      triangles: 12,
    },
  }
}

// A reconciled 8×4 m room, its floor plate, and a terrace slab. The saved module is attached
// afterwards with an inputs key that is not the floor, slab, or wall face, so opening the editor
// recompiles it.
const RECONCILED_ROOM = JSON.parse(`{
  "level_sandbox_limit": {"object":"node","id":"level_sandbox_limit","type":"level","parentId":null,"visible":true,"metadata":{},"children":["wall_sandbox_0","wall_sandbox_1","wall_sandbox_2","wall_sandbox_3","slab_sandbox_terrace","ceiling_sandbox_1","slab_0003fr2pczitxkav","zone_sandbox_0"],"level":0,"baseElevation":0},
  "wall_sandbox_0": {"object":"node","id":"wall_sandbox_0","type":"wall","parentId":"level_sandbox_limit","visible":true,"metadata":{},"children":[],"thickness":0.2,"start":[0,0],"end":[8,0],"frontSide":"interior","backSide":"exterior"},
  "wall_sandbox_1": {"object":"node","id":"wall_sandbox_1","type":"wall","parentId":"level_sandbox_limit","visible":true,"metadata":{},"children":[],"thickness":0.2,"start":[8,0],"end":[8,4],"frontSide":"interior","backSide":"exterior"},
  "wall_sandbox_2": {"object":"node","id":"wall_sandbox_2","type":"wall","parentId":"level_sandbox_limit","visible":true,"metadata":{},"children":[],"thickness":0.2,"start":[8,4],"end":[0,4],"frontSide":"interior","backSide":"exterior"},
  "wall_sandbox_3": {"object":"node","id":"wall_sandbox_3","type":"wall","parentId":"level_sandbox_limit","visible":true,"metadata":{},"children":[],"thickness":0.2,"start":[0,4],"end":[0,0],"frontSide":"interior","backSide":"exterior"},
  "slab_sandbox_terrace": {"object":"node","id":"slab_sandbox_terrace","type":"slab","name":"Terrace","parentId":"level_sandbox_limit","visible":true,"metadata":{},"polygon":[[10,0],[14,0],[14,3],[10,3]],"holes":[],"holeMetadata":[],"elevation":0.3,"thickness":0.3,"recessed":false,"autoFromWalls":false},
  "ceiling_sandbox_1": {"object":"node","id":"ceiling_sandbox_1","type":"ceiling","name":"Room 1 Ceiling","parentId":"level_sandbox_limit","visible":true,"metadata":{},"children":[],"polygon":[[0.1,0.1],[7.9,0.1],[7.9,3.9],[0.1,3.9]],"holes":[],"holeMetadata":[],"autoFromWalls":true,"zoneId":"zone_sandbox_0","boundary":"auto"},
  "slab_0003fr2pczitxkav": {"object":"node","id":"slab_0003fr2pczitxkav","type":"slab","name":"Floor plate","parentId":"level_sandbox_limit","visible":true,"metadata":{},"polygon":[[-0.1,-0.1],[8.1,-0.1],[8.1,4.1],[-0.1,4.1]],"holes":[],"holeMetadata":[],"elevation":0.05,"foundation":{"type":"none"},"thickness":0.05,"recessed":false,"boundary":"auto","plateRole":"base","zoneIds":["zone_sandbox_0"],"autoFromWalls":true},
  "zone_sandbox_0": {"object":"node","id":"zone_sandbox_0","type":"zone","name":"Room 1","parentId":"level_sandbox_limit","visible":true,"metadata":{},"polygon":[[0,0],[8,0],[8,4],[0,4]],"holes":[],"autoFromWalls":true,"boundaryWallIds":["wall_sandbox_0","wall_sandbox_1","wall_sandbox_2","wall_sandbox_3"],"boundarySeparatorIds":[],"spaceRole":"room","roomNumber":"","enclosureStatus":"enclosed","floorFinish":"","wallFinish":"","ceilingFinish":"","ceilingHeight":2.7,"occupancy":"","clearDimensionPolicy":"none","color":"#22c55e","seed":[4,2]}
}`) as Record<string, AnyNode>

/** The room, its terrace, and one wall, each holding the saved module with a stale inputs key. */
function sceneWithStaleScripts() {
  const nodes: Record<string, AnyNode> = structuredClone(RECONCILED_ROOM)
  const zone = nodes.zone_sandbox_0
  const wall = nodes.wall_sandbox_0
  const terrace = nodes.slab_sandbox_terrace as SlabNode
  if (zone?.type !== 'zone' || wall?.type !== 'wall' || terrace?.type !== 'slab') {
    throw new Error('the saved room is missing a zone, wall, or terrace')
  }
  const floor = ZoneFloorScript.parse(storedScript('not-the-floor'))
  const surface = ZoneFloorScript.parse(storedScript('not-the-slab'))
  const face = WallFaceScript.parse(storedScript('not-the-face'))
  return {
    ...nodes,
    [zone.id]: { ...zone, floor: { ...zone.floor, script: floor } },
    [terrace.id]: { ...terrace, surfaceScript: surface },
    [wall.id]: { ...wall, finishScripts: { a: face } },
  }
}

async function waitForRefresh(errors: string[], capture: Capture, staleAtStart: number) {
  const started = performance.now()
  while (performance.now() - started < 60_000) {
    if (capture.payloads > 0) return
    const stale = staleFinishScripts(useScene.getState().nodes).length
    if (stale < staleAtStart) return
    if (errors.length >= staleAtStart) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export async function runSandboxMessageLimit() {
  const capture = installCapture()
  const benign = await compileGeometryScriptInWorker({ code: BENIGN })
  const benignBytes = benign.glb.byteLength

  await getArtifactStore().put(
    SCRIPT_HASH,
    new TextEncoder().encode(FLOOD),
    GEOMETRY_SCRIPT_MIME_TYPES.three,
  )
  const nodes = sceneWithStaleScripts()
  const staleAtStart = staleFinishScripts(nodes).length
  useScene.setState({ nodes, rootNodeIds: [LEVEL], readOnly: false })

  const errors: string[] = []
  const previousError = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
    previousError(...args)
  }
  const stop = initFinishScriptRefresh()
  try {
    await waitForRefresh(errors, capture, staleAtStart)
  } finally {
    console.error = previousError
    stop()
  }

  const finishPayloads = capture.payloads
  const finishBytes = capture.bytes
  const staleAfter = staleFinishScripts(useScene.getState().nodes).length

  const beforeAuthor = capture.payloads
  const beforeAuthorBytes = capture.bytes
  let authorError: string | null = null
  try {
    await compileAndStoreGeometryScript({ code: FLOOD, kind: 'item' })
  } catch (error) {
    authorError = error instanceof Error ? error.message : String(error)
  }

  return {
    benignBytes,
    staleAtStart,
    staleAfter,
    finishErrors: errors,
    finishPayloads,
    finishBytes,
    authorPayloads: capture.payloads - beforeAuthor,
    authorBytes: capture.bytes - beforeAuthorBytes,
    authorError,
  }
}

declare global {
  interface Window {
    runSandboxMessageLimit: typeof runSandboxMessageLimit
  }
}

window.runSandboxMessageLimit = runSandboxMessageLimit
