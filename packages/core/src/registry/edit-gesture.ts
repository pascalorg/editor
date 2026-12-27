import type { DocumentReader, DocumentTx, Preview } from '../document/types'
import type { SnapDatum } from '../intent/snap'

/** Alignment and grid snaps carry no datum; structural snaps can author a binding. */
export type SnapResult = {
  point: readonly [number, number, number]
  datum?: SnapDatum
}

export type GestureContext = { document: DocumentReader }
export type GesturePreview = Preview

/** Authored writes belong exclusively to commit; previews are transient, disposable data. */
export type EditGesture<I> = {
  begin(context: GestureContext): void
  preview(input: I, snap: SnapResult | null): GesturePreview
  commit(tx: DocumentTx): void
  cancel(): void
}
