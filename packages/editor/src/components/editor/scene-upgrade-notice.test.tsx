import { expect, test } from 'bun:test'
import { acquireSceneReadOnlyLease, useScene } from '@pascal-app/core'
import { FAMILY_VERSIONS, NewerSceneVersionError } from '@pascal-app/core/scene-migrations'
import { renderToStaticMarkup } from 'react-dom/server'
import { applySceneGraphToEditorChunked } from '../../lib/scene'
import { SceneLoadFailure } from './scene-upgrade-notice'

for (const serialized of [false, true]) {
  test(`non-collaboration newer scene loads show the version notice and stay read-only (serialized=${serialized})`, async () => {
    const release = acquireSceneReadOnlyLease()
    try {
      const graph = {
        nodes: {},
        rootNodeIds: [],
        familyVersions: { wall: FAMILY_VERSIONS.wall + 1 },
      }
      let failure: unknown
      try {
        await applySceneGraphToEditorChunked(serialized ? JSON.stringify(graph) : graph)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(NewerSceneVersionError)
      expect(useScene.getState().readOnly).toBe(true)
      const html = renderToStaticMarkup(<SceneLoadFailure error={failure} onRetry={() => {}} />)
      expect(html).toContain(
        'This project was saved by a newer version of Pascal. Reload later to edit it.',
      )
      expect(html).not.toContain('Check your connection')
    } finally {
      release()
    }
  })
}
