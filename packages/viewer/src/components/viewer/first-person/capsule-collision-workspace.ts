import * as THREE from 'three'
import { ExtendedTriangle } from 'three-mesh-bvh'

interface BackSideCandidate {
  capPt: THREE.Vector3
  triPt: THREE.Vector3
  faceNormal: THREE.Vector3
  diff: THREE.Vector3
  dist: number
  /** 0 = shallow back-side penetration; 1 = crossed back -> front; 2 = crossed front -> back */
  crossKind: 0 | 1 | 2
  triIndex: number
}

interface ContainmentClusterHit {
  sign: 1 | -1
  dot: number
  normal: THREE.Vector3
  hit: THREE.Intersection
}

interface ShallowCandidate {
  normal: THREE.Vector3
  depth: number
  isEdgeContact: boolean
  faceNormal: THREE.Vector3
  triPt: THREE.Vector3
}

interface ActiveShallowCandidate {
  normal: THREE.Vector3
  depth: number
  preExistingDepth: number
  preExistingExcess: number
}

interface InteriorPlane {
  normal: THREE.Vector3
  triPt: THREE.Vector3
}

export interface CapsuleCollisionWorkspace {
  prevPos: THREE.Vector3
  prevWorldSeg: THREE.Line3
  currWorldSeg: THREE.Line3
  localSeg: THREE.Line3
  localRay: THREE.Ray
  localBbox: THREE.Box3
  meshLocalBbox: THREE.Box3
  invMatrix: THREE.Matrix4
  probeInvMatrix: THREE.Matrix4
  localRadiusExtent: THREE.Vector3
  worldTri: ExtendedTriangle
  triPt: THREE.Vector3
  capPt: THREE.Vector3
  prevCapPt: THREE.Vector3
  segDir: THREE.Vector3
  tempVec: THREE.Vector3
  diff: THREE.Vector3
  faceNormal: THREE.Vector3
  contactNormal: THREE.Vector3
  bestNormal: THREE.Vector3
  bestCrossNormal: THREE.Vector3
  bestEmbeddedNormal: THREE.Vector3
  bestShallowNormal: THREE.Vector3
  worldCross: THREE.Vector3
  worldClosestToCross: THREE.Vector3
  localPoint: THREE.Vector3
  worldDir: THREE.Vector3
  lastProbedCapPt: THREE.Vector3
  closestTriPt: THREE.Vector3
  closestTriNormal: THREE.Vector3
  closestTestPt: THREE.Vector3
  closestFaceNormal: THREE.Vector3
  probePoint: THREE.Vector3
  candPos: THREE.Vector3
  bestClearOffset: THREE.Vector3
  pinchProbePos: THREE.Vector3
  wedgeOffset: THREE.Vector3
  wedgeCandPos: THREE.Vector3
  bisectTarget: THREE.Vector3
  bisectMid: THREE.Vector3
  probeWorldSeg: THREE.Line3
  probeLocalSeg: THREE.Line3
  probeLocalBbox: THREE.Box3
  probeRadiusExtent: THREE.Vector3
  probeWorldTri: ExtendedTriangle
  probeTriPt: THREE.Vector3
  probeCapPt: THREE.Vector3
  probeFaceNormal: THREE.Vector3
  probeDeepestTriPt: THREE.Vector3
  probeDeepestCapPt: THREE.Vector3
  probeDeepestFaceNormal: THREE.Vector3
  embeddedComponents: Set<number>
  embeddedCandidates: Array<{ normal: THREE.Vector3; depth: number }>
  deepExitPoints: THREE.Vector3[]
  deepExitNormals: THREE.Vector3[]
  passiveNormals: THREE.Vector3[]
  clusterHits: ContainmentClusterHit[]
  backSideCandidates: BackSideCandidate[]
  shallowCandidates: ShallowCandidate[]
  activeShallowCandidates: ActiveShallowCandidate[]
  pinchCheckNormals: THREE.Vector3[]
  substepPushedNormals: THREE.Vector3[]
  interiorPlanes: InteriorPlane[]
}

