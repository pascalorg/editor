import type { SceneSnapshot } from '../store/history-control'
import { RevisionConflictError, SceneDocument } from './scene-document'
import type { DocumentCommit, DocumentPatch, Revision } from './types'

export type SaveReplicaMessage =
  | { kind: 'reset'; revision: Revision; snapshot: SceneSnapshot }
  | { kind: 'patch'; base: Revision; revision: Revision; patch: DocumentPatch }

export function sameRevision(a: Revision, b: Revision): boolean {
  return a.epoch === b.epoch && a.sequence === b.sequence
}

/** Pure checkpoint encoding. Run on the serializer's snapshot, never on a live store. */
export function serializeSceneSnapshot(snapshot: SceneSnapshot): string {
  return JSON.stringify(snapshot)
}

/** Worker-safe replica: transport only committed patches after the initial checkpoint. */
export class SceneSaveReplica {
  private readonly document = new SceneDocument()
  private revision?: Revision

  receive(message: SaveReplicaMessage): void {
    if (message.kind === 'reset') {
      this.document.load(message.snapshot)
    } else {
      if (!this.revision || !sameRevision(message.base, this.revision))
        throw new RevisionConflictError(message.base, this.revision ?? this.document.revision())
      if (
        message.revision.epoch !== message.base.epoch ||
        message.revision.sequence !== message.base.sequence + 1
      )
        throw new Error('Invalid save replica revision')
      this.document.apply(message.patch, this.document.revision(), {
        origin: 'host',
        history: 'ignore',
      })
    }
    this.revision = message.revision
  }

  checkpoint(): { revision: Revision; json: string } {
    if (!this.revision) throw new Error('Save replica needs an initial snapshot')
    return { revision: this.revision, json: serializeSceneSnapshot(this.document.snapshot()) }
  }
}

/** Constant-size envelope; a worker transport can structured-clone just this commit's writes. */
export function saveReplicaPatch(
  commit: DocumentCommit,
): Extract<SaveReplicaMessage, { kind: 'patch' }> {
  if (commit.kind === 'load') throw new Error('A load requires a save replica reset')
  return { kind: 'patch', base: commit.base, revision: commit.revision, patch: commit.patch }
}
