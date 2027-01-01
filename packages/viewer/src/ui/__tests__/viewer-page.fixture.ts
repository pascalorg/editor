import { listenToWalkthroughPage } from '../../components/viewer/live-walkthrough-controller'
import { FrameScheduler } from '../../engine/frame-scheduler'

/** Hears the page as a mounted viewer does: its engine the keys, its walkthrough the pointer lock. */
export function listenAsViewer() {
  const scheduler = new FrameScheduler({
    mode: 'on-demand',
    inputTarget: null,
    maxFps: 60,
    paused: false,
    externalLoop: false,
    disableDraw: false,
    bridgeGlobalDemand: false,
    publishGlobalDiagnostics: false,
    now: () => 0,
    onTick() {},
  })
  scheduler.start()
  const stopPage = listenToWalkthroughPage()
  return () => {
    stopPage()
    scheduler.dispose()
  }
}
