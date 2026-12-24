/** Occurrence links within imported BIM metadata. Other strings can be source labels or IDs. */
export const BIM_NODE_REFERENCES = [
  ['host', 'host'],
  ['parts[].host', 'host'],
  ['serves', 'connection'],
  ['deviceRef', 'connection'],
  ['importRoom.zoneId', 'membership'],
  ['ports[].connections[].nodeId', 'connection'],
  ['networks[].nodes[].hostNodeId', 'host'],
  ['networks[].edges[].nodeId', 'connection'],
] as const