const CONTAINMENT_PROBE_COUNT = 6
const MAX_PASSIVE_NORMALS = 8
const MAX_PINCH_CHECK_NORMALS = 4
const MAX_SUBSTEP_PUSHED_NORMALS = 8

/** Allocates reusable scratch math objects for per-frame capsule collision stepping. */
export function createCapsuleCollisionWorkspace(): CapsuleCollisionWorkspace {
  return {
    prevPos: new THREE.Vector3(),
    prevWorldSeg: new THREE.Line3(),
    currWorldSeg: new THREE.Line3(),
    localSeg: new THREE.Line3(),
    localRay: new THREE.Ray(),
    localBbox: new THREE.Box3(),
    meshLocalBbox: new THREE.Box3(),
    invMatrix: new THREE.Matrix4(),
    probeInvMatrix: new THREE.Matrix4(),
    localRadiusExtent: new THREE.Vector3(),
    worldTri: new ExtendedTriangle(),
    triPt: new THREE.Vector3(),
    capPt: new THREE.Vector3(),
    prevCapPt: new THREE.Vector3(),
    segDir: new THREE.Vector3(),
    tempVec: new THREE.Vector3(),
    diff: new THREE.Vector3(),
    faceNormal: new THREE.Vector3(),
    contactNormal: new THREE.Vector3(),
    bestNormal: new THREE.Vector3(),
    bestCrossNormal: new THREE.Vector3(),
    bestEmbeddedNormal: new THREE.Vector3(),
    bestShallowNormal: new THREE.Vector3(),
    worldCross: new THREE.Vector3(),
    worldClosestToCross: new THREE.Vector3(),
    localPoint: new THREE.Vector3(),
    worldDir: new THREE.Vector3(),
    lastProbedCapPt: new THREE.Vector3(),
    closestTriPt: new THREE.Vector3(),
    closestTriNormal: new THREE.Vector3(),
    closestTestPt: new THREE.Vector3(),
    closestFaceNormal: new THREE.Vector3(),
    probePoint: new THREE.Vector3(),
    candPos: new THREE.Vector3(),
    bestClearOffset: new THREE.Vector3(),
    pinchProbePos: new THREE.Vector3(),
    wedgeOffset: new THREE.Vector3(),
    wedgeCandPos: new THREE.Vector3(),
    bisectTarget: new THREE.Vector3(),
    bisectMid: new THREE.Vector3(),
    probeWorldSeg: new THREE.Line3(),
    probeLocalSeg: new THREE.Line3(),
    probeLocalBbox: new THREE.Box3(),
    probeRadiusExtent: new THREE.Vector3(),
    probeWorldTri: new ExtendedTriangle(),
    probeTriPt: new THREE.Vector3(),
    probeCapPt: new THREE.Vector3(),
    probeFaceNormal: new THREE.Vector3(),
    probeDeepestTriPt: new THREE.Vector3(),
    probeDeepestCapPt: new THREE.Vector3(),
    probeDeepestFaceNormal: new THREE.Vector3(),
    embeddedComponents: new Set<number>(),
    embeddedCandidates: [],
    deepExitPoints: Array.from({ length: CONTAINMENT_PROBE_COUNT }, () => new THREE.Vector3()),
    deepExitNormals: Array.from({ length: CONTAINMENT_PROBE_COUNT }, () => new THREE.Vector3()),
    passiveNormals: Array.from({ length: MAX_PASSIVE_NORMALS }, () => new THREE.Vector3()),
    clusterHits: [],
    backSideCandidates: [],
    shallowCandidates: [],
    activeShallowCandidates: [],
    pinchCheckNormals: Array.from({ length: MAX_PINCH_CHECK_NORMALS }, () => new THREE.Vector3()),
    substepPushedNormals: Array.from(
      { length: MAX_SUBSTEP_PUSHED_NORMALS },
      () => new THREE.Vector3(),
    ),
    interiorPlanes: [],
  }
}
