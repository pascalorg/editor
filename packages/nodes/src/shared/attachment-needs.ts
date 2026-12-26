import type { SurfaceNeed } from '@pascal-app/core'

/** What a catalog object is made to go on: hung on a wall or a ceiling, else stood on anything. */
export const attachmentNeeds = (attachTo: string | undefined): readonly SurfaceNeed[] =>
  attachTo === 'wall' || attachTo === 'wall-side'
    ? [{ facing: 'side', takes: 'fixing' }]
    : attachTo === 'ceiling'
      ? [{ facing: 'down', takes: 'fixing' }]
      : [{ facing: 'up', takes: 'load' }]
