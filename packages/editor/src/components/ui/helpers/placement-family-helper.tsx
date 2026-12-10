import {type AnyNode, type AnyNodeDefinition,type ToolHint,usePascalI18n,placementChoiceIndex} from '@pascal-app/core'
import { isFreeRotatable, ownsRotationKey } from '../../../lib/node-rotation'
import {toolHintDescriptor} from '../../../i18n/node-messages'
import usePlacementPreview from '../../../store/use-placement-preview'
import {RegisteredToolHelper} from './registered-tool-helper'

/** The same shortcut chips serve every definition using a placement family. */
export function PlacementFamilyHelper({definition,moving}:{definition:AnyNodeDefinition;moving:boolean}) {
 const i18n=usePascalI18n()
 const family=definition.placement!
 const drawing = family.family === 'draw-area' || family.family === 'draw-along-path'
 const current = (): AnyNode => (usePlacementPreview.getState().node ?? definition.schema.parse({ ...definition.defaults(), type: definition.kind })) as AnyNode
 const visible = (value: () => boolean) => ({ subscribe: usePlacementPreview.subscribe, value })
 const hints:ToolHint[]=[
  {key:'Alt',label:i18n._({id:'editor.toolHint.freePlace.1s1uusw',message:'Free place'})},
  ...(family.family === 'draw-along-path' && family.options.vertical ? [{key:'V', label:i18n._({id:'editor.toolHint.goVertical.1ws7osz',message:'Go vertical'})}] : []),
  ...(drawing ? [
    {key:'Enter',label:i18n._({id:'editor.helpers.helperManager.finish',message:'Finish'})},
    {key:'Backspace',label:i18n._({id:'editor.helpers.helperManager.removeLastPoint',message:'Remove last point'})},
    {key:'Tab',label:i18n._({id:'editor.helpers.placementFamily.nextRay',message:'Next 15° ray'})},
    {key:'Esc',label:i18n._({id:'editor.helpers.placementFamily.cancelDraft',message:'Clear draft / exit'})},
  ] : [
    {key:'R', label:i18n._({id:'editor.toolHint.flipSide.172xku9',message:'Flip side'}), visible:visible(() => ownsRotationKey(current()) && definition.keyboardActions?.r?.verb === 'flip')},
    {key:'R / T', label:i18n._({id:'editor.helpers.placementFamily.openClose',message:'Open / close'}), visible:visible(() => moving && ownsRotationKey(current()) && definition.keyboardActions?.r?.verb === 'open')},
    {key:'R / T', label:i18n._({id:'editor.helpers.itemHelper.rotate',message:'Rotate'}), visible:visible(() => isFreeRotatable(current()))},
  ]),
  ...(family.choices??[]).map(choice=>({
    key:choice.key,
    label:choice.key==='O' ? i18n._({id:'editor.toolHint.type.1m2zofh',message:'Type'}) : i18n._({id:'editor.toolHint.style.nf3vcm',message:'Style'}),
    visible:{subscribe:usePlacementPreview.subscribe,value:()=>Object.entries(choice.when??{}).every(([field,value])=> ((usePlacementPreview.getState().node??definition.defaults()) as Record<string,unknown>)[field]===value)},
    chip:{subscribe:usePlacementPreview.subscribe,value:()=>String(placementChoiceIndex(choice,(usePlacementPreview.getState().node??definition.defaults()))),labels:Object.fromEntries((choice.labels??[]).map((label,index)=>[String(index),i18n._(toolHintDescriptor(label))])),cycle:()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:choice.key.toLowerCase()}))},
  })),
 ]
 return <RegisteredToolHelper hints={hints} continuationContext={moving ? null : 'point'}/>
}
