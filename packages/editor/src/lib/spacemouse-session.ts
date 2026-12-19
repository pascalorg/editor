// Talks to the 3Dconnexion driver, which keeps the SpaceMouse to itself and
// offers it to web pages through a service on this computer (WAMP v1 over a
// WebSocket). The driver asks for the camera when the cap starts to move, then
// writes the camera back as the cap moves it.

import { type Box3, Matrix4, Vector3 } from 'three'
import { type SpaceMouseMotion, spaceMouseMotion } from './spacemouse-motion'

export type SpaceMouseViewState = {
  /** A plan pans and zooms but does not turn. */
  kind: 'perspective' | 'orthographic' | 'plan'
  /** Camera to world. */
  camera: Matrix4
  /** From the camera to the point it orbits. */
  distance: number
  /** Visible width at the target, in world units. */
  viewWidth: number
  /** Width over height. */
  aspect: number
  /** What the Fit button frames; null when nothing is drawn. */
  bounds: () => Box3 | null
}

export type SpaceMouseView = {
  /** Null while there is no view to move. */
  read: () => SpaceMouseViewState | null
  begin: () => void
  move: (motion: SpaceMouseMotion) => void
  end: () => void
}

export type SpaceMouseStatus = 'connecting' | 'connected' | 'unavailable'

// The service answers only on this loopback address, which its certificate names.
const SERVICE_HOST = '127.51.68.120'
const SERVICE_INFO_URL = `https://${SERVICE_HOST}:8181/3dconnexion/nlproxy`
const CLIENT_VERSION = '0.8.1'
const PLAN_EYE_DEPTH = 1000
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

// WAMP v1 message types.
const WELCOME = 0
const PREFIX = 1
const CALL = 2
const CALL_RESULT = 3
const CALL_ERROR = 4
const SUBSCRIBE = 5
const EVENT = 8

const toRows = (matrix: Matrix4) => matrix.clone().transpose().toArray()

const fromRows = (rows: unknown) =>
  Array.isArray(rows) && rows.length === 16 && rows.every(Number.isFinite)
    ? new Matrix4().fromArray(rows).transpose()
    : null

const targetOf = (state: SpaceMouseViewState) =>
  new Vector3(0, 0, -state.distance).applyMatrix4(state.camera)

function readProperty(state: SpaceMouseViewState, property: string): unknown {
  const halfWidth = state.viewWidth / 2
  const halfHeight = halfWidth / state.aspect
  switch (property) {
    case 'coordinateSystem':
    case 'views.front':
      return IDENTITY
    case 'model.unitsToMeters':
      return 1
    case 'selection.empty':
      return true
    case 'view.perspective':
      return state.kind === 'perspective'
    case 'view.rotatable':
      return state.kind !== 'plan'
    case 'view.affine':
      return toRows(state.camera)
    case 'view.extents':
      return [-halfWidth, -halfHeight, -PLAN_EYE_DEPTH, halfWidth, halfHeight, PLAN_EYE_DEPTH]
    case 'view.frustum': {
      const near = 0.1
      const scale = near / state.distance
      return [
        -halfWidth * scale,
        halfWidth * scale,
        -halfHeight * scale,
        halfHeight * scale,
        near,
        1000,
      ]
    }
    // What the cap turns the view about: the same point a mouse orbit does.
    case 'view.target':
    case 'hit.lookat':
      return targetOf(state).toArray()
    case 'model.extents': {
      const bounds = state.bounds()
      if (bounds) return [...bounds.min.toArray(), ...bounds.max.toArray()]
      const target = targetOf(state)
      return [
        ...target.clone().subScalar(halfWidth).toArray(),
        ...target.addScalar(halfWidth).toArray(),
      ]
    }
    default:
      return undefined
  }
}

