import type { Scene } from 'three'
import type { FrameWorkBudget } from '../engine/stream-contracts'

type FrameOwner = { scene: Scene; readonly frameBudget: FrameWorkBudget | undefined }
type Frame = { startedAt: number; owner?: FrameOwner; previous?: Frame }
let frame: Frame | undefined

export function beginFrameWork(owner?: FrameOwner): void {
  frame = { startedAt: performance.now(), owner, previous: frame }
}

export function endFrameWork(): void {
  frame = frame?.previous
}

/** A lazy producer can join its scene's budget without importing the canvas and compiler. */
export function frameWorkBudget(scene: Scene | undefined) {
  return scene && frame?.owner?.scene === scene ? frame.owner.frameBudget : undefined
}

/** Includes every producer before the caller, with a fallback for standalone consumers. */
export function frameWorkStartedAt(): number {
  return frame?.startedAt ?? performance.now()
}
