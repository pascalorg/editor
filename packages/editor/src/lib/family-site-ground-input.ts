import { type GridEvent, resolveSiteGround, type SiteNode, useScene } from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import type { RootStore } from '@react-three/fiber'
import useEditor from '../store/use-editor'
import { visibleScene } from '../store/view-layout'
import { clearGroundGridCursor } from './site-ground-grid'
import {
  installSiteGroundInput,
  type SiteGround,
  type SiteGroundPointerEvent,
} from './site-pointer-ground'

/** Adapt the canvas ray to either family's controller without touching its event plane. */
export function installFamilySiteGroundInput({
  store,
  siteId,
  onMove,
  onClick,
  onDoubleClick,
  onLeave,
}: {
  store: RootStore
  siteId: string
  onMove: (event: GridEvent, ground: SiteGround) => void
  onClick: (event: GridEvent, ground: SiteGround) => void
  onDoubleClick?: () => void
  onLeave: () => void
}): () => void {
  const { gl } = store.getState()
  let space = false
  const frame = () => ({
    site: useScene.document.get(siteId) as SiteNode | null,
    ground: resolveSiteGround(siteId, useScene.getState().nodes),
  })
  const leave = () => {
    clearGroundGridCursor()
    onLeave()
  }
  const eventAt = (
    point: [number, number],
    nativeEvent: SiteGroundPointerEvent,
    ground: SiteGround,
  ): GridEvent => {
    const position: [number, number, number] = [point[0], ground.heightAt(...point), point[1]]
    return { position, localPosition: position, nativeEvent: nativeEvent as never }
  }
  const down = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target)) return
    if (event.code === 'Space') space = true
    if (space || event.ctrlKey || event.metaKey || event.shiftKey) leave()
  }
  const up = (event: KeyboardEvent) => {
    if (event.code === 'Space') space = false
  }
  const blur = () => {
    space = false
    leave()
  }
  const uninstall = installSiteGroundInput({
    canvas: gl.domElement,
    camera: () => store.getState().camera,
    frame,
    owns: (event) =>
      visibleScene(useEditor.getState()) !== '2d' &&
      !space &&
      !isTypingTarget(event.target) &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !((event.buttons ?? 0) & 6) &&
      !useViewer.getState().cameraDragging,
    onMove: (point, event, ground) => onMove(eventAt(point, event, ground), ground),
    onClick: (point, event, ground) => onClick(eventAt(point, event, ground), ground),
    onDoubleClick,
    onLeave: leave,
  })
  const stopView = useEditor.subscribe((state, before) => {
    if (visibleScene(state) !== visibleScene(before)) leave()
  })
  const stopCamera = useViewer.subscribe((state, before) => {
    if (state.cameraDragging && !before.cameraDragging) leave()
  })
  window.addEventListener('keydown', down, true)
  window.addEventListener('keyup', up, true)
  window.addEventListener('blur', blur)
  return () => {
    uninstall()
    stopView()
    stopCamera()
    window.removeEventListener('keydown', down, true)
    window.removeEventListener('keyup', up, true)
    window.removeEventListener('blur', blur)
    clearGroundGridCursor()
  }
}

/** Follow the selected hierarchy, or the only Site when no floor is selected. */
export function siteGroundParent(parentId: string): string | null {
  const sites = useScene.document.byKind('site')
  let parent = useScene.document.get(parentId)
  while (parent?.parentId) parent = useScene.document.get(parent.parentId)
  return (
    sites.find((site) => site.id === parent?.id)?.id ?? (sites.length === 1 ? sites[0]!.id : null)
  )
}
