export class SceneUpgradeError extends Error {
  constructor(
    readonly nodeId: string,
    readonly family: string,
    cause: unknown,
  ) {
    super(
      `Cannot upgrade ${family} node ${nodeId}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = 'SceneUpgradeError'
  }
}

export const strictSceneUpgrades = () => process.env.NODE_ENV !== 'production'

export class NewerSceneVersionError extends Error {
  readonly code = 'newer_scene_version'
  constructor() {
    super('This project was saved by a newer version of Pascal. Reload later to edit it.')
    this.name = 'NewerSceneVersionError'
  }
}
