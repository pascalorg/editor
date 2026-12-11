import { z } from 'zod'

export const PortLink = z.object({
  port: z.string().min(1),
  target: z.string().min(1),
  targetPort: z.string().min(1),
  mode: z.enum(['linked', 'free']),
})
export type PortLink = z.infer<typeof PortLink>
export const PortLinks = z.array(PortLink).default([])
