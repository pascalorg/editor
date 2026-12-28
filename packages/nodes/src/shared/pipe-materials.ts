import type { MessageDescriptor } from '@pascal-app/core'

export const PIPE_MATERIALS = ['pvc', 'abs', 'cast-iron'] as const

/** Trade names, which do not read right spelled from their ids. */
export const PIPE_MATERIAL_LABELS: Readonly<
  Record<(typeof PIPE_MATERIALS)[number], MessageDescriptor>
> = {
  pvc: /* i18n */ { id: 'node.pipe.material.pvc', message: 'PVC' },
  abs: /* i18n */ { id: 'node.pipe.material.abs', message: 'ABS' },
  'cast-iron': /* i18n */ { id: 'node.pipe.material.castIron', message: 'Cast iron' },
}
