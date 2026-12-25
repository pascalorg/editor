import { DIVIDED, surfaceOwnerPlans } from './surface-owner-plans.test-support'

/** Openings in rooms divided while they stand open. */
surfaceOwnerPlans([
  'open',
  'place',
  'open',
  ...DIVIDED.slice(7),
  'open',
  'move off',
  'divide an open room',
])
