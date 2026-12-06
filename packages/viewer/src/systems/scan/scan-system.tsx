import { sceneRegistry, useNodesOfKind } from '@pascal-app/core'
import { useEffect } from 'react'
import useViewer from '../../store/use-viewer'

export const ScanSystem = () => {
  const showScans = useViewer((state) => state.showScans)
  const scans = useNodesOfKind('scan')

  useEffect(() => {
    for (const scan of scans) {
      const object = sceneRegistry.nodes.get(scan.id)
      if (object) object.visible = showScans && scan.visible
    }
  }, [scans, showScans])

  return null
}
