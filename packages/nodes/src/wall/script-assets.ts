import { artifactUrl, type GeometryScriptSource } from '@pascal-app/core'
import {
  configureKtx2Support,
  getViewerConfig,
  resolveCdnUrl,
  type WallCompilerHooks,
} from '@pascal-app/viewer'
import { useLoader } from '@react-three/fiber'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { ItemGLTFLoader } from '../item/model-loader'

let draco: DRACOLoader | undefined
/** Share the item loader's Suspense cache, including retries after an interrupted request. */
export function readScriptAsset(
  source: GeometryScriptSource,
  renderer: unknown,
): ReturnType<WallCompilerHooks['readScriptAsset']> {
  const url = resolveCdnUrl(artifactUrl(source.artifact))
  if (!url) throw new Error('Missing script artifact')
  const read = useLoader
  try {
    return read(ItemGLTFLoader, url, (loader) => {
      configureKtx2Support(loader, renderer)
      draco ??= new DRACOLoader(loader.manager).setDecoderPath(getViewerConfig().decoders.dracoPath)
      loader.setDRACOLoader(draco)
    })
  } catch (pending) {
    if (!(pending instanceof Promise)) throw pending
    return pending.then(() => readScriptAsset(source, renderer))
  }
}
