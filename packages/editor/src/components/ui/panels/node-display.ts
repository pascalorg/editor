import { type AnyNode, itemThumbnailUrl, nodeRegistry, type PascalI18n, scriptImages } from '@pascal-app/core'
import { displayRoomName } from '@pascal-app/viewer/ui'
import { nodeLabelDescriptor } from '../../../i18n/node-messages'

export type NodeDisplay = {
  icon: string
  label: string
}

const NO_ICON = '/icons/select.webp'

/** A kind's own label and picture, as its definition gives them. */
export function getTypeDisplay(type: string, i18n: PascalI18n): NodeDisplay {
  const presentation = nodeRegistry.get(type)?.presentation
  const icon = presentation?.icon
  return {
    icon: icon?.kind === 'url' ? icon.src : NO_ICON,
    label: presentation ? i18n._(nodeLabelDescriptor(type, presentation.label)) : type,
  }
}

export function getNodeDisplay(node: AnyNode | null | undefined, i18n: PascalI18n): NodeDisplay {
  if (!node)
    return {
      icon: NO_ICON,
      label: i18n._({ id: 'editor.nodeDisplay.selection', message: 'Selection' }),
    }
  const fallback = getTypeDisplay(node.type, i18n)
  const scripted = scriptImages(node)?.thumbnail
  // Item nodes carry an asset with its own thumbnail/name
  if (node.type === 'item') {
    return {
      icon: itemThumbnailUrl(node),
      label: node.name || node.asset?.name || fallback.label,
    }
  }
  if (node.type === 'zone' && node.spaceRole === 'room') {
    return {
      icon: '/icons/kitchen.webp',
      label:
        (node.name && displayRoomName(node.name, i18n)) ||
        i18n._({ id: 'editor.nodeDisplay.room', message: 'Room' }),
    }
  }
  return {
    icon: scripted ?? fallback.icon,
    label: node.name || fallback.label,
  }
}
