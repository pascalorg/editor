import { type Mesh, Object3D } from 'three'

function shadowsExperimentEnabled(search: string): boolean {
  try {
    const value = search && new URLSearchParams(search).get('phase5')
    return value === 'shadows' || value === 'both'
  } catch {
    return false
  }
}

type Session = { search: string; enabled: boolean }
const sessions = new WeakMap<Window, Session>()

function activeSession(): Session | undefined {
  if (typeof window === 'undefined') return
  let search = ''
  try {
    search = window.location?.search ?? ''
  } catch {
    // An inaccessible location selects the ordinary path.
  }
  const previous = sessions.get(window)
  if (previous?.search === search) return previous
  const enabled = shadowsExperimentEnabled(search)
  const session = { search, enabled }
  sessions.set(window, session)
  return session
}

export function batchExperimentEnabled() {
  return activeSession()?.enabled === true
}

type DrawState = Pick<Mesh, 'frustumCulled' | 'onAfterRender'>
const ready: Readonly<DrawState> = {
  frustumCulled: true,
  onAfterRender: Object3D.prototype.onAfterRender,
}
type Scheduled = Pick<Mesh, 'geometry' | 'onAfterRender'> & { session: Session }
const uploading = new WeakMap<Mesh, Scheduled>()

/** The source must still submit once, including when outside the view. Linked
 * copies can publish their final draw immediately if this is the only hook. */
export function prepareBatchUpload(mesh: Mesh) {
  const after = mesh.onAfterRender
  const session = activeSession()
  const track =
    session?.enabled && mesh.userData.nodeBatch === true && after === ready.onAfterRender
  mesh.frustumCulled = false
  mesh.onAfterRender = function complete(...args) {
    if (!track || this.onAfterRender === complete) {
      if (track) {
        if (uploading.get(this)?.onAfterRender === complete) uploading.delete(this)
      }
      this.frustumCulled = true
      this.onAfterRender = after
    }
    after.apply(this, args)
  }
  if (track && session) {
    uploading.set(mesh, { geometry: mesh.geometry, onAfterRender: mesh.onAfterRender, session })
  }
}

/** Ignore only the budget's own, still intact, one-draw override. Replacements
 * and arbitrary callbacks must take the normal admission and invalidation path. */
export function linkedDrawState(mesh: Mesh): Readonly<DrawState> {
  if (mesh.frustumCulled || mesh.userData.nodeBatch !== true) return mesh
  const pending = uploading.get(mesh)
  if (
    !pending ||
    pending.onAfterRender !== mesh.onAfterRender ||
    pending.geometry !== mesh.geometry ||
    pending.session !== activeSession()
  )
    return mesh
  return ready
}