/** Opens a session that moves `view`; returns what closes it. */
export function openSpaceMouseSession(
  view: SpaceMouseView,
  onStatus: (status: SpaceMouseStatus) => void,
): () => void {
  let closed = false
  let connecting = false
  let socket: WebSocket | null = null
  let controller: string | null = null
  let moving = false
  let previousCamera: Matrix4 | null = null
  let previousWidth: number | null = null
  let callCount = 0
  const replies = new Map<string, (result: unknown) => void>()

  const send = (message: unknown[]) => socket?.send(JSON.stringify(message))
  const call = (procedure: string, ...args: unknown[]) =>
    new Promise<unknown>((resolve) => {
      callCount += 1
      const id = `pascal-${callCount}`
      replies.set(id, resolve)
      send([CALL, id, `3dx_rpc:${procedure}`, ...args])
    })

  const setMoving = (value: boolean) => {
    if (moving === value) return
    moving = value
    if (value) view.begin()
    else view.end()
  }

  // The driver sends the cap to whichever program claims it, so only a page in
  // front may.
  const claimFocus = () => {
    if (!controller) return
    void call('update', controller, { focus: document.hasFocus() })
  }

  const answer = (id: string, property: string) => {
    const state = view.read()
    const value = state ? readProperty(state, property) : undefined
    if (value === undefined) {
      send([CALL_ERROR, id, 'self:read#generic', `${property} unknown property`])
      return
    }
    if (state && property === 'view.affine') previousCamera = state.camera.clone()
    if (state && property === 'view.extents') previousWidth = state.viewWidth
    send([CALL_RESULT, id, value])
  }

  const accept = (property: string, value: unknown) => {
    if (property === 'motion') {
      setMoving(value === true)
    } else if (property === 'view.affine') {
      const next = fromRows(value)
      const state = view.read()
      if (next && state && previousCamera) {
        view.move(spaceMouseMotion(state.camera, state.distance, previousCamera, next))
      }
      previousCamera = next ?? previousCamera
    } else if (property === 'view.extents' && Array.isArray(value)) {
      const width = value[3] - value[0]
      if (!(Number.isFinite(width) && width > 0)) return
      if (previousWidth) {
        view.move({
          right: 0,
          up: 0,
          azimuth: 0,
          polar: 0,
          forward: 0,
          widthFactor: width / previousWidth,
        })
      }
      previousWidth = width
    }
  }

  const register = async () => {
    send([PREFIX, '3dx_rpc', `wss://${SERVICE_HOST}/3dconnexion#`])
    send([PREFIX, '3dconnexion', `wss://${SERVICE_HOST}/3dconnexion/`])
    const mouse = (await call('create', '3dconnexion:3dmouse', CLIENT_VERSION)) as {
      connexion: string
    }
    const { instance } = (await call('create', '3dconnexion:3dcontroller', mouse.connexion, {
      version: 0,
      name: 'Pascal Editor',
      rowMajorOrder: true,
    })) as { instance: number }
    const topic = `3dconnexion:3dcontroller/${instance}`
    send([SUBSCRIBE, topic])
    controller = topic
    await call('update', topic, { frame: { timingSource: 0 } })
    claimFocus()
    onStatus('connected')
  }

  const receive = (message: unknown[]) => {
    const [type, id, payload] = message
    if (type === WELCOME) {
      void register()
    } else if (type === CALL_RESULT) {
      replies.get(id as string)?.(payload)
      replies.delete(id as string)
    } else if (type === CALL_ERROR) {
      // A refused call leaves no usable session.
      socket?.close()
    } else if (type === EVENT && Array.isArray(payload) && payload[0] === CALL) {
      const [, requestId, verb, , property, value] = payload
      if (verb === 'self:read') {
        answer(requestId, property)
      } else {
        accept(property, value)
        send([CALL_RESULT, requestId, null])
      }
    }
  }

  const drop = () => {
    socket = null
    controller = null
    previousCamera = null
    previousWidth = null
    replies.clear()
    setMoving(false)
  }

  const connect = async () => {
    if (closed || connecting || socket) return
    connecting = true
    onStatus('connecting')
    try {
      const response = await fetch(SERVICE_INFO_URL)
      const { port } = (await response.json()) as { port: number }
      if (closed) return
      const opened = new WebSocket(`wss://${SERVICE_HOST}:${port}`, 'wamp')
      socket = opened
      opened.onmessage = (event) => receive(JSON.parse(event.data))
      opened.onclose = () => {
        if (socket !== opened) return
        drop()
        onStatus('unavailable')
      }
    } catch {
      if (!closed) onStatus('unavailable')
    } finally {
      connecting = false
    }
  }

  // Coming back to the page is also when a driver started meanwhile is found.
  const onFocus = () => {
    claimFocus()
    void connect()
  }
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', claimFocus)
  void connect()

  return () => {
    closed = true
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('blur', claimFocus)
    const open = socket
    drop()
    open?.close()
  }
}
