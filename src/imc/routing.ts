/**
 * Priority #3 Trade-Aware 3D HVAC Duct & Refrigerant Lineset Routing Engine (`src/imc/routing.ts`).
 *
 * Jobsite Trade Right-of-Way Hierarchy:
 *   1. Structural (beams, columns, load-bearing headers) — inviolable
 *   2. Plumbing (DWV gravity drains, stacks, vents, water mains, equipment) — gravity first right-of-way
 *   3. HVAC (rigid supply/return trunks, branches, linesets) — yields to 1 & 2, respects NEC 110.26(E)
 *   4. Electrical — yields to 1, 2 & 3
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type BuildingAnatomy,
  type CanonicalWall,
  type CavityBand,
  type CavityRouteResult,
  type SceneNodeLike as KernelSceneNodeLike,
  type LegalCavityGraph,
  type LevelFootprintModel,
  type OccupancyObstacle,
  type OrientedPrismY,
  TradeOccupancyGrid,
  compileBuildingAnatomy,
  compileLegalCavityGraph,
  compileLevelFootprint,
  compileLevelRoofShell,
  compareLevelsVertically as kernelCompareLevelsVertically,
  countPathElbows as kernelCountPathElbows,
  distancePointToSegment2D as kernelDistancePointToSegment2D,
  extractBaseRoomPolygons,
  extractLevelOpeningPrisms,
  extractTradeOccupancyObstacles,
  isHighestWalledLevelInBuilding,
  pointInPolygon2D as kernelPointInPolygon2D,
  polygonAreaAndCentroid as kernelPolygonAreaAndCentroid,
  polylineLengthM as kernelPolylineLengthM,
  resolveLevelBuildingId as kernelResolveLevelBuildingId,
  resolveLevelHeightM as kernelResolveLevelHeightM,
  resolveLowerWalledLevelsSummary,
  routeInLegalCavities,
  segmentIntersectsAabb3,
  segmentIntersectsOrientedPrismY,
} from '@kruschdev/pascal-mep-kernel'
import {
  type DuctFramingClearance,
  type SceneNodeLike,
  type Vec3,
  belongsToLevel,
  computeDuctFramingClearances,
  extractHvacFramingContext,
  resolveNodeLevelId,
} from './framing-interop'
import { IMC_RULE_THRESHOLDS } from './rules'
import { type DuctShape, METERS_TO_FEET, SQM_TO_SQFT, round2 } from './tables'

export type Aabb3 = {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

export type HvacObstacle = {
  id: string
  nodeId?: string
  category: 'structural' | 'plumbing' | 'electrical-dedicated-space' | 'electrical-working-space'
  label: string
  box: Aabb3
  prism?: OrientedPrismY
}

export type DuctClashMargin = number | { horizontal: number; vertical: number }

export type WallSegment2D = {
  id: string
  start: readonly [number, number]
  end: readonly [number, number]
  lengthM: number
  thicknessM: number
  heightM: number
  ux: number
  uz: number
  nx: number
  nz: number
}

export type RoomPolygon2D = {
  id: string
  name: string
  category:
    | 'living'
    | 'bedroom'
    | 'kitchen'
    | 'bathroom'
    | 'hallway'
    | 'utility'
    | 'closet'
    | 'laundry'
    | 'office'
    | 'garage'
    | 'exterior'
    | 'attic'
    | 'other'
  polygon: ReadonlyArray<readonly [number, number]>
  centroid: readonly [number, number]
  areaSqm: number
  areaSqft: number
}

export function polylineLengthM(path: ReadonlyArray<Vec3>): number {
  return kernelPolylineLengthM(path)
}

export function countPathElbows(path: ReadonlyArray<Vec3>): { elbows90: number; elbows45: number } {
  return kernelCountPathElbows(path)
}

const wallCache = new WeakMap<Readonly<Record<string, SceneNodeLike>>, Map<string, WallSegment2D[]>>()

export function extractWallSegments(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): WallSegment2D[] {
  const key = levelId ?? '__all__'
  let byLevel = wallCache.get(nodes)
  if (!byLevel) {
    byLevel = new Map()
    wallCache.set(nodes, byLevel)
  }
  const cached = byLevel.get(key)
  if (cached) return cached

  const walls: WallSegment2D[] = []
  for (const n of Object.values(nodes)) {
    if (n.type !== 'wall' || !belongsToLevel(nodes, n, levelId)) continue
    if (!Array.isArray(n.start) || !Array.isArray(n.end)) continue
    const sx = Number(n.start[0])
    const sz = Number(n.start[1])
    const ex = Number(n.end[0])
    const ez = Number(n.end[1])
    const len = Math.hypot(ex - sx, ez - sz)
    if (len < 0.1) continue
    const ux = (ex - sx) / len
    const uz = (ez - sz) / len
    walls.push({
      id: n.id,
      start: [sx, sz],
      end: [ex, ez],
      lengthM: len,
      thicknessM: typeof n.thickness === 'number' && n.thickness > 0 ? n.thickness : 0.14,
      heightM: typeof n.height === 'number' && n.height > 0 ? n.height : 2.6,
      ux,
      uz,
      nx: -uz,
      nz: ux,
    })
  }
  byLevel.set(key, walls)
  return walls
}

export function classifyHvacRoomName(name: string): RoomPolygon2D['category'] {
  const s = name.toLowerCase()
  if (
    /bath|powder|restroom|\bwc\b|toilet|salle\s+de\s+bains?|salle\s+d['’]eau|\bsdb\b|ba[nñ]o|badezimmer/.test(s)
  ) {
    return 'bathroom'
  }
  if (/attic|combles|grenier/.test(s)) return 'attic'
  if (/garage|carport/.test(s)) return 'garage'
  if (
    /exterior|outdoor|pool|swimming|piscine|piscina|patio|deck|porch|balcon|terrasse|terrace|lanai|v[eé]randa|yard|garden|jardin|courtyard|driveway/.test(
      s,
    )
  ) {
    return 'exterior'
  }
  if (/utility|mech|furnace|local\s+tech|chaufferie/.test(s)) {
    return 'utility'
  }
  if (/closet|storage|dressing|placard|rangement|d[eé]barras|pantry|cellier/.test(s)) {
    return 'closet'
  }
  if (/laundry|mudroom|buanderie|lingerie|lavander[ií]a/.test(s)) return 'laundry'
  if (/kitchen|kicthen|cuisine|cocina|k[uü]che/.test(s)) return 'kitchen'
  if (/hall|corridor|foyer|entry|entrance|entr[eé]e|couloir|d[eé]gagement/.test(s)) return 'hallway'
  if (/office|study|den|bureau/.test(s)) return 'office'
  if (/bed|master|primary|nursery|guest|chambre|dormitorio|schlafzimmer/.test(s)) return 'bedroom'
  if (/living|great|family|dining|open|suite|conference|s[eé]jour|salon|salle\s+[aà]\s+manger|wohnzimmer/.test(s)) {
    return 'living'
  }
  return 'other'
}

/**
 * Shared kitchen zone detector matching both `category === 'kitchen'` and open-plan room names
 * (e.g. a zone with `rawCategory: 'living'` named `"Open Living & Kitchen"`).
 */
export function roomHasKitchenZone(room: { readonly name: string; readonly category: string }): boolean {
  return room.category === 'kitchen' || /kitchen|kicthen|cuisine|cocina|k[uü]che/i.test(room.name)
}

/**
 * IMC 601.5 Exception 5 / IRC M1602.2: An open-concept combined living/dining/great-room and
 * kitchen zone (e.g. "Open Living, Dining & Kitchen") is eligible to host a return air grille
 * in the habitable living portion rather than being blocked as a closed kitchen.
 */
export function isOpenConceptLivingKitchenRoom(roomName: string, category: string): boolean {
  if (!roomHasKitchenZone({ name: roomName, category })) return false
  return /living|great|family|studio|lounge|s[eé]jour|salon|wohnzimmer/i.test(roomName)
}

export function pointInPolygon2D(
  px: number,
  pz: number,
  polygon: ReadonlyArray<readonly [number, number]>,
): boolean {
  return kernelPointInPolygon2D(px, pz, polygon)
}

/**
 * Sample every segment of a 3D polyline in XZ at <= `stepM` intervals and return true if any
 * point (optionally filtered by `maxY`) falls inside any of the given 2D polygons.
 * Prevents segment-crossing blind spots where start/end vertices sit outside a forbidden zone (e.g. a garage).
 */
export function pathCrossesAnyPolygon2D(
  path: ReadonlyArray<Vec3>,
  polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  stepM = 0.25,
  maxY?: number,
  minY?: number,
): boolean {
  if (polygons.length === 0 || path.length === 0) return false
  const hitAt = (x: number, y: number, z: number): boolean => {
    if (maxY !== undefined && y > maxY) return false
    if (minY !== undefined && y < minY) return false
    return polygons.some((poly) => poly.length >= 3 && pointInPolygon2D(x, z, poly))
  }
  if (path.length === 1) {
    const p = path[0]!
    return hitAt(p[0], p[1], p[2])
  }
  const safeStep = Math.max(0.05, stepM)
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    const steps = Math.max(1, Math.ceil(len / safeStep))
    for (let s = 0; s <= steps; s++) {
      const t = s / steps
      const x = a[0] + (b[0] - a[0]) * t
      const y = a[1] + (b[1] - a[1]) * t
      const z = a[2] + (b[2] - a[2]) * t
      if (hitAt(x, y, z)) return true
    }
  }
  return false
}

export function polygonAreaAndCentroid(
  polygon: ReadonlyArray<readonly [number, number]>,
): { areaSqm: number; centroid: readonly [number, number] } {
  if (polygon.length < 3) return { areaSqm: 0, centroid: [0, 0] }
  const { areaSqM, centroid } = kernelPolygonAreaAndCentroid(polygon)
  return { areaSqm: areaSqM < 1e-4 ? 0 : areaSqM, centroid }
}

const roomPolyCache = new WeakMap<
  Readonly<Record<string, SceneNodeLike>>,
  Map<string, RoomPolygon2D[]>
>()

export function extractRoomPolygons(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): RoomPolygon2D[] {
  const key = levelId ?? '__all__'
  let byLevel = roomPolyCache.get(nodes)
  if (!byLevel) {
    byLevel = new Map()
    roomPolyCache.set(nodes, byLevel)
  }
  const cached = byLevel.get(key)
  if (cached) return cached

  const baseRooms = extractBaseRoomPolygons(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    levelId,
  )
  const rooms: RoomPolygon2D[] = baseRooms.map((r) => {
    const fromCat = r.rawCategory ? classifyHvacRoomName(r.rawCategory) : 'other'
    const category = fromCat !== 'other' ? fromCat : classifyHvacRoomName(r.name)
    const areaSqm = r.areaSqM < 1e-4 ? 0 : r.areaSqM
    return {
      id: r.id,
      name: r.name,
      category,
      polygon: r.polygon,
      centroid: r.centroid,
      areaSqm: round2(areaSqm),
      areaSqft: round2(areaSqm * SQM_TO_SQFT),
    }
  })
  byLevel.set(key, rooms)
  return rooms
}

export function resolveLevelHeightM(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): number {
  return kernelResolveLevelHeightM(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    levelId,
    { minClampM: 2.2 },
  )
}

export type XzBounds2D = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export function resolveLevelBuildingId(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  lvl: SceneNodeLike | undefined,
): string | null {
  return kernelResolveLevelBuildingId(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    lvl as KernelSceneNodeLike | undefined,
  )
}

/**
 * Compare two sibling levels vertically.
 * Prioritizes Pascal's storey ordinal (`level`) before `elevation` / `baseElevation`
 * because every Pascal level carries `baseElevation: 0` by default (additive offset above stacked base).
 */
export function compareLevelsVertically(a: SceneNodeLike | undefined, b: SceneNodeLike | undefined): number {
  return kernelCompareLevelsVertically(
    a as KernelSceneNodeLike | undefined,
    b as KernelSceneNodeLike | undefined,
  )
}

export type LowerWalledLevelsInfo = {
  cumulativeBelowHeightM: number
  lowerLevelIds: string[]
  groundLevelId: string | null
  groundWalls: WallSegment2D[]
  groundRooms: RoomPolygon2D[]
  allLowerWalls: WallSegment2D[]
}

/**
 * Resolve all walled sibling levels strictly below `levelId` in the same building (sorted lowest-first).
 * Computes `cumulativeBelowHeightM` (sum of above-grade lower storey heights) and extracts the lowest
 * walled ground-level walls/rooms so upper-story outdoor condensers sit at `worldY = 0` outside ground walls.
 */
export function resolveLowerWalledLevels(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null,
): LowerWalledLevelsInfo {
  const summary = resolveLowerWalledLevelsSummary(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    levelId,
  )
  if (summary.lowerLevelIds.length === 0 || !summary.groundLevelId) {
    return {
      cumulativeBelowHeightM: 0,
      lowerLevelIds: [],
      groundLevelId: null,
      groundWalls: [],
      groundRooms: [],
      allLowerWalls: [],
    }
  }

  const lowerLevelIds = [...summary.lowerLevelIds]
  const allLowerWalls: WallSegment2D[] = []
  for (const lid of lowerLevelIds) {
    allLowerWalls.push(...extractWallSegments(nodes, lid))
  }
  return {
    cumulativeBelowHeightM: round2(summary.cumulativeBelowHeightM),
    lowerLevelIds,
    groundLevelId: summary.groundLevelId,
    groundWalls: extractWallSegments(nodes, summary.groundLevelId),
    groundRooms: extractRoomPolygons(nodes, summary.groundLevelId),
    allLowerWalls,
  }
}

export function distancePointToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { dist: number; t: number; closestX: number; closestZ: number } {
  const dx = bx - ax
  const dz = bz - az
  const lenSq = dx * dx + dz * dz
  const dist = kernelDistancePointToSegment2D(px, pz, ax, az, bx, bz)
  if (lenSq < 1e-10) {
    return { dist, t: 0, closestX: ax, closestZ: az }
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq))
  return { dist, t, closestX: ax + dx * t, closestZ: az + dz * t }
}

const wallFootprintModelCache = new WeakMap<
  ReadonlyArray<WallSegment2D>,
  { len: number; model: LevelFootprintModel }
>()

const roomPolygonPartitionCache = new WeakMap<
  ReadonlyArray<RoomPolygon2D>,
  {
    len: number
    interiorPolygons: readonly (readonly [number, number])[][]
    outdoorPolygons: readonly (readonly [number, number])[][]
  }
>()

function getFootprintModelForWalls(walls: ReadonlyArray<WallSegment2D>): LevelFootprintModel {
  const cached = wallFootprintModelCache.get(walls)
  if (cached && cached.len === walls.length) return cached.model
  const canonicalWalls: CanonicalWall[] = walls.map((w) => ({
    id: w.id,
    levelId: null,
    start: w.start,
    end: w.end,
    lengthM: w.lengthM,
    ux: w.ux,
    uz: w.uz,
    nx: w.nx,
    nz: w.nz,
    heightM: w.heightM,
    thicknessM: w.thicknessM,
    visible: true,
    openings: [],
  }))
  const model = compileLevelFootprint({}, null, canonicalWalls)
  wallFootprintModelCache.set(walls, { len: walls.length, model })
  return model
}

function getPartitionedRoomPolygons(rooms: ReadonlyArray<RoomPolygon2D>): {
  interiorPolygons: readonly (readonly [number, number])[][]
  outdoorPolygons: readonly (readonly [number, number])[][]
} {
  const cached = roomPolygonPartitionCache.get(rooms)
  if (cached && cached.len === rooms.length) return cached
  const interiorPolygons: (readonly [number, number])[][] = []
  const outdoorPolygons: (readonly [number, number])[][] = []
  for (const r of rooms) {
    if (r.category === 'exterior') outdoorPolygons.push(r.polygon as (readonly [number, number])[])
    else interiorPolygons.push(r.polygon as (readonly [number, number])[])
  }
  const entry = { len: rooms.length, interiorPolygons, outdoorPolygons }
  roomPolygonPartitionCache.set(rooms, entry)
  return entry
}

/**
 * Strict interior enclosure test (no exterior wall-proximity padding) used for classifying
 * interior vs exterior faces of walls (e.g., ERV fresh-air intake snapping on L/U-shaped buildings).
 */
export function isPointStrictlyInsideBuilding(
  x: number,
  z: number,
  walls: ReadonlyArray<WallSegment2D>,
  rooms: ReadonlyArray<RoomPolygon2D>,
): boolean {
  const model = getFootprintModelForWalls(walls)
  const { interiorPolygons, outdoorPolygons } = getPartitionedRoomPolygons(rooms)
  return model.isPointInside(x, z, {
    precedence: 'room-first',
    wallToleranceM: 0,
    interiorPolygons,
    outdoorPolygons,
  })
}

/**
 * Building footprint enclosure predicate for duct routing & concave courtyard avoidance:
 * true if inside any non-exterior room polygon, OR enclosed by walls in all directions,
 * OR within `wallProximityM` (default 0.45m) of an actual wall segment (while still rejecting
 * explicit exterior zones like Swimming Pools / Courtyards).
 */
export function isPointInsideBuildingFootprint(
  x: number,
  z: number,
  walls: ReadonlyArray<WallSegment2D>,
  rooms: ReadonlyArray<RoomPolygon2D>,
  wallProximityM = 0.45,
): boolean {
  const model = getFootprintModelForWalls(walls)
  const { interiorPolygons, outdoorPolygons } = getPartitionedRoomPolygons(rooms)
  return model.isPointInside(x, z, {
    precedence: 'room-first',
    wallToleranceM: wallProximityM,
    interiorPolygons,
    outdoorPolygons,
  })
}

/**
 * Check whether an XZ duct segment crosses an open outdoor void (such as a concave U-shaped courtyard
 * or L-shaped front yard notch) by sampling every `stepM` meters along the segment.
 */
export function segmentCrossesOutdoorVoid(
  a: Vec3,
  b: Vec3,
  isInside: (x: number, z: number) => boolean,
  stepM = 0.5,
): boolean {
  const dx = b[0] - a[0]
  const dz = b[2] - a[2]
  const dh = Math.hypot(dx, dz)
  if (dh < 0.25) return false
  const aInside = isInside(a[0], a[2])
  const bInside = isInside(b[0], b[2])
  const steps = Math.max(2, Math.ceil(dh / Math.max(0.1, stepM)))
  for (let i = 1; i < steps; i++) {
    const t = i / steps
    const distFromA = t * dh
    const distFromB = (1 - t) * dh
    if (!aInside && distFromA <= 0.35) continue
    if (!bInside && distFromB <= 0.35) continue
    const px = a[0] + dx * t
    const pz = a[2] + dz * t
    if (!isInside(px, pz)) return true
  }
  return false
}

export function pathCrossesOutdoorVoid(
  path: ReadonlyArray<Vec3>,
  isInside: (x: number, z: number) => boolean,
  stepM = 0.5,
): boolean {
  for (let i = 1; i < path.length; i++) {
    if (segmentCrossesOutdoorVoid(path[i - 1]!, path[i]!, isInside, stepM)) return true
  }
  return false
}

export type ExteriorWallSnapCandidate = {
  wallId: string
  point: readonly [number, number]
  wallCenter: readonly [number, number]
  interiorBack: readonly [number, number]
  outwardNormal: readonly [number, number]
  dist: number
  interiorPathClear: boolean
}

/**
 * Find real exterior wall penetration points nearest to `origin` (for ERV fresh-air intakes & exhausts).
 * Classifies each wall's true exterior side by probing interior enclosure on both normals, projects
 * `origin` onto each exterior wall clamped `cornerInsetM` from corners, and offsets `outwardOffsetM`
 * along the verified outward normal.
 */
export function findNearestExteriorWallPoints(params: {
  origin: readonly [number, number]
  walls: ReadonlyArray<WallSegment2D>
  rooms: ReadonlyArray<RoomPolygon2D>
  outwardOffsetM?: number
  cornerInsetM?: number
  extraOffsetsM?: ReadonlyArray<number>
}): ExteriorWallSnapCandidate[] {
  const {
    origin,
    walls,
    rooms,
    outwardOffsetM = 0.08,
    cornerInsetM = 0.45,
    extraOffsetsM = [1.4, -1.4, 2.8, -2.8],
  } = params
  if (walls.length === 0) return []

  const isInsideFootprint = (x: number, z: number) => isPointInsideBuildingFootprint(x, z, walls, rooms)
  const results: ExteriorWallSnapCandidate[] = []

  for (const w of walls) {
    if (w.lengthM < 0.6) continue
    let plusOutVotes = 0
    let minusOutVotes = 0
    for (const frac of [0.5, 0.25, 0.75]) {
      const wx = w.start[0] + w.ux * w.lengthM * frac
      const wz = w.start[1] + w.uz * w.lengthM * frac
      for (const probeDist of [w.thicknessM / 2 + 0.35, w.thicknessM / 2 + 0.7]) {
        const plusIn = isPointStrictlyInsideBuilding(wx + w.nx * probeDist, wz + w.nz * probeDist, walls, rooms)
        const minusIn = isPointStrictlyInsideBuilding(wx - w.nx * probeDist, wz - w.nz * probeDist, walls, rooms)
        if (!plusIn && minusIn) {
          plusOutVotes += 1
          break
        }
        if (plusIn && !minusIn) {
          minusOutVotes += 1
          break
        }
      }
    }
    if (plusOutVotes === minusOutVotes) continue
    const outSign = plusOutVotes > minusOutVotes ? 1 : -1
    const outNx = w.nx * outSign
    const outNz = w.nz * outSign

    const inset = Math.min(cornerInsetM, w.lengthM * 0.25)
    const projU = (origin[0] - w.start[0]) * w.ux + (origin[1] - w.start[1]) * w.uz
    const baseU = Math.max(inset, Math.min(w.lengthM - inset, projU))

    const uCandidates = [baseU]
    for (const delta of extraOffsetsM) {
      const cu = baseU + delta
      if (cu >= inset && cu <= w.lengthM - inset) {
        uCandidates.push(cu)
      }
    }

    const backOffset = w.thicknessM / 2 + 0.14
    for (const u of uCandidates) {
      const cx = w.start[0] + w.ux * u
      const cz = w.start[1] + w.uz * u
      const px = round2(cx + outNx * outwardOffsetM)
      const pz = round2(cz + outNz * outwardOffsetM)
      const bx = round2(cx - outNx * backOffset)
      const bz = round2(cz - outNz * backOffset)
      const dist = Math.hypot(px - origin[0], pz - origin[1])
      const interiorPathClear = !segmentCrossesOutdoorVoid([origin[0], 0, origin[1]], [bx, 0, bz], isInsideFootprint, 0.5)
      results.push({
        wallId: w.id,
        point: [px, pz],
        wallCenter: [round2(cx), round2(cz)],
        interiorBack: [bx, bz],
        outwardNormal: [outNx, outNz],
        dist,
        interiorPathClear,
      })
    }
  }

  results.sort((a, b) => {
    if (a.interiorPathClear !== b.interiorPathClear) return a.interiorPathClear ? -1 : 1
    return a.dist - b.dist
  })
  return results
}

export type CeilingJoistPlaneEnvelope = {
  readonly segId: string
  readonly px: number
  readonly pz: number
  readonly cosR: number
  readonly sinR: number
  readonly localMinX: number
  readonly localMaxX: number
  readonly localMinZ: number
  readonly localMaxZ: number
  readonly joistBotY: number
  readonly joistTopY: number
}

export type AtticRoofEnvelope = {
  wallH: number
  pitchRiseOver12: number
  ridgeAlongX: boolean
  center: number
  halfSpan: number
  bounds: XzBounds2D
  hasRoofAbove: boolean
  isFlatRoof: boolean
  ridgeY: number
  eaveY: number
  roofYAt: (x: number, z: number) => number
  rafterBottomY?: (x: number, z: number) => number
  explicitOverhangRafterBottomY?: (x: number, z: number) => number | null
  joistPlanes?: ReadonlyArray<CeilingJoistPlaneEnvelope>
  vaultedPolygons?: ReadonlyArray<ReadonlyArray<readonly [number, number]>>
  ridgeSpines?: { readonly xs: ReadonlyArray<number>; readonly zs: ReadonlyArray<number> }
  hasCrossGables?: boolean
}

/**
 * Compute the pitched attic roof plane `roofYAt(x, z)` via `@kruschdev/pascal-mep-kernel`'s
 * `compileLevelRoofShell` (full cycle-safe nested `roof` parent transforms + 7 roof types,
 * tightened to explicit `roof-segment` nodes on the target or adopted wall-less roof level),
 * plus exact unvented single-slope `actualRoofStyle: 'shed'` (`x-shed`) cathedral rafters,
 * downward-sloping eave overhang rafters, and horizontal `ceiling-joist` deck planes.
 */
export function buildAtticRoofEnvelope(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null,
  bounds: XzBounds2D,
  wallH: number,
): AtticRoofEnvelope {
  const kernelNodes = nodes as Readonly<Record<string, KernelSceneNodeLike>>
  const shell = compileLevelRoofShell(kernelNodes, levelId, wallH, {
    wallBounds: bounds,
    clampOverhangToEave: true,
    footprintPadM: 0.15,
  })
  const overhangShell =
    shell.segments.length > 0
      ? compileLevelRoofShell(kernelNodes, levelId, wallH, {
          wallBounds: bounds,
          clampOverhangToEave: false,
          footprintPadM: 0.75,
        })
      : null
  const hasRoofAbove = isHighestWalledLevelInBuilding(kernelNodes, levelId)
  const pitchRiseOver12 = shell.isFlatRoof
    ? 0
    : shell.fallbackPitchRiseOver12 > 0
      ? shell.fallbackPitchRiseOver12
      : 6

  const spanX = Math.max(0.5, bounds.maxX - bounds.minX)
  const spanZ = Math.max(0.5, bounds.maxZ - bounds.minZ)
  const ridgeAlongX = spanX >= spanZ
  const halfSpan = (ridgeAlongX ? spanZ : spanX) / 2
  const center = ridgeAlongX ? (bounds.minZ + bounds.maxZ) / 2 : (bounds.minX + bounds.maxX) / 2
  const eaveY =
    shell.segments.length > 0 ? Math.min(...shell.segments.map((s) => s.eaveY)) : wallH

  type XShedPlane = {
    readonly cx: number
    readonly cz: number
    readonly cos: number
    readonly sin: number
    readonly halfW: number
    readonly halfD: number
    readonly overhangM: number
    readonly eaveY: number
    readonly slopeX: number
    readonly reverseX: boolean
  }
  type TruePitchedPlane = {
    readonly cx: number
    readonly cz: number
    readonly cos: number
    readonly sin: number
    readonly halfW: number
    readonly halfD: number
    readonly overhangM: number
    readonly eaveY: number
    readonly slope: number
    readonly vertDropM: number
    readonly kind: 'gable' | 'hip' | 'shed'
    readonly northClipZ?: number
  }
  type FlatCricketPlane = {
    readonly cx: number
    readonly cz: number
    readonly cos: number
    readonly sin: number
    readonly halfW: number
    readonly halfD: number
    readonly eaveY: number
  }
  const xShedPlanes: XShedPlane[] = []
  const truePitchedPlanes: TruePitchedPlane[] = []
  const flatCricketPlanes: FlatCricketPlane[] = []
  const joistPlanes: CeilingJoistPlaneEnvelope[] = []

  const vaultedPolygons: Array<ReadonlyArray<readonly [number, number]>> = []
  for (const n of Object.values(nodes)) {
    if (!n || n.visible === false || n.type !== 'ceiling' || !belongsToLevel(nodes, n, levelId)) continue
    const rec = n as Record<string, unknown>
    const isVault =
      rec.vaulted === true || (typeof rec.vaultStyle === 'string' && rec.vaultStyle !== 'flat')
    if (!isVault || !Array.isArray(rec.polygon) || rec.polygon.length < 3) continue
    const poly: Array<readonly [number, number]> = []
    for (const pt of rec.polygon) {
      if (
        Array.isArray(pt) &&
        typeof pt[0] === 'number' &&
        typeof pt[1] === 'number' &&
        Number.isFinite(pt[0]) &&
        Number.isFinite(pt[1])
      ) {
        poly.push([pt[0], pt[1]])
      }
    }
    if (poly.length >= 3) vaultedPolygons.push(poly)
  }

  for (const cSeg of shell.segments) {
    const rawSeg = nodes[cSeg.id] as Record<string, unknown> | undefined
    const rMeta =
      rawSeg?.metadata && typeof rawSeg.metadata === 'object'
        ? (rawSeg.metadata as Record<string, unknown>)
        : null
    const isXShed =
      (rawSeg?.actualRoofStyle === 'shed' || rMeta?.actualRoofStyle === 'shed') &&
      cSeg.roofType !== 'shed'
    if (isXShed) {
      const baseSlope = Math.max(0.01, Math.tan(cSeg.pitchRad))
      const rawRoofH = rawSeg?.roofHeight
      const riseX = Math.max(
        0.05,
        typeof rawRoofH === 'number' && Number.isFinite(rawRoofH) ? rawRoofH : cSeg.width * baseSlope,
      )
      xShedPlanes.push({
        cx: cSeg.cx,
        cz: cSeg.cz,
        cos: cSeg.cos,
        sin: cSeg.sin,
        halfW: cSeg.width * 0.5,
        halfD: cSeg.depth * 0.5,
        overhangM: cSeg.overhangM,
        eaveY: cSeg.eaveY,
        slopeX: riseX / Math.max(0.2, cSeg.width),
        reverseX: Boolean(rMeta?.reverseSlopeX),
      })
      continue
    }
    if (cSeg.roofType === 'flat' || cSeg.pitchRad <= 0.04) {
      flatCricketPlanes.push({
        cx: cSeg.cx,
        cz: cSeg.cz,
        cos: cSeg.cos,
        sin: cSeg.sin,
        halfW: cSeg.width * 0.5,
        halfD: cSeg.depth * 0.5,
        eaveY: cSeg.eaveY,
      })
    } else if (!rMeta?.valleyClip) {
      const pKind: 'gable' | 'hip' | 'shed' =
        cSeg.roofType === 'shed'
          ? 'shed'
          : cSeg.roofType === 'hip' || cSeg.roofType === 'dutch'
            ? 'hip'
            : 'gable'
      const rawNorthRun =
        typeof rMeta?.northClipRun === 'number' && Number.isFinite(rMeta.northClipRun)
          ? rMeta.northClipRun
          : typeof rMeta?.northRun === 'number' && Number.isFinite(rMeta.northRun)
            ? rMeta.northRun
            : cSeg.depth * 0.5
      const northClipZ =
        pKind === 'gable' && rawNorthRun < cSeg.depth * 0.5 - 0.05 ? -rawNorthRun : undefined
      truePitchedPlanes.push({
        cx: cSeg.cx,
        cz: cSeg.cz,
        cos: cSeg.cos,
        sin: cSeg.sin,
        halfW: cSeg.width * 0.5,
        halfD: cSeg.depth * 0.5,
        overhangM: cSeg.overhangM,
        eaveY: cSeg.eaveY,
        slope: Math.tan(cSeg.pitchRad),
        vertDropM: 0.06 + 0.092 / Math.max(0.45, Math.cos(cSeg.pitchRad)),
        kind: pKind,
        ...(northClipZ !== undefined ? { northClipZ } : {}),
      })
    }
    if (
      rMeta?.openSides ||
      rMeta?.valleyClip ||
      cSeg.roofType === 'flat' ||
      (cSeg.roofType !== 'gable' && cSeg.roofType !== 'shed')
    ) {
      continue
    }
    const yBaseLocal = cSeg.eaveY - cSeg.wallHeightM
    const nRun =
      typeof rMeta?.northClipRun === 'number' && Number.isFinite(rMeta.northClipRun)
        ? rMeta.northClipRun
        : typeof rMeta?.northRun === 'number' && Number.isFinite(rMeta.northRun)
          ? rMeta.northRun
          : cSeg.depth * 0.5
    const sRun =
      typeof rMeta?.southClipRun === 'number' && Number.isFinite(rMeta.southClipRun)
        ? rMeta.southClipRun
        : typeof rMeta?.southRun === 'number' && Number.isFinite(rMeta.southRun)
          ? rMeta.southRun
          : cSeg.depth * 0.5
    const joistHalfW = Math.max(0.2, cSeg.width * 0.5)
    const jLocalMinX = -joistHalfW + 0.06
    const jLocalMaxX = joistHalfW - 0.06
    const jLocalMinZ = cSeg.roofType === 'shed' ? -cSeg.depth * 0.5 : -nRun
    const jLocalMaxZ = cSeg.roofType === 'shed' ? cSeg.depth * 0.5 : sRun
    const segCenterCz = (jLocalMinZ + jLocalMaxZ) * 0.5
    if (yBaseLocal > wallH + 0.06 && vaultedPolygons.length > 0) {
      const pointInAnyVault = (lx: number, lz: number): boolean => {
        const wx = cSeg.cx + lx * cSeg.cos + lz * cSeg.sin
        const wz = cSeg.cz - lx * cSeg.sin + lz * cSeg.cos
        return vaultedPolygons.some((vp) => pointInPolygon2D(wx, wz, vp))
      }
      const inX0 = Math.min(0, jLocalMinX + 0.3)
      const inX1 = Math.max(0, jLocalMaxX - 0.3)
      const inZ0 = Math.min(segCenterCz, jLocalMinZ + 0.3)
      const inZ1 = Math.max(segCenterCz, jLocalMaxZ - 0.3)
      if (
        pointInAnyVault(0, segCenterCz) &&
        pointInAnyVault(inX0, inZ0) &&
        pointInAnyVault(inX1, inZ0) &&
        pointInAnyVault(inX0, inZ1) &&
        pointInAnyVault(inX1, inZ1)
      ) {
        continue
      }
    }
    joistPlanes.push({
      segId: cSeg.id,
      px: cSeg.cx,
      pz: cSeg.cz,
      cosR: cSeg.cos,
      sinR: cSeg.sin,
      localMinX: jLocalMinX,
      localMaxX: jLocalMaxX,
      localMinZ: jLocalMinZ,
      localMaxZ: jLocalMaxZ,
      joistBotY: cSeg.roofType === 'shed' ? yBaseLocal - 0.02 : yBaseLocal - 0.012,
      joistTopY: cSeg.roofType === 'shed' ? yBaseLocal + 0.14 : yBaseLocal + 0.172,
    })
  }

  const evalXShedCeilY = (x: number, z: number, padM: number): number | null => {
    let best: number | null = null
    for (const xs of xShedPlanes) {
      const dx = x - xs.cx
      const dz = z - xs.cz
      const lx = dx * xs.cos - dz * xs.sin
      const lz = dx * xs.sin + dz * xs.cos
      if (Math.abs(lx) > xs.halfW + xs.overhangM + padM || Math.abs(lz) > xs.halfD + xs.overhangM + padM) {
        continue
      }
      const runFromLow = xs.reverseX ? xs.halfW + lx : xs.halfW - lx
      const yCeil = xs.eaveY + runFromLow * xs.slopeX
      if (best === null || yCeil < best) best = yCeil
    }
    return best
  }

  const evalTruePlaneAt = (
    tp: TruePitchedPlane,
    x: number,
    z: number,
  ): { ySurf: number; yRafterBot: number; outX: number; outZ: number; inRakeOverhang: boolean; slope: number } | null => {
    const dx = x - tp.cx
    const dz = z - tp.cz
    const lx = dx * tp.cos - dz * tp.sin
    const lz = dx * tp.sin + dz * tp.cos
    const minLocalZ =
      tp.northClipZ !== undefined ? tp.northClipZ - tp.overhangM - 0.03 : -(tp.halfD + tp.overhangM + 0.03)
    if (Math.abs(lx) > tp.halfW + tp.overhangM + 0.03 || lz < minLocalZ || lz > tp.halfD + tp.overhangM + 0.03) {
      return null
    }
    const inRakeOverhang = tp.kind !== 'hip' && Math.abs(lx) > tp.halfW - 0.04
    let runFromEave: number
    let localOutX = 0
    let localOutZ = 0
    if (tp.kind === 'shed') {
      runFromEave = tp.halfD - lz
      localOutZ = 1
    } else if (tp.kind === 'hip') {
      const dzEave = tp.halfD - Math.abs(lz)
      const dxEave = tp.halfW - Math.abs(lx)
      if (dzEave <= dxEave) {
        runFromEave = dzEave
        localOutZ = lz >= 0 ? 1 : -1
      } else {
        runFromEave = dxEave
        localOutX = lx >= 0 ? 1 : -1
      }
    } else {
      runFromEave = tp.halfD - Math.abs(lz)
      localOutZ = lz >= 0 ? 1 : -1
    }
    const ySurf = tp.eaveY + runFromEave * tp.slope
    // Account for (2) 2x10 purlin-beam underside at asymmetric north-clipped gable break (`breakY - 0.2575m`)
    // and shed high-edge purlin (`yHigh - 0.2375m`) in `framing-graph.ts`.
    let effDropM = tp.vertDropM
    if (tp.northClipZ !== undefined && Math.abs(lz - tp.northClipZ) <= 0.16) {
      effDropM = Math.max(effDropM, 0.265)
    } else if (tp.kind === 'shed' && Math.abs(lz - (-tp.halfD + 0.06)) <= 0.16) {
      effDropM = Math.max(effDropM, 0.245)
    }
    const outX = localOutX * tp.cos + localOutZ * tp.sin
    const outZ = -localOutX * tp.sin + localOutZ * tp.cos
    return { ySurf, yRafterBot: ySurf - effDropM, outX, outZ, inRakeOverhang, slope: tp.slope }
  }

  const maxTrueSurfAt = (x: number, z: number): number | null => {
    let maxY: number | null = null
    for (const tp of truePitchedPlanes) {
      const ev = evalTruePlaneAt(tp, x, z)
      if (ev && (maxY === null || ev.ySurf > maxY)) maxY = ev.ySurf
    }
    return maxY
  }

  const ridgeSpineXs: number[] = []
  const ridgeSpineZs: number[] = []
  let hasXRidgeSeg = false
  let hasZRidgeSeg = false
  for (const tp of truePitchedPlanes) {
    const localAlongZ = tp.kind === 'hip' && tp.halfD > tp.halfW + 0.05
    const ridgeDirX = localAlongZ ? tp.sin : tp.cos
    const ridgeDirZ = localAlongZ ? tp.cos : -tp.sin
    const peakLocalZ = tp.kind === 'shed' ? -tp.halfD : 0
    const peakWx = tp.cx + peakLocalZ * tp.sin
    const peakWz = tp.cz + peakLocalZ * tp.cos
    if (Math.abs(ridgeDirX) >= Math.abs(ridgeDirZ)) {
      hasXRidgeSeg = true
      const rz = round2(peakWz)
      if (!ridgeSpineZs.some((e) => Math.abs(e - rz) < 0.15)) ridgeSpineZs.push(rz)
    } else {
      hasZRidgeSeg = true
      const rx = round2(peakWx)
      if (!ridgeSpineXs.some((e) => Math.abs(e - rx) < 0.15)) ridgeSpineXs.push(rx)
    }
  }
  const hasCrossGables = hasXRidgeSeg && hasZRidgeSeg

  const roofYAt = (x: number, z: number): number => {
    const distFromRidge = Math.abs((ridgeAlongX ? z : x) - center)
    const fallbackY = wallH + Math.max(0, halfSpan - distFromRidge) * (pitchRiseOver12 / 12)
    const explicitY = shell.roofSurfaceY(x, z)
    const xShedCeil = xShedPlanes.length > 0 ? evalXShedCeilY(x, z, 0.15) : null
    let res =
      hasCrossGables
        ? explicitY !== null
          ? explicitY
          : wallH
        : explicitY !== null
          ? Math.min(fallbackY, explicitY)
          : fallbackY
    if (xShedCeil !== null) res = Math.min(res, xShedCeil + 0.14)
    return res
  }

  const cosTheta =
    pitchRiseOver12 > 0
      ? 1 / Math.sqrt(1 + (pitchRiseOver12 / 12) * (pitchRiseOver12 / 12))
      : 1
  // Pitch-projected 2x8 rafter underside: framing-graph seats common-rafter centerline at roofY - 0.06
  // with 0.184m depth (half-depth 0.092 / cos(theta)).
  const rafterVertDropM = shell.isFlatRoof ? 0.12 : 0.06 + 0.092 / Math.max(0.45, cosTheta)

  const isCoveredByFlatCricket = (qx: number, qz: number): boolean => {
    for (const fp of flatCricketPlanes) {
      if (fp.eaveY < wallH - 0.02) continue
      const dx = qx - fp.cx
      const dz = qz - fp.cz
      const lx = dx * fp.cos - dz * fp.sin
      const lz = dx * fp.sin + dz * fp.cos
      if (Math.abs(lx) <= fp.halfW + 0.05 && Math.abs(lz) <= fp.halfD + 0.05) return true
    }
    return false
  }

  const explicitOverhangRafterBottomY = (x: number, z: number): number | null => {
    let best: number | null = null
    if (truePitchedPlanes.length > 0) {
      let maxSurf: number | null = null
      const hits: Array<{ ySurf: number; yRafterBot: number; outX: number; outZ: number; inRakeOverhang: boolean; slope: number }> = []
      for (const tp of truePitchedPlanes) {
        const ev = evalTruePlaneAt(tp, x, z)
        if (ev) {
          hits.push(ev)
          if (maxSurf === null || ev.ySurf > maxSurf) maxSurf = ev.ySurf
        }
      }
      if (maxSurf !== null) {
        if (maxSurf < wallH - 0.004 && !isCoveredByFlatCricket(x, z)) {
          // Point is strictly outside exterior eave walls (and not bridged by a flat valley cricket) in a sloping overhang tail
          for (const h of hits) {
            if (h.inRakeOverhang && h.ySurf < maxSurf - 0.02) continue
            if (h.ySurf >= maxSurf - 0.34) {
              best = best === null ? h.yRafterBot : Math.min(best, h.yRafterBot)
            }
          }
        } else if (hasCrossGables && !isCoveredByFlatCricket(x, z)) {
          // Interior overhang tail of a perpendicular cross-gable protruding below `wallH` near a valley margin
          for (const h of hits) {
            if (h.inRakeOverhang && h.ySurf < maxSurf - 0.02) continue
            if (h.ySurf < wallH - 0.004 && h.ySurf >= maxSurf - 0.34) {
              best = best === null ? h.yRafterBot : Math.min(best, h.yRafterBot)
            }
          }
        }
        if (maxSurf <= wallH + 0.28 && !isCoveredByFlatCricket(x, z)) {
          // Eave birdsmouth band right over top plate: scale outward probe by pitch slope so shallow 3:12-4:12
          // rafters still probe past top plate into open air (distinguishing exterior eaves from twin-gable valley crickets!).
          for (const h of hits) {
            if (h.ySurf <= wallH + 0.28 && (Math.abs(h.outX) > 0.1 || Math.abs(h.outZ) > 0.1)) {
              const probeDist = Math.min(
                0.65,
                Math.max(0.22, (Math.max(0, h.ySurf - wallH) + 0.04) / Math.max(0.15, h.slope)),
              )
              const ox = x + h.outX * probeDist
              const oz = z + h.outZ * probeDist
              const probeSurf = maxTrueSurfAt(ox, oz)
              if (!isCoveredByFlatCricket(ox, oz) && (probeSurf === null || probeSurf < wallH - 0.015)) {
                best = best === null ? h.yRafterBot : Math.min(best, h.yRafterBot)
              }
            }
          }
        }
      }
    } else if (overhangShell) {
      const oy = overhangShell.roofSurfaceY(x, z)
      if (oy !== null && oy < wallH - 0.005) {
        best = oy - rafterVertDropM
      }
    }
    if (xShedPlanes.length > 0) {
      const xy = evalXShedCeilY(x, z, 0.03)
      if (xy !== null) best = best === null ? xy : Math.min(best, xy)
    }
    return best
  }

  const rafterBottomY = (x: number, z: number): number => {
    let y = roofYAt(x, z) - rafterVertDropM
    if (truePitchedPlanes.length > 0) {
      let maxSurf: number | null = null
      const hits: Array<{ ySurf: number; yRafterBot: number; inRakeOverhang: boolean }> = []
      for (const tp of truePitchedPlanes) {
        const ev = evalTruePlaneAt(tp, x, z)
        if (ev) {
          hits.push(ev)
          if (maxSurf === null || ev.ySurf > maxSurf) maxSurf = ev.ySurf
        }
      }
      if (maxSurf !== null) {
        const underFlatCricket = isCoveredByFlatCricket(x, z)
        for (const h of hits) {
          if (underFlatCricket && h.ySurf < wallH - 0.005) continue
          if (h.inRakeOverhang && h.ySurf < maxSurf - 0.02) continue
          if (h.ySurf >= maxSurf - 0.34) {
            y = Math.min(y, h.yRafterBot)
          }
        }
      }
    }
    const expY = explicitOverhangRafterBottomY(x, z)
    if (expY !== null) y = Math.min(y, expY)
    return y
  }

  return {
    wallH,
    pitchRiseOver12,
    ridgeAlongX,
    center,
    halfSpan,
    bounds,
    hasRoofAbove,
    isFlatRoof: shell.isFlatRoof,
    ridgeY: shell.maxRidgeY,
    eaveY,
    roofYAt,
    rafterBottomY,
    ...(shell.segments.length > 0 ? { explicitOverhangRafterBottomY } : {}),
    ...(joistPlanes.length > 0 ? { joistPlanes } : {}),
    ...(vaultedPolygons.length > 0 ? { vaultedPolygons } : {}),
    ...(ridgeSpineXs.length > 0 || ridgeSpineZs.length > 0
      ? { ridgeSpines: { xs: ridgeSpineXs, zs: ridgeSpineZs } }
      : {}),
    ...(hasCrossGables ? { hasCrossGables: true } : {}),
  }
}

/**
 * Evaluate the minimum roof surface height across the center and all 4 XZ corners of an attic
 * equipment cabinet or plenum footprint so sloping hip/gable rafters never clip the box corners.
 */
export function minRoofYOverFootprint(
  roof: AtticRoofEnvelope,
  cx: number,
  cz: number,
  halfW: number,
  halfD: number,
): number {
  const hw = Math.max(0, halfW)
  const hd = Math.max(0, halfD)
  if (hw < 0.01 && hd < 0.01) return roof.roofYAt(cx, cz)
  return Math.min(
    roof.roofYAt(cx, cz),
    roof.roofYAt(cx - hw, cz - hd),
    roof.roofYAt(cx + hw, cz - hd),
    roof.roofYAt(cx - hw, cz + hd),
    roof.roofYAt(cx + hw, cz + hd),
  )
}

export function minRafterBottomYOverFootprint(
  roof: AtticRoofEnvelope,
  cx: number,
  cz: number,
  halfW: number,
  halfD: number,
): number {
  const evalRafter =
    typeof roof.rafterBottomY === 'function'
      ? roof.rafterBottomY
      : (x: number, z: number): number => roof.roofYAt(x, z) - 0.16
  const hw = Math.max(0, halfW)
  const hd = Math.max(0, halfD)
  if (hw < 0.01 && hd < 0.01) return evalRafter(cx, cz)
  return Math.min(
    evalRafter(cx, cz),
    evalRafter(cx - hw, cz - hd),
    evalRafter(cx + hw, cz - hd),
    evalRafter(cx - hw, cz + hd),
    evalRafter(cx + hw, cz + hd),
  )
}

export function safeRoofCorridorHalfWidth(
  roof: AtticRoofEnvelope,
  y: number,
  halfH: number,
  clearanceM = 0.08,
): number {
  if (roof.isFlatRoof) return 0
  const slope = roof.pitchRiseOver12 / 12
  if (slope <= 1e-4) return 0
  const cosTheta = 1 / Math.sqrt(1 + slope * slope)
  const rafterDrop = 0.06 + 0.092 / Math.max(0.45, cosTheta)
  const totalDrop = Math.max(clearanceM, rafterDrop + 0.025)
  const neededRise = y + halfH + totalDrop - roof.wallH
  if (neededRise <= 0) return roof.halfSpan
  return Math.max(0, roof.halfSpan - neededRise / slope)
}

export function pathClearOfRoof(
  path: ReadonlyArray<Vec3>,
  roof: AtticRoofEnvelope,
  halfH: number,
  clearanceM = 0.14,
  ductHalfWidthM = 0,
): boolean {
  if (!roof.hasRoofAbove) return true
  const { bounds, wallH, roofYAt, rafterBottomY, explicitOverhangRafterBottomY } = roof
  const hw = Math.max(0, ductHalfWidthM)
  const useRafter = typeof rafterBottomY === 'function' && !roof.isFlatRoof
  const rafterMargin = useRafter ? Math.max(0.02, clearanceM - 0.16) : clearanceM
  const hasExplicitOverhang = typeof explicitOverhangRafterBottomY === 'function' && !roof.isFlatRoof
  const boundsPad = hasExplicitOverhang ? 0.75 : 0.1
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i]!
    const b = path[i + 1]!
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    if (segLen < 0.02) continue
    const steps = Math.max(4, Math.ceil(segLen / 0.35))
    for (let s = 0; s <= steps; s++) {
      const f = s / steps
      const px = a[0] + (b[0] - a[0]) * f
      const py = a[1] + (b[1] - a[1]) * f
      const pz = a[2] + (b[2] - a[2]) * f
      if (
        px < bounds.minX - boundsPad ||
        px > bounds.maxX + boundsPad ||
        pz < bounds.minZ - boundsPad ||
        pz > bounds.maxZ + boundsPad
      ) {
        continue
      }
      if (
        py > wallH + 0.05 ||
        (!roof.isFlatRoof && !hasExplicitOverhang && py + halfH + rafterMargin > wallH - (useRafter ? 0.25 : 0))
      ) {
        const minCeilRoofY = useRafter
          ? hw > 0.02
            ? minRafterBottomYOverFootprint(roof, px, pz, hw, hw)
            : rafterBottomY(px, pz)
          : hw > 0.02
            ? minRoofYOverFootprint(roof, px, pz, hw, hw)
            : roofYAt(px, pz)
        if (py + halfH > minCeilRoofY - rafterMargin) {
          return false
        }
      } else if (hasExplicitOverhang && py + halfH > wallH - 0.55) {
        const evalExp = (qx: number, qz: number): number => {
          const overY = explicitOverhangRafterBottomY(qx, qz)
          if (overY !== null) return overY
          if (py + halfH > wallH - 0.02 && useRafter) {
            return rafterBottomY(qx, qz)
          }
          return Number.POSITIVE_INFINITY
        }
        const minExpY =
          hw > 0.02
            ? Math.min(
                evalExp(px, pz),
                evalExp(px - hw, pz - hw),
                evalExp(px + hw, pz - hw),
                evalExp(px - hw, pz + hw),
                evalExp(px + hw, pz + hw),
              )
            : evalExp(px, pz)
        if (py + halfH > minExpY - rafterMargin) {
          return false
        }
      }
    }
  }
  return true
}

/**
 * Verify that no horizontal or shallow-diagonal duct segment slices laterally through an explicit
 * `roof-segment` ceiling-joist structural deck (`[joistBotY, joistTopY]`). Pure vertical risers
 * (`dHoriz < 0.025m`) are permitted because they pass through `16" OC` joist bays or IRC R802.9
 * headed ceiling openings.
 */
export function pathClearOfCeilingJoists(
  path: ReadonlyArray<Vec3>,
  roof: AtticRoofEnvelope | undefined,
  halfV: number,
  halfH = 0,
): boolean {
  const planes = roof?.joistPlanes
  if (!planes || planes.length === 0) return true
  const vaults = roof?.vaultedPolygons
  const hv = Math.max(0.01, halfV)
  const hh = Math.max(0, halfH)
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    const dHoriz = Math.hypot(b[0] - a[0], b[2] - a[2])
    if (dHoriz < 0.025) continue
    const segMinY = Math.min(a[1], b[1]) - hv
    const segMaxY = Math.max(a[1], b[1]) + hv
    const activePlanes = planes.filter(
      (jp) => segMaxY > jp.joistBotY - 0.006 && segMinY < jp.joistTopY + 0.006,
    )
    if (activePlanes.length === 0) continue
    const segLen = Math.hypot(dHoriz, b[1] - a[1])
    const steps = Math.max(2, Math.ceil(segLen / 0.18))
    for (let s = 0; s <= steps; s++) {
      const t = s / steps
      const px = a[0] + (b[0] - a[0]) * t
      const py = a[1] + (b[1] - a[1]) * t
      const pz = a[2] + (b[2] - a[2]) * t
      if (vaults && vaults.length > 0) {
        const inVaultAt = (qx: number, qz: number): boolean =>
          vaults.some((vp) => pointInPolygon2D(qx, qz, vp))
        const allInVault =
          hh > 0.01
            ? inVaultAt(px, pz) &&
              inVaultAt(px - hh, pz - hh) &&
              inVaultAt(px + hh, pz - hh) &&
              inVaultAt(px - hh, pz + hh) &&
              inVaultAt(px + hh, pz + hh)
            : inVaultAt(px, pz)
        if (allInVault) continue
      }
      for (const jp of activePlanes) {
        if (py + hv <= jp.joistBotY - 0.006 || py - hv >= jp.joistTopY + 0.006) continue
        const dx = px - jp.px
        const dz = pz - jp.pz
        const lx = dx * jp.cosR - dz * jp.sinR
        const lz = dx * jp.sinR + dz * jp.cosR
        if (
          lx >= jp.localMinX - hh &&
          lx <= jp.localMaxX + hh &&
          lz >= jp.localMinZ - hh &&
          lz <= jp.localMaxZ + hh
        ) {
          return false
        }
      }
    }
  }
  return true
}

export type WallSegmentLike2D = {
  readonly start: readonly [number, number]
  readonly end: readonly [number, number]
}

/**
 * Verify that on an attic-ducted level (`ceilH > 1.8m`), no horizontal MEP segment (`dHoriz > 0.28m`)
 * floats exposed in open room air (`minFloorSoffitY < midY < ceilH - 0.025`) farther than `maxWallDistM`
 * (`0.24m`) from a structural or partition wall (`MEP-HANG-01`).
 */
export function pathClearOfOpenRoomHang(
  path: ReadonlyArray<Vec3>,
  walls: ReadonlyArray<WallSegmentLike2D> | undefined,
  ceilH: number,
  options?: {
    maxWallDistM?: number
    minFloorSoffitY?: number
    footprintContains?: (x: number, z: number) => boolean
  },
): boolean {
  if (!walls || walls.length === 0 || ceilH <= 1.8) return true
  const maxWallDistM = options?.maxWallDistM ?? 0.24
  const minFloorSoffitY = options?.minFloorSoffitY ?? 0.115
  const ceilCutY = ceilH - 0.025
  const fp = options?.footprintContains

  const minDistToAnyWall = (px: number, pz: number): number => {
    let best = Number.POSITIVE_INFINITY
    for (let wi = 0; wi < walls.length; wi++) {
      const w = walls[wi]!
      const d = kernelDistancePointToSegment2D(px, pz, w.start[0], w.start[1], w.end[0], w.end[1])
      if (d < best) {
        best = d
        if (best <= maxWallDistM) return best
      }
    }
    return best
  }

  let exposedRunM = 0
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    const dHoriz = Math.hypot(b[0] - a[0], b[2] - a[2])
    if (dHoriz <= 1e-4) {
      if (Math.max(a[1], b[1]) >= ceilCutY || Math.min(a[1], b[1]) <= minFloorSoffitY) {
        exposedRunM = 0
      }
      continue
    }
    const dy = b[1] - a[1]
    let t0 = 0
    let t1 = 1
    if (Math.abs(dy) <= 1e-5) {
      if (a[1] <= minFloorSoffitY || a[1] >= ceilCutY) {
        exposedRunM = 0
        continue
      }
    } else {
      const ta = (minFloorSoffitY - a[1]) / dy
      const tb = (ceilCutY - a[1]) / dy
      t0 = Math.max(0, Math.min(ta, tb))
      t1 = Math.min(1, Math.max(ta, tb))
      if (t1 <= t0 + 1e-6) {
        exposedRunM = 0
        continue
      }
    }
    const bandHoriz = dHoriz * (t1 - t0)
    const steps = Math.max(2, Math.ceil(bandHoriz / 0.14))
    const stepHoriz = bandHoriz / steps
    if (t0 > 1e-4) exposedRunM = 0
    for (let s = 0; s <= steps; s++) {
      const t = t0 + ((t1 - t0) * s) / steps
      const px = a[0] + (b[0] - a[0]) * t
      const pz = a[2] + (b[2] - a[2]) * t
      const dWall = minDistToAnyWall(px, pz)
      if (dWall <= maxWallDistM || (dWall > 1.25 && fp && !fp(px, pz))) {
        exposedRunM = 0
        continue
      }
      if (s > 0) exposedRunM += stepHoriz
      if (exposedRunM > 0.28) return false
    }
    if (t1 < 1 - 1e-4) exposedRunM = 0
  }
  return true
}

const obstacleCache = new WeakMap<
  Readonly<Record<string, SceneNodeLike>>,
  Map<string, HvacObstacle[]>
>()

function mapOccupancyCategory(
  kind: OccupancyObstacle['kind'],
  trade: OccupancyObstacle['trade'],
): HvacObstacle['category'] {
  if (kind === 'electrical-dedicated-space') return 'electrical-dedicated-space'
  if (kind === 'electrical-working-space') return 'electrical-working-space'
  if (trade === 'structural') return 'structural'
  return 'plumbing'
}

/**
 * Extract Priority #1 Structural obstacles, Priority #2 Plumbing obstacles (`plumbing:pipe-run`,
 * `plumbing:equipment`, `plumbing:manifold`), AND NEC 110.26(A)/(E) Electrical Space prisms
 * via `@kruschdev/pascal-mep-kernel`'s `extractTradeOccupancyObstacles`.
 * WeakMap-memoized per scene nodes object reference.
 */
export function extractHvacObstacles(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): HvacObstacle[] {
  const key = levelId ?? '__all__'
  let byLevel = obstacleCache.get(nodes)
  if (!byLevel) {
    byLevel = new Map()
    obstacleCache.set(nodes, byLevel)
  }
  const cached = byLevel.get(key)
  if (cached) return cached

  const rawObstacles = extractTradeOccupancyObstacles(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    levelId,
    {
      forTrade: 'hvac',
      includeElectricalWorkingSpace: true,
    },
  )

  const obstacles: HvacObstacle[] = []
  for (const obs of rawObstacles) {
    const category = mapOccupancyCategory(obs.kind, obs.trade)

    // Subdivide diagonal structural beams along their exact OrientedPrismY centerline into tight
    // sub-AABBs (`<id>:seg<n>`, deduplicated by `nodeId`) for backwards-compatibility (BUG-06 / HVC-05).
    if (obs.kind === 'structural-beam' && obs.prism) {
      const p = obs.prism
      const len = p.lxMax - p.lxMin
      const sx = p.centerX + p.lxMin * p.cos
      const sz = p.centerZ + p.lxMin * p.sin
      const ex = p.centerX + p.lxMax * p.cos
      const ez = p.centerZ + p.lxMax * p.sin
      const dx = Math.abs(ex - sx)
      const dz = Math.abs(ez - sz)
      if (dx > 0.2 && dz > 0.2) {
        const halfW = (p.lzMax - p.lzMin) / 2
        const steps = Math.min(8, Math.max(3, Math.ceil(len / 0.5)))
        for (let s = 0; s < steps; s++) {
          const t0 = s / steps
          const t1 = (s + 1) / steps
          const x0 = sx + (ex - sx) * t0
          const z0 = sz + (ez - sz) * t0
          const x1 = sx + (ex - sx) * t1
          const z1 = sz + (ez - sz) * t1
          obstacles.push({
            id: `${obs.nodeId}:seg${s}`,
            nodeId: obs.nodeId,
            category,
            label: obs.label,
            box: {
              minX: Math.min(x0, x1) - halfW,
              maxX: Math.max(x0, x1) + halfW,
              minY: p.yMin,
              maxY: p.yMax,
              minZ: Math.min(z0, z1) - halfW,
              maxZ: Math.max(z0, z1) + halfW,
            },
          })
        }
        continue
      }
    }

    const isFloorToCeilingDedicated = obs.kind === 'electrical-dedicated-space'
    obstacles.push({
      id: obs.id,
      nodeId: obs.nodeId,
      category,
      label: obs.label,
      box: {
        minX: obs.aabb.minX,
        minY: isFloorToCeilingDedicated ? Math.min(0, obs.aabb.minY) : obs.aabb.minY,
        minZ: obs.aabb.minZ,
        maxX: obs.aabb.maxX,
        maxY: obs.aabb.maxY,
        maxZ: obs.aabb.maxZ,
      },
      ...(obs.prism
        ? {
            prism: isFloorToCeilingDedicated
              ? { ...obs.prism, yMin: Math.min(0, obs.prism.yMin) }
              : obs.prism,
          }
        : {}),
    })
  }

  byLevel.set(key, obstacles)
  return obstacles
}

export function segmentIntersectsAabb(
  a: Vec3,
  b: Vec3,
  box: Aabb3,
  margin: number | readonly [number, number, number] = 0.03,
): boolean {
  return segmentIntersectsAabb3(a, b, box, margin)
}

export function detectHvacClashes(
  path: ReadonlyArray<Vec3>,
  obstacles: ReadonlyArray<HvacObstacle>,
  ductHalfSpanM: DuctClashMargin = 0.08,
): HvacObstacle[] {
  const margin3: readonly [number, number, number] =
    typeof ductHalfSpanM === 'number'
      ? [ductHalfSpanM + 0.02, ductHalfSpanM + 0.02, ductHalfSpanM + 0.02]
      : [ductHalfSpanM.horizontal + 0.02, ductHalfSpanM.vertical + 0.02, ductHalfSpanM.horizontal + 0.02]
  const hits: HvacObstacle[] = []
  const seen = new Set<string>()
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    for (const obs of obstacles) {
      const obsKey = obs.nodeId ?? obs.id
      if (seen.has(obsKey)) continue
      const hit = obs.prism
        ? segmentIntersectsOrientedPrismY(a, b, obs.prism, margin3)
        : segmentIntersectsAabb(a, b, obs.box, margin3)
      if (hit) {
        seen.add(obsKey)
        hits.push(obs)
      }
    }
  }
  return hits
}

function cleanPath(pts: Vec3[]): Vec3[] {
  const r4 = (v: number) => Math.round(v * 10000) / 10000
  const out: Vec3[] = []
  for (const p of pts) {
    const prev = out[out.length - 1]
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 0.01) {
      out.push([r4(p[0]), r4(p[1]), r4(p[2])])
    }
  }
  return out
}

export type HvacLegalCavityContext = {
  readonly anatomy: BuildingAnatomy
  readonly levelId: string | null
  readonly occupancy: TradeOccupancyGrid
  readonly graphCache: Map<string, LegalCavityGraph>
  readonly outdoorPolygons?: readonly (readonly (readonly [number, number])[])[]
  readonly interiorPolygons?: readonly (readonly (readonly [number, number])[])[]
}

/**
 * Extract all 3D door & window opening keepout prisms on a building level via
 * `@kruschdev/pascal-mep-kernel`'s `compileBuildingAnatomy` + `extractLevelOpeningPrisms`.
 */
export function extractHvacOpeningPrisms(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
) {
  const anatomy = compileBuildingAnatomy(nodes as Readonly<Record<string, KernelSceneNodeLike>>)
  return extractLevelOpeningPrisms(anatomy.getWalls(levelId))
}

/**
 * Compile (or reuse) a shared Layer 2 `HvacLegalCavityContext` holding WeakMap-cached
 * `BuildingAnatomy`, a mutable `TradeOccupancyGrid` for cross-trade & dual-wing reservation,
 * and a per-context `LegalCavityGraph` cache (`INV-MEP-06`, `INV-MEP-07`).
 */
export function createHvacLegalCavityContext(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
  opts: {
    readonly anatomy?: BuildingAnatomy
    readonly occupancy?: TradeOccupancyGrid
    readonly rooms?: ReadonlyArray<RoomPolygon2D>
  } = {},
): HvacLegalCavityContext {
  const kernelNodes = nodes as Readonly<Record<string, KernelSceneNodeLike>>
  const anatomy = opts.anatomy ?? compileBuildingAnatomy(kernelNodes)
  const occupancy =
    opts.occupancy ??
    anatomy.createOccupancyGrid(levelId, {
      forTrade: 'hvac',
      includeElectricalWorkingSpace: true,
    })
  const rooms = opts.rooms ?? extractRoomPolygons(nodes, levelId)
  const { interiorPolygons, outdoorPolygons } = getPartitionedRoomPolygons(rooms)
  return {
    anatomy,
    levelId,
    occupancy,
    graphCache: new Map<string, LegalCavityGraph>(),
    ...(outdoorPolygons.length > 0 ? { outdoorPolygons } : {}),
    ...(interiorPolygons.length > 0 ? { interiorPolygons } : {}),
  }
}

export type RouteHvacViaLegalCavityParams = {
  /** Scene nodes (used to compile `BuildingAnatomy` when `cavityContext`/`anatomy` is omitted). */
  nodes?: Readonly<Record<string, SceneNodeLike>>
  levelId?: string | null
  /** Optional pre-compiled Layer 2 context for zero-recompilation multi-run batching & reservations. */
  cavityContext?: HvacLegalCavityContext
  anatomy?: BuildingAnatomy
  graph?: LegalCavityGraph
  occupancy?: TradeOccupancyGrid
  from: Vec3
  to: Vec3
  /** Routing physics mode: `'orthogonal'` for HVAC ducts/linesets, `'gravity-slope'` for condensate drains. */
  mode?: 'orthogonal' | 'gravity-slope'
  ductHalfSpanM?: DuctClashMargin
  clearanceM?: number
  plenumLocation?: 'attic' | 'conditioned-soffit' | 'crawlspace' | 'basement'
  allowedBands?: readonly CavityBand[]
  atticElevationM?: number
  flatSoffitMarginM?: number
  roofClearanceM?: number
  minSlopeInPerFt?: number
  preferWallFollowing?: boolean
  reserveOnCommit?: boolean
  runId?: string
  ignoreObstacleNodeIds?: ReadonlySet<string>
  extraObstacles?: ReadonlyArray<HvacObstacle>
  outdoorPolygons?: readonly (readonly (readonly [number, number])[])[]
  interiorPolygons?: readonly (readonly (readonly [number, number])[])[]
}

let nextHvacCavityRunSeq = 1

function polygonListSignature(
  polys?: readonly (readonly (readonly [number, number])[])[],
): string {
  if (!polys || polys.length === 0) return '0'
  let acc = `${polys.length}:`
  for (let i = 0; i < polys.length; i++) {
    const p = polys[i]!
    acc += `${p.length}@`
    for (let j = 0; j < p.length; j++) {
      const pt = p[j]!
      acc += `${Math.round(pt[0] * 1000) / 1000},${Math.round(pt[1] * 1000) / 1000}`
      if (j + 1 < p.length) acc += ','
    }
    acc += ';'
  }
  return acc
}

/**
 * Layer 2 — Route an HVAC duct, exhaust, refrigerant lineset (`mode: 'orthogonal'`) or
 * gravity-sloped condensate drain (`mode: 'gravity-slope'`) through legal building cavities
 * compiled via `compileLegalCavityGraph` + `routeInLegalCavities` (`trade: 'hvac'`),
 * backed by `TradeOccupancyGrid` (`INV-MEP-06`, `INV-MEP-07`).
 */
export function routeHvacViaLegalCavity(params: RouteHvacViaLegalCavityParams): CavityRouteResult {
  const mode = params.mode ?? 'orthogonal'
  const levelId = params.levelId !== undefined ? params.levelId : (params.cavityContext?.levelId ?? null)
  const sameContextLevel = params.cavityContext !== undefined && levelId === params.cavityContext.levelId
  const kernelNodes = params.nodes as Readonly<Record<string, KernelSceneNodeLike>> | undefined

  const anatomy =
    params.anatomy ??
    params.cavityContext?.anatomy ??
    (kernelNodes ? compileBuildingAnatomy(kernelNodes) : compileBuildingAnatomy({}))

  const baseOccupancy =
    params.occupancy ??
    (sameContextLevel ? params.cavityContext?.occupancy : undefined) ??
    anatomy.createOccupancyGrid(levelId, {
      forTrade: 'hvac',
      includeElectricalWorkingSpace: true,
    })

  let effectiveOccupancy = baseOccupancy
  if (params.extraObstacles && params.extraObstacles.length > 0) {
    const existingKeys = new Set<string>()
    for (const obs of baseOccupancy.obstacles) {
      existingKeys.add(obs.id)
      existingKeys.add(obs.nodeId)
    }
    const missing = params.extraObstacles.filter(
      (o) => !existingKeys.has(o.id) && !(o.nodeId && existingKeys.has(o.nodeId)),
    )
    if (missing.length > 0) {
      effectiveOccupancy = new TradeOccupancyGrid(baseOccupancy.obstacles)
      for (const obs of missing) {
        effectiveOccupancy.reserveBox({
          id: obs.id,
          nodeId: obs.nodeId ?? obs.id,
          trade: obs.category === 'plumbing' ? 'plumbing' : obs.category === 'structural' ? 'structural' : 'electrical',
          kind:
            obs.category === 'electrical-dedicated-space'
              ? 'electrical-dedicated-space'
              : obs.category === 'electrical-working-space'
                ? 'electrical-working-space'
                : obs.category === 'plumbing'
                  ? 'plumbing-equipment'
                  : 'structural-beam',
          aabb: obs.box,
          ...(obs.prism ? { prism: obs.prism } : {}),
          label: obs.label,
        })
      }
    }
  }

  const defaultHalf = mode === 'gravity-slope' ? 0.02 : 0.08
  const halfXZ =
    params.ductHalfSpanM === undefined
      ? defaultHalf
      : typeof params.ductHalfSpanM === 'number'
        ? params.ductHalfSpanM
        : params.ductHalfSpanM.horizontal
  const halfY =
    params.ductHalfSpanM === undefined
      ? defaultHalf
      : typeof params.ductHalfSpanM === 'number'
        ? params.ductHalfSpanM
        : params.ductHalfSpanM.vertical
  const clearanceM = params.clearanceM ?? 0.02
  const roofClearanceM = params.roofClearanceM ?? (mode === 'gravity-slope' ? 0.06 : 0.14)

  let outdoorPolygons =
    params.outdoorPolygons ?? (sameContextLevel ? params.cavityContext?.outdoorPolygons : undefined)
  let interiorPolygons =
    params.interiorPolygons ?? (sameContextLevel ? params.cavityContext?.interiorPolygons : undefined)
  if (!outdoorPolygons && !interiorPolygons && params.nodes) {
    const rooms = extractRoomPolygons(params.nodes, levelId)
    const part = getPartitionedRoomPolygons(rooms)
    if (part.outdoorPolygons.length > 0) outdoorPolygons = part.outdoorPolygons
    if (part.interiorPolygons.length > 0) interiorPolygons = part.interiorPolygons
  }

  const includeSubFloorLayer =
    mode === 'gravity-slope' ||
    params.plenumLocation === 'crawlspace' ||
    params.plenumLocation === 'basement' ||
    params.from[1] < 0 ||
    params.to[1] < 0

  let graph = params.graph
  if (!graph) {
    const cache = params.cavityContext?.graphCache
    const levelKey = levelId ?? '__all__'
    const cacheKey = `${levelKey}|${round2(halfXZ)}|${round2(halfY)}|${params.atticElevationM !== undefined ? round2(params.atticElevationM) : 'auto'}|${params.flatSoffitMarginM !== undefined ? round2(params.flatSoffitMarginM) : 'auto'}|${round2(roofClearanceM)}|${includeSubFloorLayer ? 1 : 0}|${polygonListSignature(interiorPolygons)}|${polygonListSignature(outdoorPolygons)}`
    graph = cache?.get(cacheKey)
    if (!graph) {
      graph = compileLegalCavityGraph(anatomy, levelId, {
        roofClearanceM,
        halfY,
        halfXZ,
        ...(params.atticElevationM !== undefined ? { atticElevationM: params.atticElevationM } : {}),
        ...(params.flatSoffitMarginM !== undefined ? { flatSoffitMarginM: params.flatSoffitMarginM } : {}),
        includeSubFloorLayer,
        ...(outdoorPolygons ? { outdoorPolygons } : {}),
        ...(interiorPolygons ? { interiorPolygons } : {}),
      })
      cache?.set(cacheKey, graph)
    }
  }

  const levelH = graph.levelHeightM
  let allowedBands: readonly CavityBand[]
  if (params.allowedBands && params.allowedBands.length > 0) {
    allowedBands = params.allowedBands
  } else if (mode === 'gravity-slope') {
    allowedBands =
      params.from[1] >= levelH - 0.1
        ? (['attic', 'overhead-plenum', 'top-plate', 'mid-wall', 'under-sill'] as const)
        : (['overhead-plenum', 'mid-wall', 'under-sill', 'under-slab', 'crawlspace'] as const)
  } else if (params.plenumLocation === 'crawlspace' || params.plenumLocation === 'basement') {
    allowedBands = graph.bandsPresent.has('under-slab') || graph.bandsPresent.has('crawlspace')
      ? (['under-slab', 'crawlspace'] as const)
      : (['under-slab', 'crawlspace', 'under-sill', 'mid-wall'] as const)
  } else if (params.plenumLocation === 'conditioned-soffit') {
    allowedBands = graph.bandsPresent.has('overhead-plenum')
      ? (['overhead-plenum'] as const)
      : (['overhead-plenum', 'top-plate', 'mid-wall'] as const)
  } else if (graph.atticY !== null) {
    allowedBands = graph.bandsPresent.has('attic') || graph.bandsPresent.has('overhead-plenum')
      ? (['attic', 'overhead-plenum'] as const)
      : (['attic', 'overhead-plenum', 'top-plate', 'mid-wall'] as const)
  } else {
    allowedBands = graph.bandsPresent.has('overhead-plenum')
      ? (['overhead-plenum'] as const)
      : (['overhead-plenum', 'top-plate', 'mid-wall'] as const)
  }

  const minSlopeInPerFt =
    mode === 'gravity-slope'
      ? Math.max(
          IMC_RULE_THRESHOLDS.condensateMinSlopePlacementInPerFt,
          params.minSlopeInPerFt ?? 0.25,
        )
      : undefined

  const shouldReserve = params.reserveOnCommit === true
  const reserveDirectly = shouldReserve && effectiveOccupancy === baseOccupancy
  const resolvedRunId = params.runId ?? (shouldReserve ? `hvac-cavity-${nextHvacCavityRunSeq++}` : undefined)

  const result = routeInLegalCavities({
    anatomy,
    graph,
    occupancy: effectiveOccupancy,
    request: {
      trade: 'hvac',
      from: params.from,
      to: params.to,
      halfXZ,
      halfY,
      clearanceM,
      allowedBands,
      mode,
      ...(minSlopeInPerFt !== undefined ? { minSlopeInPerFt } : {}),
      roofClearanceM,
      ...(params.preferWallFollowing !== undefined ? { preferWallFollowing: params.preferWallFollowing } : {}),
      reserveOnCommit: reserveDirectly,
      ...(resolvedRunId !== undefined ? { runId: resolvedRunId } : {}),
      ...(params.ignoreObstacleNodeIds ? { ignoreObstacleNodeIds: params.ignoreObstacleNodeIds } : {}),
    },
  })

  if (shouldReserve && effectiveOccupancy !== baseOccupancy && result.path.length >= 2) {
    const reservationId = baseOccupancy.reserveRun({
      runId: resolvedRunId ?? `hvac-cavity-${nextHvacCavityRunSeq++}`,
      trade: 'hvac',
      path: result.path,
      halfXZ,
      halfY,
      clearanceM,
    })
    return { ...result, reservationId }
  }

  return result
}

/**
 * Route an HVAC duct, exhaust run, or refrigerant lineset in the target plenum plane (`attic` / `crawlspace` / `basement`),
 * automatically detouring around Priority #1 Structural, Priority #2 Plumbing, and NEC 110.26(E) panel columns,
 * while staying within `xzBounds` (when provided) and strictly beneath `roofEnvelope` (when routing in an attic).
 * When `cavityContext` is supplied, also evaluates Layer 2 legal-cavity routing (`routeHvacViaLegalCavity`)
 * and prefers it whenever it eliminates structural, plumbing, courtyard, or roof clashes.
 */
export function routeHvacDuctRun(params: {
  from: Vec3
  to: Vec3
  plenumY: number
  maxPlenumY?: number
  ductHalfSpanM?: DuctClashMargin
  allowDiagonalBranch?: boolean
  obstacles?: ReadonlyArray<HvacObstacle>
  xzBounds?: XzBounds2D
  roofEnvelope?: AtticRoofEnvelope
  footprintContains?: (x: number, z: number) => boolean
  interiorCorridorSpines?: { xs?: ReadonlyArray<number>; zs?: ReadonlyArray<number> }
  cavityContext?: HvacLegalCavityContext
  plenumLocation?: 'attic' | 'conditioned-soffit' | 'crawlspace' | 'basement'
  reserveOnCommit?: boolean
  runId?: string
  skipLayer2Cavity?: boolean
}): {
  path: Vec3[]
  lengthFt: number
  detoured: boolean
  clashes: HvacObstacle[]
} {
  const {
    from,
    to,
    plenumY,
    maxPlenumY,
    ductHalfSpanM = 0.08,
    allowDiagonalBranch = false,
    obstacles = [],
    xzBounds,
    roofEnvelope,
    footprintContains,
    interiorCorridorSpines,
    cavityContext,
    plenumLocation,
    reserveOnCommit,
    runId,
    skipLayer2Cavity = false,
  } = params

  const ductHalfH = typeof ductHalfSpanM === 'number' ? ductHalfSpanM : ductHalfSpanM.horizontal
  const ductHalfV = typeof ductHalfSpanM === 'number' ? ductHalfSpanM : ductHalfSpanM.vertical
  const hClear = ductHalfH + 0.06
  const vClear = ductHalfV + 0.06

  // Broad-phase XZ spatial filter to eliminate irrelevant obstacles on large buildings (HVA-OPT-01)
  const padXZ = 4.5 + hClear
  const broadMinX = Math.min(from[0], to[0]) - padXZ
  const broadMaxX = Math.max(from[0], to[0]) + padXZ
  const broadMinZ = Math.min(from[2], to[2]) - padXZ
  const broadMaxZ = Math.max(from[2], to[2]) + padXZ
  const localObstacles =
    obstacles.length > 0
      ? obstacles.filter(
          (o) =>
            o.box.maxX >= broadMinX &&
            o.box.minX <= broadMaxX &&
            o.box.maxZ >= broadMinZ &&
            o.box.minZ <= broadMaxZ,
        )
      : obstacles

  const checkClashes = (cand: ReadonlyArray<Vec3>): HvacObstacle[] => {
    if (localObstacles.length === obstacles.length) {
      return detectHvacClashes(cand, localObstacles, ductHalfSpanM)
    }
    let withinBroad = true
    for (const p of cand) {
      if (
        p[0] < broadMinX + hClear ||
        p[0] > broadMaxX - hClear ||
        p[2] < broadMinZ + hClear ||
        p[2] > broadMaxZ - hClear
      ) {
        withinBroad = false
        break
      }
    }
    return detectHvacClashes(cand, withinBroad ? localObstacles : obstacles, ductHalfSpanM)
  }

  // Irreducible lower bound: obstacles overlapping fixed `from` or `to` endpoints cannot be removed by any route.
  const endpointHitKeys = new Set<string>()
  if (localObstacles.length > 0) {
    for (const hit of detectHvacClashes([from, from], localObstacles, ductHalfSpanM)) {
      endpointHitKeys.add(hit.nodeId ?? hit.id)
    }
    for (const hit of detectHvacClashes([to, to], localObstacles, ductHalfSpanM)) {
      endpointHitKeys.add(hit.nodeId ?? hit.id)
    }
  }
  const irreducibleEndpointClashes = endpointHitKeys.size

  const clampY = (rawY: number): number =>
    maxPlenumY !== undefined ? Math.min(rawY, maxPlenumY) : rawY

  const dedupYs = (rawYs: ReadonlyArray<number>): number[] => {
    const out: number[] = []
    const seen = new Set<number>()
    for (const raw of rawYs) {
      const cy = Math.round(clampY(raw) * 10000) / 10000
      if (!seen.has(cy)) {
        seen.add(cy)
        out.push(cy)
      }
    }
    return out
  }

  const fromInBounds =
    !xzBounds ||
    (from[0] >= xzBounds.minX && from[0] <= xzBounds.maxX && from[2] >= xzBounds.minZ && from[2] <= xzBounds.maxZ)
  const toInBounds =
    !xzBounds ||
    (to[0] >= xzBounds.minX && to[0] <= xzBounds.maxX && to[2] >= xzBounds.minZ && to[2] <= xzBounds.maxZ)

  const withinXzBounds = (cand: ReadonlyArray<Vec3>): boolean => {
    if (!xzBounds) return true
    for (let i = 0; i < cand.length; i++) {
      if (i === 0 && !fromInBounds) continue
      if (i === cand.length - 1 && !toInBounds) continue
      const p = cand[i]!
      if (p[0] < xzBounds.minX || p[0] > xzBounds.maxX || p[2] < xzBounds.minZ || p[2] > xzBounds.maxZ) {
        return false
      }
    }
    return true
  }

  const hasPitchedRoof = Boolean(roofEnvelope?.hasRoofAbove)
  const rawRoofSoffitY = roofEnvelope ? round2(roofEnvelope.wallH - Math.max(0.12, ductHalfV + 0.1)) : plenumY
  const roofClearMarginM = 0.14
  const rafterDirectClearM = 0.02
  const enforceTrueAtticFloor = Boolean(
    plenumLocation === 'attic' &&
      hasPitchedRoof &&
      roofEnvelope &&
      !roofEnvelope.isFlatRoof &&
      roofEnvelope.ridgeY >= roofEnvelope.wallH + 0.85,
  )
  // Top of 2x8 ceiling joists in framing-graph is wallH + 0.172m; use exact joistTopY + 12mm when explicit joistPlanes exist
  const minExplicitJoistBotY =
    roofEnvelope?.joistPlanes && roofEnvelope.joistPlanes.length > 0
      ? Math.min(...roofEnvelope.joistPlanes.map((jp) => jp.joistBotY))
      : roofEnvelope
        ? roofEnvelope.wallH - 0.012
        : plenumY
  const baseLevelJoistPlanes = roofEnvelope?.joistPlanes?.filter(
    (jp) => jp.joistBotY <= (roofEnvelope?.wallH ?? 0) + 0.06,
  )
  const maxExplicitJoistTopY =
    baseLevelJoistPlanes && baseLevelJoistPlanes.length > 0
      ? Math.max(...baseLevelJoistPlanes.map((jp) => jp.joistTopY))
      : roofEnvelope?.joistPlanes && roofEnvelope.joistPlanes.length > 0
        ? Math.min(...roofEnvelope.joistPlanes.map((jp) => jp.joistTopY))
        : roofEnvelope
          ? roofEnvelope.wallH + 0.19
          : plenumY
  const localSafeAboveJoistsY = (qx: number, qz: number): number => {
    let top = maxExplicitJoistTopY
    if (roofEnvelope?.joistPlanes) {
      for (const jp of roofEnvelope.joistPlanes) {
        const dx = qx - jp.px
        const dz = qz - jp.pz
        const lx = dx * jp.cosR - dz * jp.sinR
        const lz = dx * jp.sinR + dz * jp.cosR
        if (
          lx >= jp.localMinX - ductHalfH - 0.05 &&
          lx <= jp.localMaxX + ductHalfH + 0.05 &&
          lz >= jp.localMinZ - ductHalfH - 0.05 &&
          lz <= jp.localMaxZ + ductHalfH + 0.05
        ) {
          if (jp.joistTopY > top) top = jp.joistTopY
        }
      }
    }
    return round2(top + ductHalfV + 0.012)
  }
  const trueMaxExplicitJoistTopY =
    roofEnvelope?.joistPlanes && roofEnvelope.joistPlanes.length > 0
      ? Math.max(...roofEnvelope.joistPlanes.map((jp) => jp.joistTopY))
      : maxExplicitJoistTopY
  const highestAtticJoistSafeY = round2(trueMaxExplicitJoistTopY + ductHalfV + 0.012)
  const atticJoistTopSafeY = roofEnvelope
    ? round2(maxExplicitJoistTopY + ductHalfV + 0.012)
    : plenumY
  const belowJoistSoffitY = roofEnvelope
    ? round2(Math.min(rawRoofSoffitY, minExplicitJoistBotY - ductHalfV - 0.025))
    : plenumY
  const roofSoffitY = belowJoistSoffitY
  const fallbackLowY = enforceTrueAtticFloor ? atticJoistTopSafeY : belowJoistSoffitY

  const isRoofOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !hasPitchedRoof || !roofEnvelope
      ? true
      : pathClearOfRoof(cand, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH)

  const isJoistOk = (cand: ReadonlyArray<Vec3>): boolean =>
    pathClearOfCeilingJoists(cand, roofEnvelope, ductHalfV, ductHalfH)

  const levelWalls: ReadonlyArray<CanonicalWall> | undefined = cavityContext
    ? cavityContext.anatomy.getWalls(cavityContext.levelId)
    : undefined

  const isConcealedOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !enforceTrueAtticFloor || !roofEnvelope || !levelWalls || levelWalls.length === 0
      ? true
      : pathClearOfOpenRoomHang(cand, levelWalls, roofEnvelope.wallH, { footprintContains })

  const rafterAt = (px: number, pz: number): number => {
    if (!roofEnvelope) return Number.POSITIVE_INFINITY
    if (typeof roofEnvelope.rafterBottomY === 'function' && !roofEnvelope.isFlatRoof) {
      return ductHalfH > 0.02
        ? minRafterBottomYOverFootprint(roofEnvelope, px, pz, ductHalfH, ductHalfH)
        : roofEnvelope.rafterBottomY(px, pz)
    }
    const raw =
      ductHalfH > 0.02
        ? minRoofYOverFootprint(roofEnvelope, px, pz, ductHalfH, ductHalfH)
        : roofEnvelope.roofYAt(px, pz)
    return raw - 0.14
  }

  const pullInboardCache = new Map<string, { x: number; z: number; clearAtPt: boolean }>()
  const pullInboardAboveJoists = (
    pt: Vec3,
    reqTopClearY: number,
  ): { x: number; z: number; clearAtPt: boolean } => {
    if (!roofEnvelope) return { x: pt[0], z: pt[2], clearAtPt: true }
    const cacheKey = `${Math.round(pt[0] * 100)}|${Math.round(pt[1] * 100)}|${Math.round(pt[2] * 100)}|${Math.round(reqTopClearY * 100)}`
    const cached = pullInboardCache.get(cacheKey)
    if (cached) return cached

    const minNeedRafter = reqTopClearY + ductHalfV + rafterDirectClearM
    if (rafterAt(pt[0], pt[2]) >= minNeedRafter) {
      const ok = { x: pt[0], z: pt[2], clearAtPt: true }
      pullInboardCache.set(cacheKey, ok)
      return ok
    }
    const xLo = xzBounds?.minX ?? roofEnvelope.bounds.minX
    const xHi = xzBounds?.maxX ?? roofEnvelope.bounds.maxX
    const zLo = xzBounds?.minZ ?? roofEnvelope.bounds.minZ
    const zHi = xzBounds?.maxZ ?? roofEnvelope.bounds.maxZ

    const stubPenalty = (cx: number, cz: number): number => {
      if (pt[1] <= 0.36 || !levelWalls || levelWalls.length === 0) return 0
      const stub: Vec3[] =
        Math.abs(cx - pt[0]) > 0.02 && Math.abs(cz - pt[2]) > 0.02
          ? [
              [pt[0], belowJoistSoffitY, pt[2]],
              [cx, belowJoistSoffitY, pt[2]],
              [cx, belowJoistSoffitY, cz],
            ]
          : [
              [pt[0], belowJoistSoffitY, pt[2]],
              [cx, belowJoistSoffitY, cz],
            ]
      if (pathClearOfOpenRoomHang(stub, levelWalls, roofEnvelope.wallH, { footprintContains })) return 0
      if (Math.abs(cx - pt[0]) > 0.02 && Math.abs(cz - pt[2]) > 0.02) {
        const stubAlt: Vec3[] = [
          [pt[0], belowJoistSoffitY, pt[2]],
          [pt[0], belowJoistSoffitY, cz],
          [cx, belowJoistSoffitY, cz],
        ]
        if (pathClearOfOpenRoomHang(stubAlt, levelWalls, roofEnvelope.wallH, { footprintContains })) return 0
      }
      return 30
    }

    let bestPt: { x: number; z: number } | null = null
    let bestCost = Number.POSITIVE_INFINITY
    const steps = 32
    // 1. Try 1D axial shifts along Z (at fixed X) AND along X (at fixed Z) so cross-gables on L/T/U roofs resolve with 1 bend!
    for (let s = 0; s <= steps; s++) {
      const candZ = round2(zLo + ((zHi - zLo) * s) / steps)
      const dzCost = Math.abs(candZ - pt[2])
      if (dzCost < bestCost && (!footprintContains || footprintContains(pt[0], candZ)) && rafterAt(pt[0], candZ) >= minNeedRafter) {
        const cost = dzCost + stubPenalty(pt[0], candZ)
        if (cost < bestCost) {
          bestCost = cost
          bestPt = { x: pt[0], z: candZ }
        }
      }
      const candX = round2(xLo + ((xHi - xLo) * s) / steps)
      const dxCost = Math.abs(candX - pt[0])
      if (dxCost < bestCost && (!footprintContains || footprintContains(candX, pt[2])) && rafterAt(candX, pt[2]) >= minNeedRafter) {
        const cost = dxCost + stubPenalty(candX, pt[2])
        if (cost < bestCost) {
          bestCost = cost
          bestPt = { x: candX, z: pt[2] }
        }
      }
    }
    if (bestPt !== null) {
      const res = { x: bestPt.x, z: bestPt.z, clearAtPt: false }
      pullInboardCache.set(cacheKey, res)
      return res
    }
    // 2. Fallback 2D grid search across building footprint for hip corners / diagonal wings
    const gridSteps = 12
    for (let ix = 1; ix < gridSteps; ix++) {
      const cx = round2(xLo + ((xHi - xLo) * ix) / gridSteps)
      for (let iz = 1; iz < gridSteps; iz++) {
        const cz = round2(zLo + ((zHi - zLo) * iz) / gridSteps)
        const baseD = Math.hypot(cx - pt[0], cz - pt[2])
        if (baseD >= bestCost) continue
        if (footprintContains && !footprintContains(cx, cz)) continue
        if (rafterAt(cx, cz) >= minNeedRafter) {
          const cost = baseD + stubPenalty(cx, cz)
          if (cost < bestCost) {
            bestCost = cost
            bestPt = { x: cx, z: cz }
          }
        }
      }
    }
    if (bestPt !== null) {
      const res = { x: bestPt.x, z: bestPt.z, clearAtPt: false }
      pullInboardCache.set(cacheKey, res)
      return res
    }
    const hipMidX = (xLo + xHi) / 2
    const hipMidZ = (zLo + zHi) / 2
    let cx = pt[0]
    let cz = pt[2]
    for (let k = 0; k < 16; k++) {
      if (rafterAt(cx, cz) >= minNeedRafter) break
      cx = round2(cx + (hipMidX - cx) * 0.25)
      cz = round2(cz + (hipMidZ - cz) * 0.25)
    }
    const res = { x: cx, z: cz, clearAtPt: false }
    pullInboardCache.set(cacheKey, res)
    return res
  }

  const atticFallbackCache = new Map<string, Vec3[]>()

  const stepUnderRoof = (pts: Vec3[], y: number): Vec3[] => {
    if (!hasPitchedRoof || !roofEnvelope || y <= roofEnvelope.wallH + 0.05) return pts
    if (
      pathClearOfRoof(pts, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
      pathClearOfCeilingJoists(pts, roofEnvelope, ductHalfV, ductHalfH) &&
      (!enforceTrueAtticFloor ||
        (pts.every((p, idx) => idx === 0 || idx === pts.length - 1 || p[1] >= atticJoistTopSafeY - 0.01) &&
          isConcealedOk(pts)))
    ) {
      return pts
    }

    const safeHalf = safeRoofCorridorHalfWidth(roofEnvelope, y, ductHalfV, roofClearMarginM + 0.02)
    const lo = roofEnvelope.center - safeHalf
    const hi = roofEnvelope.center + safeHalf
    const alongX = roofEnvelope.ridgeAlongX
    const fromPerp = alongX ? from[2] : from[0]
    const toPerp = alongX ? to[2] : to[0]

    const safeEndY = (pt: Vec3): number => {
      const cap = rafterAt(pt[0], pt[2]) - ductHalfV - rafterDirectClearM
      const safeCap = Math.floor((cap - 0.005) * 100) / 100
      if (enforceTrueAtticFloor) {
        if (safeCap >= atticJoistTopSafeY) {
          return Math.max(atticJoistTopSafeY, Math.min(y, safeCap))
        }
        return Math.min(y, Math.min(belowJoistSoffitY, safeCap))
      }
      if (cap <= roofEnvelope.wallH + 0.05) return Math.min(y, belowJoistSoffitY)
      return Math.min(y, safeCap)
    }

    const fromSafeY = safeEndY(from)
    const toSafeY = safeEndY(to)

    const dipValleySegments = (rawCand: ReadonlyArray<Vec3>): Vec3[] => {
      const out: Vec3[] = [rawCand[0]!]
      for (let idx = 1; idx < rawCand.length; idx++) {
        const a = rawCand[idx - 1]!
        const b = rawCand[idx]!
        const dh = Math.hypot(b[0] - a[0], b[2] - a[2])
        if (
          dh > 0.3 &&
          Math.abs(b[1] - a[1]) < 0.02 &&
          a[1] >= atticJoistTopSafeY - 0.01 &&
          !pathClearOfRoof([a, b], roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH)
        ) {
          const steps = Math.max(8, Math.ceil(dh / 0.15))
          const reqRafterY = a[1] + ductHalfV + rafterDirectClearM + 0.03
          const badIntervals: Array<[number, number]> = []
          let curStart = -1
          for (let s = 0; s <= steps; s++) {
            const f = s / steps
            const px = a[0] + (b[0] - a[0]) * f
            const pz = a[2] + (b[2] - a[2]) * f
            const isBad = rafterAt(px, pz) < reqRafterY
            if (isBad) {
              if (curStart < 0) curStart = s
            } else if (curStart >= 0) {
              badIntervals.push([curStart, s - 1])
              curStart = -1
            }
          }
          if (curStart >= 0) badIntervals.push([curStart, steps])
          if (badIntervals.length > 0) {
            const merged: Array<[number, number]> = []
            for (const [i0, i1] of badIntervals) {
              const pad0 = Math.max(0, i0 - 2)
              const pad1 = Math.min(steps, i1 + 2)
              const last = merged[merged.length - 1]
              if (last && pad0 <= last[1] + 2) {
                last[1] = Math.max(last[1], pad1)
              } else {
                merged.push([pad0, pad1])
              }
            }
            for (const [m0, m1] of merged) {
              const t0 = m0 / steps
              const t1 = m1 / steps
              const p0x = round2(a[0] + (b[0] - a[0]) * t0)
              const p0z = round2(a[2] + (b[2] - a[2]) * t0)
              const p1x = round2(a[0] + (b[0] - a[0]) * t1)
              const p1z = round2(a[2] + (b[2] - a[2]) * t1)
              if (m0 > 0) out.push([p0x, a[1], p0z])
              out.push([p0x, belowJoistSoffitY, p0z])
              out.push([p1x, belowJoistSoffitY, p1z])
              if (m1 < steps) out.push([p1x, a[1], p1z])
            }
            out.push(b)
            continue
          }
        }
        out.push(b)
      }
      return cleanPath(out)
    }

    const buildAtticAboveJoistFallback = (cruiseY: number): Vec3[] => {
      const effY = Math.max(atticJoistTopSafeY, cruiseY)
      const fbKey = `${Math.round(effY * 100)}:${Math.round(fromSafeY * 100)}:${Math.round(toSafeY * 100)}:${alongX ? 1 : 0}`
      const cachedFb = atticFallbackCache.get(fbKey)
      if (cachedFb) return cachedFb

      const buildCandidatesForCruise = (cY: number): Vec3[][] => {
        const fBaseY = localSafeAboveJoistsY(from[0], from[2])
        const tBaseY = localSafeAboveJoistsY(to[0], to[2])
        const fInb = pullInboardAboveJoists(from, fBaseY)
        const tInb = pullInboardAboveJoists(to, tBaseY)
        const fInbY = Math.max(fBaseY, localSafeAboveJoistsY(fInb.x, fInb.z))
        const tInbY = Math.max(tBaseY, localSafeAboveJoistsY(tInb.x, tInb.z))
        const fRun = pullInboardAboveJoists([fInb.x, Math.max(cY, fInbY), fInb.z], Math.max(cY, fInbY))
        const tRun = pullInboardAboveJoists([tInb.x, Math.max(cY, tInbY), tInb.z], Math.max(cY, tInbY))
        const effCruiseY = Math.max(
          cY,
          fInbY,
          tInbY,
          localSafeAboveJoistsY(fRun.x, fRun.z),
          localSafeAboveJoistsY(tRun.x, tRun.z),
        )

        const buildPrefix = (): Vec3[] => {
          const pre: Vec3[] = [from]
          if (!fInb.clearAtPt) {
            const fLatY =
              from[1] <= 0.36
                ? round2(Math.max(0.08, Math.min(0.11, from[1])))
                : Math.min(belowJoistSoffitY, fromSafeY)
            pre.push([from[0], fLatY, from[2]])
            if (Math.abs(fInb.x - from[0]) > 0.02 && Math.abs(fInb.z - from[2]) > 0.02) {
              const cA: Vec3 = [fInb.x, fLatY, from[2]]
              const cB: Vec3 = [from[0], fLatY, fInb.z]
              const preferB =
                fLatY > 0.12 &&
                levelWalls &&
                !pathClearOfOpenRoomHang([[from[0], fLatY, from[2]], cA, [fInb.x, fLatY, fInb.z]], levelWalls, roofEnvelope.wallH) &&
                pathClearOfOpenRoomHang([[from[0], fLatY, from[2]], cB, [fInb.x, fLatY, fInb.z]], levelWalls, roofEnvelope.wallH)
              pre.push(preferB ? cB : cA)
            }
            pre.push([fInb.x, fLatY, fInb.z])
            pre.push([fInb.x, fInbY, fInb.z])
          } else {
            pre.push([from[0], Math.max(fBaseY, fromSafeY), from[2]])
          }
          if (Math.hypot(fRun.x - fInb.x, fRun.z - fInb.z) > 0.02) {
            pre.push([fInb.x, fInbY, fInb.z])
            if (Math.abs(fRun.x - fInb.x) > 0.02 && Math.abs(fRun.z - fInb.z) > 0.02) {
              pre.push([fRun.x, fInbY, fInb.z])
            }
            pre.push([fRun.x, fInbY, fRun.z])
          }
          pre.push([fRun.x, effCruiseY, fRun.z])
          return pre
        }

        const buildSuffix = (): Vec3[] => {
          const suf: Vec3[] = [[tRun.x, effCruiseY, tRun.z]]
          if (Math.hypot(tRun.x - tInb.x, tRun.z - tInb.z) > 0.02) {
            suf.push([tRun.x, tInbY, tRun.z])
            if (Math.abs(tRun.x - tInb.x) > 0.02 && Math.abs(tRun.z - tInb.z) > 0.02) {
              suf.push([tInb.x, tInbY, tRun.z])
            }
            suf.push([tInb.x, tInbY, tInb.z])
          }
          if (!tInb.clearAtPt) {
            const tLatY =
              to[1] <= 0.36
                ? round2(Math.max(0.08, Math.min(0.11, to[1])))
                : Math.min(belowJoistSoffitY, toSafeY)
            suf.push([tInb.x, tInbY, tInb.z])
            suf.push([tInb.x, tLatY, tInb.z])
            if (Math.abs(to[0] - tInb.x) > 0.02 && Math.abs(to[2] - tInb.z) > 0.02) {
              const cA: Vec3 = [to[0], tLatY, tInb.z]
              const cB: Vec3 = [tInb.x, tLatY, to[2]]
              const preferB =
                tLatY > 0.12 &&
                levelWalls &&
                !pathClearOfOpenRoomHang([[tInb.x, tLatY, tInb.z], cA, [to[0], tLatY, to[2]]], levelWalls, roofEnvelope.wallH) &&
                pathClearOfOpenRoomHang([[tInb.x, tLatY, tInb.z], cB, [to[0], tLatY, to[2]]], levelWalls, roofEnvelope.wallH)
              suf.push(preferB ? cB : cA)
            }
            suf.push([to[0], tLatY, to[2]])
          } else {
            suf.push([to[0], Math.max(tBaseY, toSafeY), to[2]])
          }
          suf.push(to)
          return suf
        }

        const pre = buildPrefix()
        const suf = buildSuffix()
        const midA: Vec3 = [tRun.x, effCruiseY, fRun.z]
        const midB: Vec3 = [fRun.x, effCruiseY, tRun.z]
        const list: Vec3[][] = [
          cleanPath([...pre, alongX ? midA : midB, ...suf]),
          cleanPath([...pre, alongX ? midB : midA, ...suf]),
        ]
        const bxLo = xzBounds?.minX ?? roofEnvelope.bounds.minX
        const bxHi = xzBounds?.maxX ?? roofEnvelope.bounds.maxX
        const bzLo = xzBounds?.minZ ?? roofEnvelope.bounds.minZ
        const bzHi = xzBounds?.maxZ ?? roofEnvelope.bounds.maxZ
        const midRidgeX = round2((bxLo + bxHi) * 0.5)
        const midRidgeZ = round2((bzLo + bzHi) * 0.5)

        const candBridgeXs: number[] = [midRidgeX]
        const candBridgeZs: number[] = [midRidgeZ]
        const pushBridge = (arr: number[], v: number, lo: number, hi: number) => {
          if (v < lo + 0.15 || v > hi - 0.15) return
          const rv = round2(v)
          if (!arr.some((e) => Math.abs(e - rv) < 0.2)) arr.push(rv)
        }
        if (roofEnvelope.ridgeSpines?.xs) {
          for (const rx of roofEnvelope.ridgeSpines.xs) {
            pushBridge(candBridgeXs, rx, bxLo, bxHi)
            pushBridge(candBridgeXs, rx + 0.72, bxLo, bxHi)
            pushBridge(candBridgeXs, rx - 0.72, bxLo, bxHi)
            pushBridge(candBridgeXs, rx + 1.15, bxLo, bxHi)
            pushBridge(candBridgeXs, rx - 1.15, bxLo, bxHi)
          }
        }
        if (roofEnvelope.ridgeSpines?.zs) {
          for (const rz of roofEnvelope.ridgeSpines.zs) {
            pushBridge(candBridgeZs, rz, bzLo, bzHi)
            pushBridge(candBridgeZs, rz + 0.72, bzLo, bzHi)
            pushBridge(candBridgeZs, rz - 0.72, bzLo, bzHi)
            pushBridge(candBridgeZs, rz + 1.15, bzLo, bzHi)
            pushBridge(candBridgeZs, rz - 1.15, bzLo, bzHi)
          }
        }
        if (interiorCorridorSpines?.xs) {
          for (const sx of interiorCorridorSpines.xs.slice(0, 6)) pushBridge(candBridgeXs, sx, bxLo, bxHi)
        }
        if (interiorCorridorSpines?.zs) {
          for (const sz of interiorCorridorSpines.zs.slice(0, 6)) pushBridge(candBridgeZs, sz, bzLo, bzHi)
        }
        const midFZ = (fRun.z + tRun.z) * 0.5
        const midFX = (fRun.x + tRun.x) * 0.5
        candBridgeXs.sort(
          (a, b) =>
            Math.min(rafterAt(b, fRun.z), rafterAt(b, midFZ), rafterAt(b, tRun.z)) -
            Math.min(rafterAt(a, fRun.z), rafterAt(a, midFZ), rafterAt(a, tRun.z)),
        )
        candBridgeZs.sort(
          (a, b) =>
            Math.min(rafterAt(fRun.x, b), rafterAt(midFX, b), rafterAt(tRun.x, b)) -
            Math.min(rafterAt(fRun.x, a), rafterAt(midFX, a), rafterAt(tRun.x, a)),
        )
        for (const sx of candBridgeXs.slice(0, 8)) {
          const bridgeY = Math.max(
            effCruiseY,
            localSafeAboveJoistsY(sx, fRun.z),
            localSafeAboveJoistsY(sx, midFZ),
            localSafeAboveJoistsY(sx, tRun.z),
          )
          list.push(cleanPath([...pre, [fRun.x, bridgeY, fRun.z], [sx, bridgeY, fRun.z], [sx, bridgeY, tRun.z], [tRun.x, bridgeY, tRun.z], ...suf]))
          if (highestAtticJoistSafeY > bridgeY + 0.04) {
            const hiY = highestAtticJoistSafeY
            list.push(cleanPath([...pre, [fRun.x, hiY, fRun.z], [sx, hiY, fRun.z], [sx, hiY, tRun.z], [tRun.x, hiY, tRun.z], ...suf]))
          }
        }
        for (const sz of candBridgeZs.slice(0, 8)) {
          const bridgeY = Math.max(
            effCruiseY,
            localSafeAboveJoistsY(fRun.x, sz),
            localSafeAboveJoistsY(midFX, sz),
            localSafeAboveJoistsY(tRun.x, sz),
          )
          list.push(cleanPath([...pre, [fRun.x, bridgeY, fRun.z], [fRun.x, bridgeY, sz], [tRun.x, bridgeY, sz], [tRun.x, bridgeY, tRun.z], ...suf]))
          if (highestAtticJoistSafeY > bridgeY + 0.04) {
            const hiY = highestAtticJoistSafeY
            list.push(cleanPath([...pre, [fRun.x, hiY, fRun.z], [fRun.x, hiY, sz], [tRun.x, hiY, sz], [tRun.x, hiY, tRun.z], ...suf]))
          }
        }
        // Cross-gable T-bridge (Z-ridge -> X-ridge -> Z-ridge, e.g. Z=-8.45 -> X=5.4 -> Z=-3.2) when endpoints sit in separate intersecting gables!
        const topRX = (roofEnvelope.ridgeSpines?.xs ?? []).slice(0, 2)
        const topRZ = (roofEnvelope.ridgeSpines?.zs ?? []).slice(0, 2)
        const floorToY =
          !tInb.clearAtPt && to[1] <= 0.36 ? round2(Math.max(0.08, Math.min(0.11, to[1]))) : null
        const floorFromY =
          !fInb.clearAtPt && from[1] <= 0.36 ? round2(Math.max(0.08, Math.min(0.11, from[1]))) : null
        for (const rx of topRX) {
          for (const rz of topRZ) {
            const tBridgeY = Math.max(
              effCruiseY,
              localSafeAboveJoistsY(rx, rz),
              localSafeAboveJoistsY(rx, tRun.z),
              localSafeAboveJoistsY(fRun.x, rz),
            )
            const emitTBridge = (rxUse: number) => {
              const zNeck =
                Math.abs(fRun.z - rz) > 4.2 ? round2(rz + Math.sign(fRun.z - rz) * 3.6) : null
              if (zNeck !== null && floorToY !== null) {
                list.push(
                  cleanPath([
                    ...pre,
                    [fRun.x, tBridgeY, fRun.z],
                    [fRun.x, tBridgeY, zNeck],
                    [rxUse, tBridgeY, zNeck],
                    [rxUse, tBridgeY, rz],
                    [to[0], tBridgeY, rz],
                    [to[0], floorToY, rz],
                    [to[0], floorToY, to[2]],
                    to,
                  ]),
                )
              }
              list.push(cleanPath([...pre, [fRun.x, tBridgeY, fRun.z], [fRun.x, tBridgeY, rz], [rxUse, tBridgeY, rz], [rxUse, tBridgeY, tRun.z], [tRun.x, tBridgeY, tRun.z], ...suf]))
              list.push(cleanPath([...pre, [fRun.x, tBridgeY, fRun.z], [rxUse, tBridgeY, fRun.z], [rxUse, tBridgeY, rz], [tRun.x, tBridgeY, rz], [tRun.x, tBridgeY, tRun.z], ...suf]))
              if (floorToY !== null) {
                list.push(
                  cleanPath([
                    ...pre,
                    [fRun.x, tBridgeY, fRun.z],
                    [rxUse, tBridgeY, fRun.z],
                    [rxUse, tBridgeY, rz],
                    [to[0], tBridgeY, rz],
                    [to[0], floorToY, rz],
                    [to[0], floorToY, to[2]],
                    to,
                  ]),
                )
              }
              if (floorFromY !== null) {
                list.push(
                  cleanPath([
                    from,
                    [from[0], floorFromY, from[2]],
                    [from[0], floorFromY, rz],
                    [from[0], tBridgeY, rz],
                    [rxUse, tBridgeY, rz],
                    [rxUse, tBridgeY, tRun.z],
                    [tRun.x, tBridgeY, tRun.z],
                    ...suf,
                  ]),
                )
              }
            }
            emitTBridge(rx)
            for (const off of [0.78, -0.78]) {
              const rxo = round2(rx + off)
              if (rxo > bxLo + 0.2 && rxo < bxHi - 0.2) {
                emitTBridge(rxo)
              }
            }
          }
        }
        return list
      }

      const isFallbackClear = (c: ReadonlyArray<Vec3>): boolean =>
        withinXzBounds(c) &&
        pathClearOfRoof(c, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
        pathClearOfCeilingJoists(c, roofEnvelope, ductHalfV, ductHalfH) &&
        (!footprintContains || !pathCrossesOutdoorVoid(c, footprintContains, 0.5))

      const cacheAndReturn = (res: Vec3[]): Vec3[] => {
        atticFallbackCache.set(fbKey, res)
        return res
      }

      const isConcealedAndClear = (c: ReadonlyArray<Vec3>): boolean =>
        isFallbackClear(c) && isConcealedOk(c)

      const cruiseTiers = dedupYs([
        ...(effY > atticJoistTopSafeY + 0.025 ? [effY] : []),
        ...(highestAtticJoistSafeY > atticJoistTopSafeY + 0.025 && highestAtticJoistSafeY > effY + 0.025
          ? [highestAtticJoistSafeY]
          : []),
        atticJoistTopSafeY,
      ])
      let firstClearConcealed: Vec3[] | null = null
      let firstClashFreeAny: Vec3[] | null = null
      let firstClearAny: Vec3[] | null = null
      let firstRawCands: Vec3[][] | null = null
      const seenFbKeys = new Set<string>()
      for (const tierY of cruiseTiers) {
        const cands = buildCandidatesForCruise(tierY)
        if (!firstRawCands) firstRawCands = cands
        for (const c of cands) {
          const fk = pathKey(c)
          if (seenFbKeys.has(fk)) continue
          seenFbKeys.add(fk)
          if (isFallbackClear(c)) {
            const clashFree = checkClashes(c).length <= irreducibleEndpointClashes
            const conc = isConcealedOk(c)
            if (clashFree && conc) return cacheAndReturn(c)
            if (conc && !firstClearConcealed) firstClearConcealed = c
            if (clashFree && !firstClashFreeAny) firstClashFreeAny = c
            if (!firstClearAny) firstClearAny = c
          }
        }
      }
      if (firstClearConcealed) return cacheAndReturn(firstClearConcealed)
      if (firstClashFreeAny) return cacheAndReturn(firstClashFreeAny)
      if (firstClearAny) return cacheAndReturn(firstClearAny)

      const dipValleyIfNeeded = (raw: ReadonlyArray<Vec3>): Vec3[] | null => {
        const dipped = dipValleySegments(raw)
        if (!isFallbackClear(dipped)) return null
        return dipped
      }

      for (const raw of (firstRawCands ?? []).slice(0, 6)) {
        const dipped = dipValleyIfNeeded(raw)
        if (dipped) {
          const clashFree = checkClashes(dipped).length <= irreducibleEndpointClashes
          const conc = isConcealedOk(dipped)
          if (clashFree && conc) return cacheAndReturn(dipped)
          if (conc && !firstClearConcealed) firstClearConcealed = dipped
          if (clashFree && !firstClashFreeAny) firstClashFreeAny = dipped
          if (!firstClearAny) firstClearAny = dipped
        }
      }
      void isConcealedAndClear
      if (firstClearConcealed) return cacheAndReturn(firstClearConcealed)
      if (firstClashFreeAny) return cacheAndReturn(firstClashFreeAny)
      if (firstClearAny) return cacheAndReturn(firstClearAny)

      // If no high-attic corridor can clear a low multi-gable / hip roof, drop cleanly below the ceiling-joist soffit
      const soffitFallback = cleanPath([
        from,
        [from[0], belowJoistSoffitY, from[2]],
        alongX ? [to[0], belowJoistSoffitY, from[2]] : [from[0], belowJoistSoffitY, to[2]],
        [to[0], belowJoistSoffitY, to[2]],
        to,
      ])
      if (
        isFallbackClear(soffitFallback) &&
        checkClashes(soffitFallback).length <= irreducibleEndpointClashes &&
        isConcealedOk(soffitFallback)
      ) {
        return cacheAndReturn(soffitFallback)
      }

      return cacheAndReturn(firstRawCands?.[0] ?? [from, to])
    }

    const buildDroppedPath = (rawPts: Vec3[], effTargetY: number): Vec3[] => {
      if (rawPts.length < 2) return cleanPath(rawPts)
      const outPts: Vec3[] = []
      const first = rawPts[0]!
      outPts.push(first)
      const hasHoriz = rawPts.some((p) => Math.hypot(p[0] - first[0], p[2] - first[2]) > 0.02)
      const startDropY = Math.min(first[1], effTargetY)
      if (hasHoriz && Math.abs(first[1] - startDropY) > 0.02) {
        outPts.push([first[0], startDropY, first[2]])
      }
      for (let idx = 1; idx < rawPts.length - 1; idx++) {
        const p = rawPts[idx]!
        outPts.push([p[0], Math.min(p[1], effTargetY), p[2]])
      }
      const last = rawPts[rawPts.length - 1]!
      const prev = outPts[outPts.length - 1]!
      if (Math.hypot(last[0] - prev[0], last[2] - prev[2]) > 0.02) {
        const travelY = Math.min(prev[1], effTargetY)
        if (Math.abs(prev[1] - travelY) > 0.02) outPts.push([prev[0], travelY, prev[2]])
        if (Math.abs(last[1] - travelY) > 0.02) outPts.push([last[0], travelY, last[2]])
      }
      outPts.push(last)
      return cleanPath(outPts)
    }

    const dropToSoffit = (rawPts: Vec3[], targetY: number): Vec3[] => {
      if (enforceTrueAtticFloor) {
        const atticPath = buildAtticAboveJoistFallback(Math.max(atticJoistTopSafeY, targetY))
        const atticClear =
          withinXzBounds(atticPath) &&
          (!footprintContains || !pathCrossesOutdoorVoid(atticPath, footprintContains, 0.5)) &&
          pathClearOfRoof(atticPath, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
          pathClearOfCeilingJoists(atticPath, roofEnvelope, ductHalfV, ductHalfH)
        const atticClashes = checkClashes(atticPath).length
        const atticConcealed = isConcealedOk(atticPath)
        if (atticClear && atticClashes <= irreducibleEndpointClashes && atticConcealed) {
          return atticPath
        }
        const soffitCand = buildDroppedPath(rawPts, Math.min(targetY, belowJoistSoffitY))
        const soffitClear =
          withinXzBounds(soffitCand) &&
          (!footprintContains || !pathCrossesOutdoorVoid(soffitCand, footprintContains, 0.5)) &&
          pathClearOfRoof(soffitCand, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
          pathClearOfCeilingJoists(soffitCand, roofEnvelope, ductHalfV, ductHalfH)
        if (
          soffitClear &&
          checkClashes(soffitCand).length <= irreducibleEndpointClashes &&
          (isConcealedOk(soffitCand) || !atticClear)
        ) {
          return soffitCand
        }
        if (atticClear && (atticClashes <= irreducibleEndpointClashes || !soffitClear)) {
          return atticPath
        }
        if (soffitClear && !atticClear) {
          return soffitCand
        }
        const atticDropCand = buildDroppedPath(rawPts, belowJoistSoffitY)
        return atticClashes <= checkClashes(atticDropCand).length && atticClear
          ? atticPath
          : atticDropCand
      }
      return buildDroppedPath(rawPts, Math.min(targetY, belowJoistSoffitY))
    }

    // Check whether the geometric centerline has attic headroom at y; on twin-gable / multi-ridge roofs
    // the geometric center can sit in a low valley cricket while off-center wings have full gable headroom.
    const centerPerpCheckX = alongX ? (from[0] + to[0]) / 2 : roofEnvelope.center
    const centerPerpCheckZ = alongX ? roofEnvelope.center : (from[2] + to[2]) / 2
    const centerRoofY = rafterAt(centerPerpCheckX, centerPerpCheckZ)
    const centerIsLowValley = centerRoofY < y + ductHalfV + rafterDirectClearM

    const findNearestLocalSafePerp = (pt: Vec3): number | null => {
      const pMin = alongX ? (xzBounds?.minZ ?? roofEnvelope.bounds.minZ) : (xzBounds?.minX ?? roofEnvelope.bounds.minX)
      const pMax = alongX ? (xzBounds?.maxZ ?? roofEnvelope.bounds.maxZ) : (xzBounds?.maxX ?? roofEnvelope.bounds.maxX)
      const ptPerp = alongX ? pt[2] : pt[0]
      let bestPerp: number | null = null
      let bestDist = Number.POSITIVE_INFINITY
      const samples = 24
      for (let i = 0; i <= samples; i++) {
        const cand = round2(pMin + ((pMax - pMin) * i) / samples)
        const sx = alongX ? pt[0] : cand
        const sz = alongX ? cand : pt[2]
        const ry = rafterAt(sx, sz)
        if (ry >= y + ductHalfV + rafterDirectClearM + 0.01) {
          const d = Math.abs(cand - ptPerp)
          if (d < bestDist) {
            bestDist = d
            bestPerp = cand
          }
        }
      }
      return bestPerp
    }

    if (centerIsLowValley) {
      const fLocal = findNearestLocalSafePerp(from)
      const tLocal = findNearestLocalSafePerp(to)
      if (fLocal !== null && tLocal !== null) {
        const valleyOut: Vec3[] = [from]
        if (Math.abs(fromPerp - fLocal) > 0.02) {
          valleyOut.push([from[0], fromSafeY, from[2]])
          valleyOut.push(alongX ? [from[0], fromSafeY, fLocal] : [fLocal, fromSafeY, from[2]])
          valleyOut.push(alongX ? [from[0], y, fLocal] : [fLocal, y, from[2]])
        } else {
          valleyOut.push([from[0], y, from[2]])
        }
        const midCorner: Vec3 = alongX ? [to[0], y, fLocal] : [fLocal, y, to[2]]
        valleyOut.push(midCorner)
        if (Math.abs(tLocal - fLocal) > 0.05) {
          const endWingPt: Vec3 = alongX ? [to[0], y, tLocal] : [tLocal, y, to[2]]
          const crossSeg: Vec3[] = [midCorner, endWingPt]
          if (!pathClearOfRoof(crossSeg, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH)) {
            const dippedValley = dipValleySegments([midCorner, endWingPt])
            for (let di = 1; di < dippedValley.length - 1; di++) {
              valleyOut.push(dippedValley[di]!)
            }
          }
          valleyOut.push(endWingPt)
        }
        if (Math.abs(toPerp - tLocal) > 0.02) {
          valleyOut.push(alongX ? [to[0], toSafeY, tLocal] : [tLocal, toSafeY, to[2]])
          valleyOut.push([to[0], toSafeY, to[2]])
        } else {
          valleyOut.push([to[0], y, to[2]])
        }
        valleyOut.push(to)
        const valleyStepped = cleanPath(valleyOut)
        if (
          withinXzBounds(valleyStepped) &&
          pathClearOfRoof(valleyStepped, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
          pathClearOfCeilingJoists(valleyStepped, roofEnvelope, ductHalfV, ductHalfH) &&
          (!footprintContains || !pathCrossesOutdoorVoid(valleyStepped, footprintContains, 0.5)) &&
          (!enforceTrueAtticFloor || isConcealedOk(valleyStepped))
        ) {
          return valleyStepped
        }
      }
    }

    if (safeHalf < 0.15 || (fromPerp < lo && toPerp < lo) || (fromPerp > hi && toPerp > hi)) {
      if (enforceTrueAtticFloor) {
        const atticLow = buildAtticAboveJoistFallback(atticJoistTopSafeY)
        if (
          withinXzBounds(atticLow) &&
          pathClearOfRoof(atticLow, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
          pathClearOfCeilingJoists(atticLow, roofEnvelope, ductHalfV, ductHalfH) &&
          (!footprintContains || !pathCrossesOutdoorVoid(atticLow, footprintContains, 0.5))
        ) {
          return atticLow
        }
      }
      return dropToSoffit(pts, Math.min(fromSafeY, toSafeY, fallbackLowY))
    }

    const clampPerp = (v: number): number => {
      let c = Math.max(lo, Math.min(hi, v))
      if (xzBounds) {
        c = alongX
          ? Math.max(xzBounds.minZ, Math.min(xzBounds.maxZ, c))
          : Math.max(xzBounds.minX, Math.min(xzBounds.maxX, c))
      }
      return round2(c)
    }

    const fCorr = clampPerp(fromPerp)
    const tCorr = clampPerp(toPerp)
    const out: Vec3[] = [from]
    if (Math.abs(fromPerp - fCorr) > 0.02) {
      out.push([from[0], fromSafeY, from[2]])
      out.push(alongX ? [from[0], fromSafeY, fCorr] : [fCorr, fromSafeY, from[2]])
      out.push(alongX ? [from[0], y, fCorr] : [fCorr, y, from[2]])
    } else {
      out.push([from[0], y, from[2]])
    }

    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i]!
      if (p[1] <= roofEnvelope.wallH + 0.05) continue
      const px = alongX ? p[0] : clampPerp(p[0])
      const pz = alongX ? clampPerp(p[2]) : p[2]
      out.push([px, y, pz])
    }

    if (Math.abs(toPerp - tCorr) > 0.02) {
      out.push(alongX ? [to[0], y, tCorr] : [tCorr, y, to[2]])
      out.push(alongX ? [to[0], toSafeY, tCorr] : [tCorr, toSafeY, to[2]])
      out.push([to[0], toSafeY, to[2]])
    } else {
      out.push([to[0], y, to[2]])
    }
    out.push(to)
    const stepped = cleanPath(out)
    if (
      pathClearOfRoof(stepped, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
      pathClearOfCeilingJoists(stepped, roofEnvelope, ductHalfV, ductHalfH) &&
      (!enforceTrueAtticFloor || isConcealedOk(stepped))
    ) {
      return stepped
    }
    if (enforceTrueAtticFloor) {
      const atticStepped = buildAtticAboveJoistFallback(y)
      if (
        withinXzBounds(atticStepped) &&
        pathClearOfRoof(atticStepped, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
        pathClearOfCeilingJoists(atticStepped, roofEnvelope, ductHalfV, ductHalfH) &&
        (!footprintContains || !pathCrossesOutdoorVoid(atticStepped, footprintContains, 0.5))
      ) {
        return atticStepped
      }
    }

    const hipCenterAlong = alongX
      ? (roofEnvelope.bounds.minX + roofEnvelope.bounds.maxX) / 2
      : (roofEnvelope.bounds.minZ + roofEnvelope.bounds.maxZ) / 2
    const pullTowardHipInterior = (pt: Vec3): Vec3 => {
      let cx = alongX ? pt[0] : clampPerp(pt[0])
      let cz = alongX ? clampPerp(pt[2]) : pt[2]
      for (let step = 0; step < 12; step++) {
        const minR = rafterAt(cx, cz)
        if (minR >= y + ductHalfV + rafterDirectClearM) break
        if (alongX) {
          cx = round2(cx + (hipCenterAlong - cx) * 0.28)
        } else {
          cz = round2(cz + (hipCenterAlong - cz) * 0.28)
        }
        if (xzBounds) {
          cx = Math.max(xzBounds.minX, Math.min(xzBounds.maxX, cx))
          cz = Math.max(xzBounds.minZ, Math.min(xzBounds.maxZ, cz))
        }
      }
      return [cx, y, cz]
    }
    const fIn = pullTowardHipInterior(from)
    const tIn = pullTowardHipInterior(to)
    const hipSubY = fallbackLowY
    const hipCandidates: Vec3[][] = [
      cleanPath([
        from,
        [from[0], hipSubY, from[2]],
        [fIn[0], hipSubY, from[2]],
        [fIn[0], hipSubY, fIn[2]],
        fIn,
        [tIn[0], y, fIn[2]],
        tIn,
        [tIn[0], hipSubY, tIn[2]],
        [to[0], hipSubY, tIn[2]],
        [to[0], hipSubY, to[2]],
        to,
      ]),
      cleanPath([
        from,
        [from[0], hipSubY, from[2]],
        [from[0], hipSubY, fIn[2]],
        [fIn[0], hipSubY, fIn[2]],
        fIn,
        [fIn[0], y, tIn[2]],
        tIn,
        [tIn[0], hipSubY, tIn[2]],
        [tIn[0], hipSubY, to[2]],
        [to[0], hipSubY, to[2]],
        to,
      ]),
    ]
    for (const hc of hipCandidates) {
      if (
        withinXzBounds(hc) &&
        pathClearOfRoof(hc, roofEnvelope, ductHalfV, roofClearMarginM, ductHalfH) &&
        pathClearOfCeilingJoists(hc, roofEnvelope, ductHalfV, ductHalfH) &&
        (!footprintContains || !pathCrossesOutdoorVoid(hc, footprintContains, 0.5))
      ) {
        return hc
      }
    }
    return dropToSoffit(pts, fallbackLowY)
  }

  const buildCandAtY = (mode: 'x' | 'z' | 'diag' | 'ux' | 'uz', offsetM: number, rawY: number): Vec3[] => {
    const y = clampY(rawY)
    const sP: Vec3 = [from[0], y, from[2]]
    const eP: Vec3 = [to[0], y, to[2]]
    let raw: Vec3[]
    if (mode === 'ux') {
      raw = cleanPath([from, sP, [from[0] + offsetM, y, from[2]], [from[0] + offsetM, y, to[2]], eP, to])
    } else if (mode === 'uz') {
      raw = cleanPath([from, sP, [from[0], y, from[2] + offsetM], [to[0], y, from[2] + offsetM], eP, to])
    } else if (mode === 'diag') {
      if (Math.abs(offsetM) < 1e-4) raw = cleanPath([from, sP, eP, to])
      else {
        const mx = (from[0] + to[0]) / 2 + offsetM
        const mz = (from[2] + to[2]) / 2 - offsetM
        raw = cleanPath([from, sP, [mx, y, mz], eP, to])
      }
    } else if (mode === 'x') {
      raw = cleanPath([from, sP, [to[0] + offsetM, y, from[2] + offsetM], eP, to])
    } else {
      raw = cleanPath([from, sP, [from[0] + offsetM, y, to[2] + offsetM], eP, to])
    }
    return stepUnderRoof(raw, y)
  }

  const buildCand = (mode: 'x' | 'z' | 'diag' | 'ux' | 'uz', offsetM = 0, yOffset = 0): Vec3[] =>
    buildCandAtY(mode, offsetM, plenumY + yOffset)

  const safeDoglegLateralY = (endY: number, cruiseY: number): number => {
    if (!roofEnvelope?.joistPlanes || roofEnvelope.joistPlanes.length === 0) return endY
    if (endY > belowJoistSoffitY + 0.005 && endY < atticJoistTopSafeY - 0.005) {
      return cruiseY >= atticJoistTopSafeY - 0.01 ? atticJoistTopSafeY : belowJoistSoffitY
    }
    return endY
  }

  const buildDogleg = (
    sx: number,
    sz: number,
    ex: number,
    ez: number,
    y: number,
    mode: 'x' | 'z' | 'diag',
  ): Vec3[] => {
    const pts: Vec3[] = [from]
    if (Math.hypot(sx - from[0], sz - from[2]) > 0.02) {
      const fLatY = safeDoglegLateralY(from[1], y)
      if (Math.abs(fLatY - from[1]) > 0.01) pts.push([from[0], fLatY, from[2]])
      if (!allowDiagonalBranch && Math.abs(sx - from[0]) > 0.02 && Math.abs(sz - from[2]) > 0.02) {
        pts.push([sx, fLatY, from[2]])
      }
      pts.push([sx, fLatY, sz])
    }
    pts.push([sx, y, sz])
    if (mode === 'x') {
      pts.push([ex, y, sz])
    } else if (mode === 'z') {
      pts.push([sx, y, ez])
    }
    pts.push([ex, y, ez])
    if (Math.hypot(ex - to[0], ez - to[2]) > 0.02) {
      const tLatY = safeDoglegLateralY(to[1], y)
      pts.push([ex, tLatY, ez])
      if (!allowDiagonalBranch && Math.abs(ex - to[0]) > 0.02 && Math.abs(ez - to[2]) > 0.02) {
        pts.push([ex, tLatY, to[2]])
      }
      if (Math.abs(tLatY - to[1]) > 0.01) pts.push([to[0], tLatY, to[2]])
    }
    pts.push(to)
    return stepUnderRoof(cleanPath(pts), y)
  }

  const isFootprintOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !footprintContains ? true : !pathCrossesOutdoorVoid(cand, footprintContains, 0.5)

  const seenPaths = new Set<string>()
  const pathKey = (cand: ReadonlyArray<Vec3>): string =>
    cand.map((p) => `${Math.round(p[0] * 100)},${Math.round(p[1] * 100)},${Math.round(p[2] * 100)}`).join(';')

  const primary = buildCand(allowDiagonalBranch ? 'diag' : 'x', 0, 0)
  seenPaths.add(pathKey(primary))
  let bestPath = primary
  let bestClashes = checkClashes(primary)
  let bestRoofOk = isRoofOk(primary)
  let bestJoistOk = isJoistOk(primary)
  let bestInBounds = withinXzBounds(primary)
  let bestFootprintOk = isFootprintOk(primary)
  let bestConcealedOk = isConcealedOk(primary)
  let detoured = false

  const isDone = (): boolean =>
    bestRoofOk &&
    bestJoistOk &&
    bestInBounds &&
    bestFootprintOk &&
    bestClashes.length <= irreducibleEndpointClashes &&
    bestConcealedOk

  const tryCandidate = (cand: Vec3[]): boolean => {
    const candInBounds = withinXzBounds(cand)
    if (bestInBounds && !candInBounds) return false
    const key = pathKey(cand)
    if (seenPaths.has(key)) return false
    seenPaths.add(key)

    const candFootprintOk = isFootprintOk(cand)
    if (candInBounds === bestInBounds && bestFootprintOk && !candFootprintOk) return false
    const candRoofOk = isRoofOk(cand)
    if (candInBounds === bestInBounds && bestFootprintOk === candFootprintOk && bestRoofOk && !candRoofOk) return false
    const candJoistOk = isJoistOk(cand)
    if (
      candInBounds === bestInBounds &&
      bestFootprintOk === candFootprintOk &&
      candRoofOk === bestRoofOk &&
      bestJoistOk &&
      !candJoistOk
    ) {
      return false
    }
    const c = checkClashes(cand)
    if (
      candInBounds === bestInBounds &&
      candFootprintOk === bestFootprintOk &&
      candRoofOk === bestRoofOk &&
      candJoistOk === bestJoistOk &&
      c.length > bestClashes.length
    ) {
      return false
    }
    const candConcealedOk = isConcealedOk(cand)
    const better =
      (!bestInBounds && candInBounds) ||
      (candInBounds === bestInBounds && !bestFootprintOk && candFootprintOk) ||
      (candInBounds === bestInBounds && candFootprintOk === bestFootprintOk && !bestRoofOk && candRoofOk) ||
      (candInBounds === bestInBounds &&
        candFootprintOk === bestFootprintOk &&
        candRoofOk === bestRoofOk &&
        !bestJoistOk &&
        candJoistOk) ||
      (candInBounds === bestInBounds &&
        candFootprintOk === bestFootprintOk &&
        candRoofOk === bestRoofOk &&
        candJoistOk === bestJoistOk &&
        c.length < bestClashes.length) ||
      (candInBounds === bestInBounds &&
        candFootprintOk === bestFootprintOk &&
        candRoofOk === bestRoofOk &&
        candJoistOk === bestJoistOk &&
        c.length === bestClashes.length &&
        !bestConcealedOk &&
        candConcealedOk)
    if (better) {
      bestPath = cand
      bestClashes = c
      bestRoofOk = candRoofOk
      bestJoistOk = candJoistOk
      bestInBounds = candInBounds
      bestFootprintOk = candFootprintOk
      bestConcealedOk = candConcealedOk
      detoured = true
      if (isDone()) return true
    }
    return false
  }

  if (!isDone()) {
    // When primary crosses a concave outdoor void (e.g. U-shaped courtyard or L-notch),
    // immediately try the alternative L-bend AND 2-bend / 3-bend interior wing corridor spines first!
    if (footprintContains && !bestFootprintOk) {
      const baseY = clampY(plenumY)
      const spineYs = dedupYs([
        plenumY,
        plenumY + 0.35,
        ...(enforceTrueAtticFloor ? [atticJoistTopSafeY] : hasPitchedRoof ? [roofSoffitY] : []),
        ...(!enforceTrueAtticFloor ? [plenumY - 0.18] : []),
      ])
      const spineZs: number[] = []
      const spineXs: number[] = []
      const pushUnique = (arr: number[], v: number) => {
        const rv = round2(v)
        if (!arr.some((e) => Math.abs(e - rv) < 0.2)) arr.push(rv)
      }
      if (interiorCorridorSpines?.zs) {
        for (const z of interiorCorridorSpines.zs) pushUnique(spineZs, z)
      }
      if (interiorCorridorSpines?.xs) {
        for (const x of interiorCorridorSpines.xs) pushUnique(spineXs, x)
      }
      if (xzBounds) {
        const steps = 7
        for (let i = 1; i <= steps; i++) {
          const frac = i / (steps + 1)
          pushUnique(spineZs, xzBounds.minZ + (xzBounds.maxZ - xzBounds.minZ) * frac)
          pushUnique(spineXs, xzBounds.minX + (xzBounds.maxX - xzBounds.minX) * frac)
        }
      }
      const midZ = (from[2] + to[2]) / 2
      const midX = (from[0] + to[0]) / 2
      spineZs.sort((a, b) => Math.abs(a - midZ) - Math.abs(b - midZ))
      spineXs.sort((a, b) => Math.abs(a - midX) - Math.abs(b - midX))

      // Try alternative L-bends first at baseY
      tryCandidate(buildCandAtY('z', 0, baseY))
      if (!isDone()) tryCandidate(buildCandAtY('x', 0, baseY))

      // 2-bend interior wing corridor detours: route via connecting Z spine or X spine
      if (!isDone()) {
        for (const y of spineYs) {
          for (const sz of spineZs) {
            const cand = stepUnderRoof(
              cleanPath([from, [from[0], y, from[2]], [from[0], y, sz], [to[0], y, sz], [to[0], y, to[2]], to]),
              y,
            )
            if (tryCandidate(cand)) break
          }
          if (isDone()) break
          for (const sx of spineXs) {
            const cand = stepUnderRoof(
              cleanPath([from, [from[0], y, from[2]], [sx, y, from[2]], [sx, y, to[2]], [to[0], y, to[2]], to]),
              y,
            )
            if (tryCandidate(cand)) break
          }
          if (isDone()) break
        }
      }

      // 3-bend stepped corridor detours (handles offset/stepped U or S wings when 2-bend isn't enough)
      if (!bestFootprintOk) {
        const compactXs = spineXs.slice(0, 6)
        const compactZs = spineZs.slice(0, 6)
        for (const y of spineYs.slice(0, 2)) {
          for (const sx of compactXs) {
            for (const sz of compactZs) {
              const c1 = stepUnderRoof(
                cleanPath([
                  from,
                  [from[0], y, from[2]],
                  [from[0], y, sz],
                  [sx, y, sz],
                  [sx, y, to[2]],
                  [to[0], y, to[2]],
                  to,
                ]),
                y,
              )
              if (tryCandidate(c1)) break
              const c2 = stepUnderRoof(
                cleanPath([
                  from,
                  [from[0], y, from[2]],
                  [sx, y, from[2]],
                  [sx, y, sz],
                  [to[0], y, sz],
                  [to[0], y, to[2]],
                  to,
                ]),
                y,
              )
              if (tryCandidate(c2)) break
            }
            if (isDone()) break
          }
          if (isDone()) break
        }
      }
    }

    // Lazy candidate thunks: keep all above-joist attic hops & lateral detours FIRST when `enforceTrueAtticFloor`,
    // deferring below-ceiling soffit drops (`roofSoffitY`, negative drops below `atticJoistTopSafeY`) until after
    // obstacle-hugging attic bypasses, riser doglegs, and Layer 2 legal-cavity routing!
    const atticLowDrop = enforceTrueAtticFloor && plenumY > atticJoistTopSafeY + 0.025
      ? round2(atticJoistTopSafeY - plenumY)
      : null
    const highPlenumBuilders: Array<() => Vec3[]> = isDone()
      ? []
      : [
          () => buildCand('z', 0, 0),
          () => buildCand('x', 0, 0),
          ...(atticLowDrop !== null
            ? [
                () => buildCand('x', 0, atticLowDrop),
                () => buildCand('z', 0, atticLowDrop),
                () => buildCand('ux', 0.65, atticLowDrop),
                () => buildCand('ux', -0.65, atticLowDrop),
                () => buildCand('uz', 0.65, atticLowDrop),
                () => buildCand('uz', -0.65, atticLowDrop),
                () => buildCand('ux', 1.2, atticLowDrop),
                () => buildCand('ux', -1.2, atticLowDrop),
                () => buildCand('uz', 1.2, atticLowDrop),
                () => buildCand('uz', -1.2, atticLowDrop),
              ]
            : []),
          ...(allowDiagonalBranch ? [() => buildCand('diag', 0, 0.35)] : []),
          () => buildCand('x', 0, 0.22),
          () => buildCand('z', 0, 0.22),
          () => buildCand('x', 0, 0.35),
          () => buildCand('z', 0, 0.35),
          ...(allowDiagonalBranch ? [() => buildCand('diag', 0, 0.55)] : []),
          () => buildCand('x', 0, 0.55),
          () => buildCand('z', 0, 0.55),
          () => buildCand('x', 0, 0.85),
          () => buildCand('z', 0, 0.85),
          () => buildCand('x', 0, 1.15),
          () => buildCand('z', 0, 1.15),
          () => buildCand('x', 0, 0.28),
          () => buildCand('z', 0, 0.28),
          () => buildCand('ux', 0.65, 0),
          () => buildCand('ux', -0.65, 0),
          () => buildCand('uz', 0.65, 0),
          () => buildCand('uz', -0.65, 0),
          () => buildCand('ux', 1.1, 0),
          () => buildCand('ux', -1.1, 0),
          () => buildCand('uz', 1.1, 0),
          () => buildCand('uz', -1.1, 0),
          () => buildCand('ux', 1.6, 0),
          () => buildCand('ux', -1.6, 0),
          () => buildCand('uz', 1.6, 0),
          () => buildCand('uz', -1.6, 0),
          () => buildCand('ux', 0.65, 0.35),
          () => buildCand('ux', -0.65, 0.35),
          () => buildCand('uz', 0.65, 0.35),
          () => buildCand('uz', -0.65, 0.35),
          ...(allowDiagonalBranch
            ? [
                () => buildCand('x', 0.65, 0),
                () => buildCand('x', -0.65, 0),
                () => buildCand('z', 0.65, 0),
                () => buildCand('z', -0.65, 0),
              ]
            : []),
          () => buildCand('ux', 1.6, 0.35),
          () => buildCand('ux', -1.6, 0.35),
          () => buildCand('uz', 1.6, 0.35),
          () => buildCand('uz', -1.6, 0.35),
          () => buildCand('ux', 2.4, 0.55),
          () => buildCand('ux', -2.4, 0.55),
          () => buildCand('uz', 2.4, 0.55),
          () => buildCand('uz', -2.4, 0.55),
          () => buildCand('ux', 3.5, 0.55),
          () => buildCand('ux', -3.5, 0.55),
          () => buildCand('uz', 3.5, 0.55),
          () => buildCand('uz', -3.5, 0.55),
          ...(allowDiagonalBranch
            ? [
                () => buildCand('diag', 0.85, 0),
                () => buildCand('diag', -0.85, 0),
                () => buildCand('diag', 0.85, 0.35),
                () => buildCand('diag', -0.85, 0.35),
                () => buildCand('diag', 1.4, 0.55),
                () => buildCand('diag', -1.4, 0.55),
              ]
            : []),
        ]

    const belowPlenumBuilders: Array<() => Vec3[]> = [
      () => buildCand('x', 0, -0.18),
      () => buildCand('z', 0, -0.18),
      () => buildCand('x', 0, -0.32),
      () => buildCand('z', 0, -0.32),
      ...(hasPitchedRoof
        ? [
            ...(allowDiagonalBranch ? [() => buildCandAtY('diag', 0, roofSoffitY)] : []),
            () => buildCandAtY('z', 0, roofSoffitY),
            () => buildCandAtY('x', 0, roofSoffitY),
            () => buildCandAtY('ux', 0.65, roofSoffitY),
            () => buildCandAtY('ux', -0.65, roofSoffitY),
            () => buildCandAtY('uz', 0.65, roofSoffitY),
            () => buildCandAtY('uz', -0.65, roofSoffitY),
            () => buildCandAtY('ux', 1.1, roofSoffitY),
            () => buildCandAtY('ux', -1.1, roofSoffitY),
            () => buildCandAtY('uz', 1.1, roofSoffitY),
            () => buildCandAtY('uz', -1.1, roofSoffitY),
            () => buildCandAtY('x', 0, roofSoffitY - 0.16),
            () => buildCandAtY('z', 0, roofSoffitY - 0.16),
            () => buildCandAtY('x', 0, roofSoffitY - 0.32),
            () => buildCandAtY('z', 0, roofSoffitY - 0.32),
          ]
        : []),
      () => buildCand('ux', 0.85, -0.25),
      () => buildCand('ux', -0.85, -0.25),
      () => buildCand('uz', 0.85, -0.25),
      () => buildCand('uz', -0.85, -0.25),
      () => buildCand('ux', 2.2, -0.25),
      () => buildCand('ux', -2.2, -0.25),
      () => buildCand('uz', 2.2, -0.25),
      () => buildCand('uz', -2.2, -0.25),
      () => buildCand('x', 0, -0.44),
      () => buildCand('z', 0, -0.44),
      () => buildCand('ux', 1.2, -0.44),
      () => buildCand('ux', -1.2, -0.44),
      () => buildCand('uz', 1.2, -0.44),
      () => buildCand('uz', -1.2, -0.44),
      () => buildCand('ux', 2.2, -0.44),
      () => buildCand('ux', -2.2, -0.44),
      () => buildCand('uz', 2.2, -0.44),
      () => buildCand('uz', -2.2, -0.44),
    ]

    for (const makeCand of highPlenumBuilders) {
      if (tryCandidate(makeCand())) break
    }
    if (!isDone() && !enforceTrueAtticFloor) {
      for (const makeCand of belowPlenumBuilders) {
        if (tryCandidate(makeCand())) break
      }
    }

    // Obstacle-hugging plenum bypasses (clear exact AABB bounds of blocking headers, vents, vaults, or trunks)
    if (!isDone()) {
      const basePlenumY = Math.round(clampY(plenumY) * 10000) / 10000
      const rawAtticCheckY = enforceTrueAtticFloor ? Math.max(basePlenumY, atticJoistTopSafeY) : basePlenumY
      const rawAtticBlockers = (): HvacObstacle[] => {
        const rawA = cleanPath([
          from,
          [from[0], rawAtticCheckY, from[2]],
          [to[0], rawAtticCheckY, from[2]],
          [to[0], rawAtticCheckY, to[2]],
          to,
        ])
        const rawB = cleanPath([
          from,
          [from[0], rawAtticCheckY, from[2]],
          [from[0], rawAtticCheckY, to[2]],
          [to[0], rawAtticCheckY, to[2]],
          to,
        ])
        const merged: HvacObstacle[] = []
        const seenIds = new Set<string>()
        for (const o of [...checkClashes(primary), ...checkClashes(rawA), ...checkClashes(rawB)]) {
          const k = o.nodeId ?? o.id
          if (!seenIds.has(k)) {
            seenIds.add(k)
            merged.push(o)
          }
        }
        return merged.slice(0, 6)
      }
      const initialBlockers = (() => {
        const merged: HvacObstacle[] = []
        const seenIds = new Set<string>()
        for (const o of [...bestClashes, ...rawAtticBlockers()]) {
          const k = o.nodeId ?? o.id
          if (!seenIds.has(k)) {
            seenIds.add(k)
            merged.push(o)
          }
        }
        return merged.slice(0, 6)
      })()
      const yAboveAll =
        initialBlockers.length > 0
          ? Math.max(plenumY, Math.max(...initialBlockers.map((o) => o.box.maxY)) + vClear)
          : plenumY
      // Multi-blocker envelope hop + 2-tier attic step (cruise at `yAboveAll` over high ridge trunks,
      // then step down inside the attic to `atticJoistTopSafeY` before entering a lower cross-gable eave/louver)
      if (initialBlockers.length > 0 && yAboveAll > basePlenumY + 0.02) {
        const yTop = clampY(yAboveAll)
        tryCandidate(stepUnderRoof(cleanPath([from, [from[0], yTop, from[2]], [to[0], yTop, from[2]], [to[0], yTop, to[2]], to]), yTop))
        if (!isDone()) {
          tryCandidate(stepUnderRoof(cleanPath([from, [from[0], yTop, from[2]], [from[0], yTop, to[2]], [to[0], yTop, to[2]], to]), yTop))
        }
        if (!isDone() && enforceTrueAtticFloor && yTop > atticJoistTopSafeY + 0.05) {
          const yLow = atticJoistTopSafeY
          const tInb = pullInboardAboveJoists([to[0], yTop, to[2]], yTop)
          const fInb = pullInboardAboveJoists([from[0], yTop, from[2]], yTop)
          const stepCands: Vec3[][] = [
            cleanPath([
              from,
              [from[0], yTop, from[2]],
              [from[0], yTop, to[2]],
              [tInb.x, yTop, to[2]],
              [tInb.x, yLow, to[2]],
              [to[0], yLow, to[2]],
              to,
            ]),
            cleanPath([
              from,
              [from[0], yTop, from[2]],
              [to[0], yTop, from[2]],
              [to[0], yTop, tInb.z],
              [to[0], yLow, tInb.z],
              [to[0], yLow, to[2]],
              to,
            ]),
            ...(Math.abs(fInb.x - from[0]) > 0.02 && Math.abs(fInb.z - from[2]) < 0.02
              ? [
                  cleanPath([
                    from,
                    [from[0], yLow, from[2]],
                    [fInb.x, yLow, from[2]],
                    [fInb.x, yTop, from[2]],
                    [fInb.x, yTop, to[2]],
                    ...(Math.abs(tInb.z - to[2]) < 0.02
                      ? [[tInb.x, yTop, to[2]], [tInb.x, yLow, to[2]], [to[0], yLow, to[2]]] as Vec3[]
                      : [[to[0], yTop, to[2]]] as Vec3[]),
                    to,
                  ]),
                ]
              : []),
            ...(Math.abs(fInb.z - from[2]) > 0.02 && Math.abs(fInb.x - from[0]) < 0.02
              ? [
                  cleanPath([
                    from,
                    [from[0], yLow, from[2]],
                    [from[0], yLow, fInb.z],
                    [from[0], yTop, fInb.z],
                    [to[0], yTop, fInb.z],
                    ...(Math.abs(tInb.x - to[0]) < 0.02
                      ? [[to[0], yTop, tInb.z], [to[0], yLow, tInb.z], [to[0], yLow, to[2]]] as Vec3[]
                      : [[to[0], yTop, to[2]]] as Vec3[]),
                    to,
                  ]),
                ]
              : []),
            ...(roofEnvelope?.ridgeSpines?.xs ?? []).slice(0, 3).map((rx) =>
              cleanPath([
                from,
                [from[0], yLow, from[2]],
                [rx, yLow, from[2]],
                [rx, yTop, from[2]],
                [rx, yTop, to[2]],
                [rx, yLow, to[2]],
                [to[0], yLow, to[2]],
                to,
              ]),
            ),
            ...(roofEnvelope?.ridgeSpines?.zs ?? []).slice(0, 3).map((rz) =>
              cleanPath([
                from,
                [from[0], yLow, from[2]],
                [from[0], yLow, rz],
                [from[0], yTop, rz],
                [to[0], yTop, rz],
                [to[0], yLow, rz],
                [to[0], yLow, to[2]],
                to,
              ]),
            ),
          ]
          const tryRoofSafeStep = (sc: Vec3[]): boolean =>
            isRoofOk(sc) && isJoistOk(sc) ? tryCandidate(sc) : false
          for (const sc of stepCands) {
            if (tryRoofSafeStep(sc)) break
          }
          // 2-stage attic under-then-over ridge bridge: rise at `from` only to `yLow` (passing *underneath* an elevated
          // ridge trunk), travel to a cross-gable ridge `rz` (or step laterally at `from[2]`), enter a clear shaft `bx`,
          // rise only to `oHopY` (above the low trunk blocking `yLow`), cross along `rz`, and drop back to `yLow`/`to[1]`.
          if (!isDone()) {
            const lowBlockers = initialBlockers.filter((o) => o.box.minY <= yLow + vClear)
            const hopTargets = (lowBlockers.length > 0 ? lowBlockers : initialBlockers).slice(0, 3)
            const rzs = (roofEnvelope?.ridgeSpines?.zs ?? []).slice(0, 3)
            for (const o of hopTargets) {
              const oHopY = clampY(round2(Math.max(plenumY, o.box.maxY + vClear)))
              const oShaftXs = [round2(o.box.minX - hClear), round2(o.box.maxX + hClear)]
              for (const bx of oShaftXs) {
                for (const rz of rzs) {
                  // Travel to `rz` first at `yLow` underneath any elevated trunk over `from`, then rise at `(bx, rz)`!
                  if (
                    tryRoofSafeStep(
                      cleanPath([
                        from,
                        [from[0], yLow, from[2]],
                        [from[0], yLow, rz],
                        [bx, yLow, rz],
                        [bx, oHopY, rz],
                        [to[0], oHopY, rz],
                        [to[0], to[1] >= atticJoistTopSafeY - 0.02 ? to[1] : yLow, rz],
                        [to[0], to[1] >= atticJoistTopSafeY - 0.02 ? to[1] : yLow, to[2]],
                        to,
                      ]),
                    )
                  ) {
                    break
                  }
                  if (
                    tryRoofSafeStep(
                      cleanPath([
                        from,
                        [from[0], yLow, from[2]],
                        [bx, yLow, from[2]],
                        [bx, oHopY, from[2]],
                        [bx, oHopY, rz],
                        [tInb.x, oHopY, rz],
                        [tInb.x, yLow, rz],
                        [to[0], yLow, rz],
                        [to[0], yLow, to[2]],
                        to,
                      ]),
                    )
                  ) {
                    break
                  }
                }
                if (isDone()) break
                if (
                  tryRoofSafeStep(
                    cleanPath([
                      from,
                      [from[0], yLow, from[2]],
                      [bx, yLow, from[2]],
                      [bx, oHopY, from[2]],
                      [bx, oHopY, to[2]],
                      [tInb.x, oHopY, to[2]],
                      [tInb.x, yLow, to[2]],
                      [to[0], yLow, to[2]],
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
              if (isDone()) break
            }
          }
        }
      }
      for (const obs of initialBlockers) {
        if (isDone()) break
        const yAbove = Math.max(plenumY, obs.box.maxY + vClear)
        const rawBelow =
          maxPlenumY !== undefined || enforceTrueAtticFloor ? obs.box.minY - vClear : undefined
        const yBelow =
          rawBelow !== undefined && (!enforceTrueAtticFloor || rawBelow >= atticJoistTopSafeY)
            ? rawBelow
            : undefined
        // Local attic saddle-over-obstacle (`_∏_`), including shifted-corridor U-saddles (`±1.2m`, `±2.2m`)
        // so branches inside a shallow sub-gable can step into an adjacent taller main gable to hop over a trunk.
        if (enforceTrueAtticFloor) {
          const lowSaddleY = Math.max(atticJoistTopSafeY, Math.min(basePlenumY, from[1] > roofSoffitY ? from[1] : basePlenumY))
          const hopY = clampY(yAbove)
          if (hopY > lowSaddleY + 0.03) {
            const tryRoofSafeSaddle = (sc: Vec3[]): boolean =>
              isRoofOk(sc) && isJoistOk(sc) ? tryCandidate(sc) : false
            const sxLo = obs.box.minX - hClear
            const sxHi = obs.box.maxX + hClear
            const saddleShifts = [0, 1.2, -1.2, 2.2, -2.2]
            if (from[0] > obs.box.minX && to[0] < obs.box.maxX && from[0] > to[0]) {
              const dropToY = Math.min(to[1], belowJoistSoffitY)
              for (const dz of saddleShifts) {
                const cz = round2(from[2] + dz)
                if (
                  tryRoofSafeSaddle(
                    cleanPath([
                      from,
                      [from[0], lowSaddleY, from[2]],
                      [from[0], lowSaddleY, cz],
                      [sxHi, lowSaddleY, cz],
                      [sxHi, hopY, cz],
                      [sxLo, hopY, cz],
                      [sxLo, lowSaddleY, cz],
                      [sxLo, lowSaddleY, to[2]],
                      ...(to[1] < atticJoistTopSafeY - 0.02 && to[0] >= sxLo - 0.01 && Math.abs(to[0] - sxLo) <= 0.27
                        ? ([[sxLo, dropToY, to[2]], [to[0], dropToY, to[2]]] as Vec3[])
                        : ([[to[0], lowSaddleY, to[2]]] as Vec3[])),
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
            } else if (from[0] < obs.box.maxX && to[0] > obs.box.minX && from[0] < to[0]) {
              const dropToY = Math.min(to[1], belowJoistSoffitY)
              for (const dz of saddleShifts) {
                const cz = round2(from[2] + dz)
                if (
                  tryRoofSafeSaddle(
                    cleanPath([
                      from,
                      [from[0], lowSaddleY, from[2]],
                      [from[0], lowSaddleY, cz],
                      [sxLo, lowSaddleY, cz],
                      [sxLo, hopY, cz],
                      [sxHi, hopY, cz],
                      [sxHi, lowSaddleY, cz],
                      [sxHi, lowSaddleY, to[2]],
                      ...(to[1] < atticJoistTopSafeY - 0.02 && to[0] <= sxHi + 0.01 && Math.abs(to[0] - sxHi) <= 0.27
                        ? ([[sxHi, dropToY, to[2]], [to[0], dropToY, to[2]]] as Vec3[])
                        : ([[to[0], lowSaddleY, to[2]]] as Vec3[])),
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
            }
            const szLo = obs.box.minZ - hClear
            const szHi = obs.box.maxZ + hClear
            if (!isDone() && from[2] > obs.box.minZ && to[2] < obs.box.maxZ && from[2] > to[2]) {
              const dropToY = Math.min(to[1], belowJoistSoffitY)
              for (const dx of saddleShifts) {
                const cx = round2(from[0] + dx)
                if (
                  tryRoofSafeSaddle(
                    cleanPath([
                      from,
                      [from[0], lowSaddleY, from[2]],
                      [cx, lowSaddleY, from[2]],
                      [cx, lowSaddleY, szHi],
                      [cx, hopY, szHi],
                      [cx, hopY, szLo],
                      [cx, lowSaddleY, szLo],
                      [to[0], lowSaddleY, szLo],
                      ...(to[1] < atticJoistTopSafeY - 0.02 && to[2] >= szLo - 0.01 && Math.abs(to[2] - szLo) <= 0.27
                        ? ([[to[0], dropToY, szLo], [to[0], dropToY, to[2]]] as Vec3[])
                        : ([[to[0], lowSaddleY, to[2]]] as Vec3[])),
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
            } else if (!isDone() && from[2] < obs.box.maxZ && to[2] > obs.box.minZ && from[2] < to[2]) {
              const dropToY = Math.min(to[1], belowJoistSoffitY)
              for (const dx of saddleShifts) {
                const cx = round2(from[0] + dx)
                if (
                  tryRoofSafeSaddle(
                    cleanPath([
                      from,
                      [from[0], lowSaddleY, from[2]],
                      [cx, lowSaddleY, from[2]],
                      [cx, lowSaddleY, szLo],
                      [cx, hopY, szLo],
                      [cx, hopY, szHi],
                      [cx, lowSaddleY, szHi],
                      [to[0], lowSaddleY, szHi],
                      ...(to[1] < atticJoistTopSafeY - 0.02 && to[2] <= szHi + 0.01 && Math.abs(to[2] - szHi) <= 0.27
                        ? ([[to[0], dropToY, szHi], [to[0], dropToY, to[2]]] as Vec3[])
                        : ([[to[0], lowSaddleY, to[2]]] as Vec3[])),
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
            }
            if (isDone()) break
          }
        }
        const yVals = dedupYs([
          ...(enforceTrueAtticFloor && atticJoistTopSafeY < plenumY ? [atticJoistTopSafeY] : []),
          plenumY,
          yAbove,
          yAboveAll,
          plenumY + 0.35,
          plenumY + 0.55,
          ...(yBelow !== undefined ? [yBelow] : []),
          ...(!enforceTrueAtticFloor && hasPitchedRoof ? [roofSoffitY, roofSoffitY - 0.28] : []),
        ])
        const bypassXs = [obs.box.minX - hClear, obs.box.maxX + hClear]
        const bypassZs = [obs.box.minZ - hClear, obs.box.maxZ + hClear]
        for (const y of yVals) {
          if (y !== basePlenumY) {
            if (tryCandidate(stepUnderRoof(cleanPath([from, [from[0], y, from[2]], [to[0], y, from[2]], [to[0], y, to[2]], to]), y))) break
            if (tryCandidate(stepUnderRoof(cleanPath([from, [from[0], y, from[2]], [from[0], y, to[2]], [to[0], y, to[2]], to]), y))) break
          }
          for (const bx of bypassXs) {
            if (
              tryCandidate(
                stepUnderRoof(
                  cleanPath([
                    from,
                    [from[0], y, from[2]],
                    [bx, y, from[2]],
                    [bx, y, to[2]],
                    [to[0], y, to[2]],
                    to,
                  ]),
                  y,
                ),
              )
            ) {
              break
            }
          }
          if (isDone()) break
          for (const bz of bypassZs) {
            if (
              tryCandidate(
                stepUnderRoof(
                  cleanPath([
                    from,
                    [from[0], y, from[2]],
                    [from[0], y, bz],
                    [to[0], y, bz],
                    [to[0], y, to[2]],
                    to,
                  ]),
                  y,
                ),
              )
            ) {
              break
            }
          }
          if (isDone()) break
        }
        if (isDone()) break
      }
    }

    const hasHardDefect = (): boolean =>
      !bestRoofOk ||
      !bestJoistOk ||
      !bestInBounds ||
      !bestFootprintOk ||
      bestClashes.length > irreducibleEndpointClashes

    // Start/End vertical riser dogleg bypasses: step laterally at takeoff/landing elevation
    // before rising or dropping vertically to dodge overhead door headers, DWV vents, or adjacent water heaters.
    if (!skipLayer2Cavity && hasHardDefect()) {
      const riserOffsets: ReadonlyArray<readonly [number, number]> = [
        [0.55, 0],
        [-0.55, 0],
        [0, 0.55],
        [0, -0.55],
        [0.95, 0],
        [-0.95, 0],
        [0, 0.95],
        [0, -0.95],
        [0.75, 0.75],
        [-0.75, 0.75],
        [0.75, -0.75],
        [-0.75, -0.75],
        [1.4, 0],
        [-1.4, 0],
        [0, 1.4],
        [0, -1.4],
      ]
      const isSubFloorPlenum =
        plenumLocation === 'crawlspace' ||
        plenumLocation === 'basement' ||
        (maxPlenumY !== undefined && maxPlenumY < 0)
      const allowStartDogleg = !(isSubFloorPlenum && from[1] + ductHalfV > 0)
      const allowEndDogleg = !(isSubFloorPlenum && to[1] + ductHalfV > 0)
      const maxDoglegAtticY =
        hasPitchedRoof && roofEnvelope
          ? roofEnvelope.ridgeY - ductHalfV - 0.14
          : Number.POSITIVE_INFINITY
      const riserYs = dedupYs(
        [
          ...(enforceTrueAtticFloor && atticJoistTopSafeY < plenumY ? [atticJoistTopSafeY] : []),
          plenumY,
          plenumY + 0.45,
          plenumY + 0.85,
          ...(!enforceTrueAtticFloor && hasPitchedRoof ? [roofSoffitY] : []),
        ].filter((ry) => ry <= maxDoglegAtticY),
      )
      const beforeDoglegClashes = bestClashes.length
      const beforeDoglegRoofOk = bestRoofOk
      // 1. Offset start riser (never emit horizontal above-slab segments for crawlspace/basement plenums)
      if (allowStartDogleg) {
        for (const y of riserYs) {
          for (const [dx, dz] of riserOffsets) {
            if (tryCandidate(buildDogleg(from[0] + dx, from[2] + dz, to[0], to[2], y, 'x'))) break
            if (tryCandidate(buildDogleg(from[0] + dx, from[2] + dz, to[0], to[2], y, 'z'))) break
          }
          if (isDone()) break
        }
      }
      // 2. Offset end riser
      if (!isDone() && allowEndDogleg) {
        for (const y of riserYs) {
          for (const [dx, dz] of riserOffsets) {
            if (tryCandidate(buildDogleg(from[0], from[2], to[0] + dx, to[2] + dz, y, 'x'))) break
            if (tryCandidate(buildDogleg(from[0], from[2], to[0] + dx, to[2] + dz, y, 'z'))) break
          }
          if (isDone()) break
        }
      }
      // 3. Offset both start and end risers only if pass 1 or pass 2 made progress (HVA-OPT-01)
      const doglegMadeProgress =
        bestClashes.length < beforeDoglegClashes || (!beforeDoglegRoofOk && bestRoofOk)
      if (!isDone() && doglegMadeProgress && allowStartDogleg && allowEndDogleg) {
        const compactRiser: ReadonlyArray<readonly [number, number]> = [
          [0.65, 0],
          [-0.65, 0],
          [0, 0.65],
          [0, -0.65],
          [1.1, 0],
          [-1.1, 0],
          [0, 1.1],
          [0, -1.1],
        ]
        const compactYs = dedupYs([plenumY, plenumY + 0.55])
        for (const y of compactYs) {
          for (const [sdx, sdz] of compactRiser) {
            for (const [edx, edz] of compactRiser) {
              if (tryCandidate(buildDogleg(from[0] + sdx, from[2] + sdz, to[0] + edx, to[2] + edz, y, 'x'))) break
              if (tryCandidate(buildDogleg(from[0] + sdx, from[2] + sdz, to[0] + edx, to[2] + edz, y, 'z'))) break
            }
            if (isDone()) break
          }
          if (isDone()) break
        }
      }
    }

    // Fast wall-hugging takeoff/landing dogleg when an attic riser sits directly underneath an overhead trunk:
    // pre-filters the short below-ceiling wall-chase step (`isConcealedOk`) and vertical riser (`0` clashes)
    // in microseconds before invoking `buildDogleg`.
    if (!skipLayer2Cavity && !isDone() && enforceTrueAtticFloor && (!bestConcealedOk || hasHardDefect())) {
      const wallChaseOffsets: ReadonlyArray<readonly [number, number]> = [
        [0.24, 0],
        [-0.24, 0],
        [0, 0.24],
        [0, -0.24],
        [0.55, 0],
        [-0.55, 0],
        [0, 0.55],
        [0, -0.55],
        [0.9, 0],
        [-0.9, 0],
        [0, 0.9],
        [0, -0.9],
      ]
      const chaseCruiseYs = dedupYs([
        ...(atticJoistTopSafeY < plenumY ? [atticJoistTopSafeY] : []),
        plenumY,
      ])
      const maxAtticObsY = (roofEnvelope?.ridgeY ?? plenumY + 1.5) - ductHalfV * 2 - 0.12
      const minAtticObsY = (roofEnvelope?.wallH ?? 2.4) - 0.05
      const chaseBlockers = localObstacles.filter(
        (o) => o.box.minY >= minAtticObsY && o.box.maxY >= atticJoistTopSafeY - 0.08 && o.box.maxY <= maxAtticObsY,
      )
      const chaseYTop =
        chaseBlockers.length > 0
          ? clampY(Math.max(plenumY, Math.max(...chaseBlockers.map((o) => o.box.maxY)) + vClear))
          : clampY(plenumY)
      const minChaseX = chaseBlockers.length > 0 ? Math.min(...chaseBlockers.map((o) => o.box.minX)) : 0
      const maxChaseX = chaseBlockers.length > 0 ? Math.max(...chaseBlockers.map((o) => o.box.maxX)) : 0
      const chaseShaftXs =
        chaseBlockers.length > 0
          ? Array.from(
              new Set([
                round2(minChaseX - hClear),
                round2(maxChaseX + hClear),
                ...chaseBlockers.slice(0, 2).flatMap((o) => [round2(o.box.minX - hClear), round2(o.box.maxX + hClear)]),
              ]),
            ).slice(0, 4)
          : []
      const chaseRzs = (roofEnvelope?.ridgeSpines?.zs ?? []).slice(0, 3)
      const tryRoofSafeChase = (cand: Vec3[]): boolean =>
        isRoofOk(cand) && isJoistOk(cand) ? tryCandidate(cand) : false
      const latStartY = Math.min(from[1], roofSoffitY)
      const chaseCandidates: Array<{ chaseSeg: Vec3[]; sx: number; sz: number }> = []
      for (const [dx, dz] of wallChaseOffsets) {
        const sx = round2(from[0] + dx)
        const sz = round2(from[2] + dz)
        chaseCandidates.push({
          chaseSeg: [from, [from[0], latStartY, from[2]], [sx, latStartY, sz]],
          sx,
          sz,
        })
      }
      // Wall-backed appliance L-chase (e.g. 30" range hood collar `0.35..0.52m` off a wall directly beneath an attic AHU):
      // step `<= 0.27m` perpendicular to `<= 0.21m` off the backing wall, then slide along the wall past overhead equipment
      // before rising vertically into the open attic (`pathClearOfOpenRoomHang` = 100% concealed!).
      if (levelWalls && levelWalls.length > 0 && from[1] <= roofSoffitY - 0.15) {
        let nearWall: CanonicalWall | null = null
        let nearDist = 0.54
        let nearProjT = 0
        let nearWLen = 0
        for (const w of levelWalls) {
          const wdx = w.end[0] - w.start[0]
          const wdz = w.end[1] - w.start[1]
          if (!allowDiagonalBranch && Math.min(Math.abs(wdx), Math.abs(wdz)) > 1e-3) continue
          const wLen = Math.hypot(wdx, wdz)
          if (wLen < 0.8) continue
          const rawT = ((from[0] - w.start[0]) * wdx + (from[2] - w.start[1]) * wdz) / wLen
          if (rawT < 0.05 || rawT > wLen - 0.05) continue
          const px = w.start[0] + (wdx / wLen) * rawT
          const pz = w.start[1] + (wdz / wLen) * rawT
          const d = Math.hypot(from[0] - px, from[2] - pz)
          if (d < nearDist && d > 0.04) {
            nearDist = d
            nearWall = w
            nearProjT = rawT
            nearWLen = wLen
          }
        }
        if (nearWall && nearWLen >= 0.8) {
          const wTx = (nearWall.end[0] - nearWall.start[0]) / nearWLen
          const wTz = (nearWall.end[1] - nearWall.start[1]) / nearWLen
          const projX = nearWall.start[0] + wTx * nearProjT
          const projZ = nearWall.start[1] + wTz * nearProjT
          const nx = (from[0] - projX) / nearDist
          const nz = (from[2] - projZ) / nearDist
          const stepIn = Math.min(0.27, Math.max(0, nearDist - 0.19))
          const wx = round2(from[0] - nx * stepIn)
          const wz = round2(from[2] - nz * stepIn)
          if (Math.hypot(wx - projX, wz - projZ) <= 0.235) {
            for (const sAlong of [1.15, -1.15, 1.95, -1.95, 2.75, -2.75]) {
              const t2 = nearProjT + sAlong
              if (t2 < 0.15 || t2 > nearWLen - 0.15) continue
              const sx = round2(wx + wTx * sAlong)
              const sz = round2(wz + wTz * sAlong)
              chaseCandidates.push({
                chaseSeg: cleanPath([
                  from,
                  [from[0], latStartY, from[2]],
                  [wx, latStartY, wz],
                  [sx, latStartY, sz],
                ]),
                sx,
                sz,
              })
            }
          }
        }
      }
      for (const { chaseSeg, sx, sz } of chaseCandidates) {
        if (
          !withinXzBounds(chaseSeg) ||
          (footprintContains && pathCrossesOutdoorVoid(chaseSeg, footprintContains, 0.5)) ||
          !isConcealedOk(chaseSeg)
        ) {
          continue
        }
        for (const cy of chaseCruiseYs) {
          if (checkClashes([...chaseSeg, [sx, cy, sz]]).length > irreducibleEndpointClashes) continue
          // Direct above-joist L-paths & cross-gable ridge bridges starting at `(sx, cy, sz)` (avoiding `stepUnderRoof`
          // snapping back to `from[0], from[2]` underneath the blocking overhead trunk!)
          if (tryRoofSafeChase(cleanPath([...chaseSeg, [sx, cy, sz], [to[0], cy, sz], [to[0], cy, to[2]], to]))) break
          if (tryRoofSafeChase(cleanPath([...chaseSeg, [sx, cy, sz], [sx, cy, to[2]], [to[0], cy, to[2]], to]))) break
          const endAtticY =
            to[1] >= atticJoistTopSafeY - 0.02 ? Math.min(cy, to[1]) : atticJoistTopSafeY
          for (const rz of chaseRzs) {
            if (
              tryRoofSafeChase(
                cleanPath([
                  ...chaseSeg,
                  [sx, cy, sz],
                  [sx, cy, rz],
                  [to[0], cy, rz],
                  [to[0], endAtticY, rz],
                  [to[0], endAtticY, to[2]],
                  to,
                ]),
              )
            ) {
              break
            }
          }
          if (isDone()) break
          for (const rx of (roofEnvelope?.ridgeSpines?.xs ?? []).slice(0, 3)) {
            if (
              tryRoofSafeChase(
                cleanPath([
                  ...chaseSeg,
                  [sx, cy, sz],
                  [rx, cy, sz],
                  [rx, cy, to[2]],
                  [rx, endAtticY, to[2]],
                  [to[0], endAtticY, to[2]],
                  to,
                ]),
              )
            ) {
              break
            }
          }
          if (isDone()) break
          // 2-stage under-then-over attic shaft hop from `(sx, cy, sz)` when rising only to `cy = atticJoistTopSafeY`
          // passes *underneath* an elevated ridge trunk (`chaseYTop > cy + 0.05`)
          if (chaseBlockers.length > 0 && chaseYTop > cy + 0.05) {
            const bxLoAll = round2(minChaseX - hClear)
            const bxHiAll = round2(maxChaseX + hClear)
            for (const [b1, b2] of [
              [bxLoAll, bxHiAll],
              [bxHiAll, bxLoAll],
            ] as const) {
              if (
                tryRoofSafeChase(
                  cleanPath([
                    ...chaseSeg,
                    [sx, cy, sz],
                    [sx, cy, to[2]],
                    [b1, cy, to[2]],
                    [b1, chaseYTop, to[2]],
                    [b2, chaseYTop, to[2]],
                    [b2, cy, to[2]],
                    [to[0], cy, to[2]],
                    to,
                  ]),
                )
              ) {
                break
              }
            }
            if (isDone()) break
            for (const bx of chaseShaftXs) {
              const endInbDirect = pullInboardAboveJoists([to[0], chaseYTop, to[2]], chaseYTop)
              if (
                tryRoofSafeChase(
                  cleanPath([
                    ...chaseSeg,
                    [sx, cy, sz],
                    [bx, cy, sz],
                    [bx, chaseYTop, sz],
                    [bx, chaseYTop, to[2]],
                    [endInbDirect.x, chaseYTop, to[2]],
                    [endInbDirect.x, cy, to[2]],
                    [to[0], cy, to[2]],
                    to,
                  ]),
                )
              ) {
                break
              }
              if (
                tryRoofSafeChase(
                  cleanPath([
                    ...chaseSeg,
                    [sx, cy, sz],
                    [bx, cy, sz],
                    [bx, chaseYTop, sz],
                    [bx, chaseYTop, to[2]],
                    [to[0], chaseYTop, to[2]],
                    to,
                  ]),
                )
              ) {
                break
              }
              for (const rz of chaseRzs) {
                const endInb = pullInboardAboveJoists([to[0], chaseYTop, rz], chaseYTop)
                if (
                  tryRoofSafeChase(
                    cleanPath([
                      ...chaseSeg,
                      [sx, cy, sz],
                      [bx, cy, sz],
                      [bx, chaseYTop, sz],
                      [bx, chaseYTop, rz],
                      [endInb.x, chaseYTop, rz],
                      [endInb.x, cy, rz],
                      [to[0], cy, rz],
                      [to[0], cy, to[2]],
                      to,
                    ]),
                  )
                ) {
                  break
                }
              }
              if (isDone()) break
            }
          }
          if (isDone()) break
          const stitchChaseTail = (tail: Vec3[]): Vec3[] =>
            tail.length > 0 && (Math.abs(tail[0]![0] - sx) > 1e-3 || Math.abs(tail[0]![2] - sz) > 1e-3)
              ? tail
              : cleanPath([...chaseSeg, ...tail])
          const atticTailX = stepUnderRoof(
            cleanPath([[sx, cy, sz], [to[0], cy, sz], [to[0], cy, to[2]], to]),
            cy,
          )
          if (tryRoofSafeChase(stitchChaseTail(atticTailX))) break
          const atticTailZ = stepUnderRoof(
            cleanPath([[sx, cy, sz], [sx, cy, to[2]], [to[0], cy, to[2]], to]),
            cy,
          )
          if (tryRoofSafeChase(stitchChaseTail(atticTailZ))) break
        }
        if (isDone()) break
      }
    }

    // Layer 2 Legal-Space-First Cavity Rescue: invoked when structured high-plenum sweeps still have
    // structural, plumbing, courtyard, or roof defects (`INV-MEP-06`, `INV-MEP-07`).
    if (!skipLayer2Cavity && hasHardDefect() && cavityContext) {
      const lvlH = cavityContext.anatomy.getLevelHeightM(cavityContext.levelId)
      const effPlenumLoc: 'attic' | 'conditioned-soffit' | 'crawlspace' | 'basement' =
        plenumLocation === 'crawlspace' || plenumLocation === 'basement'
          ? plenumLocation
          : plenumY < -0.05
            ? 'crawlspace'
            : (maxPlenumY !== undefined && maxPlenumY <= lvlH + 0.05) || plenumLocation === 'conditioned-soffit'
              ? 'conditioned-soffit'
              : 'attic'
      const targetCavityY = clampY(plenumY)
      const flatSoffitMarginM =
        effPlenumLoc === 'conditioned-soffit' && targetCavityY < lvlH && targetCavityY > 0.5
          ? Math.max(0.08, Math.ceil((lvlH - targetCavityY) * 1000) / 1000)
          : maxPlenumY !== undefined && maxPlenumY < lvlH && maxPlenumY > 0.5
            ? Math.max(0.08, Math.ceil((lvlH - maxPlenumY) * 1000) / 1000)
            : undefined
      const atticElevationM =
        effPlenumLoc === 'attic' && targetCavityY > lvlH + 0.05
          ? Math.max(targetCavityY, enforceTrueAtticFloor ? atticJoistTopSafeY : targetCavityY)
          : undefined

      const liftBelowCeilingLegsToAttic = (pts: ReadonlyArray<Vec3>): Vec3[] => {
        if (!enforceTrueAtticFloor || pts.length < 2) return [...pts]
        const out: Vec3[] = []
        const safeYAt = (px: number, pz: number, refY: number): number => {
          const lo = Math.max(atticJoistTopSafeY, localSafeAboveJoistsY(px, pz))
          const hi = Math.min(
            maxPlenumY ?? Number.POSITIVE_INFINITY,
            rafterAt(px, pz) - ductHalfV - rafterDirectClearM,
          )
          if (hi < lo) return Math.min(lo, maxPlenumY ?? lo)
          return Math.max(lo, Math.min(hi, round2(refY)))
        }
        const pushOrtho = (nx: number, ny: number, nz: number) => {
          const prev = out[out.length - 1]!
          const movedXZ = Math.abs(nx - prev[0]) > 1e-4 || Math.abs(nz - prev[2]) > 1e-4
          if (movedXZ && Math.abs(nx - prev[0]) > 1e-4 && Math.abs(nz - prev[2]) > 1e-4) {
            const cornerY = safeYAt(nx, prev[2], Math.min(prev[1], ny))
            if (Math.abs(cornerY - prev[1]) > 1e-4) {
              if (rafterAt(prev[0], prev[2]) >= rafterAt(nx, prev[2])) {
                out.push([prev[0], cornerY, prev[2]])
              } else {
                out.push([nx, prev[1], prev[2]])
              }
            }
            out.push([nx, cornerY, prev[2]])
          }
          const mid = out[out.length - 1]!
          const midMovedXZ = Math.abs(nx - mid[0]) > 1e-4 || Math.abs(nz - mid[2]) > 1e-4
          if (midMovedXZ && Math.abs(ny - mid[1]) > 1e-4) {
            if (rafterAt(mid[0], mid[2]) >= rafterAt(nx, nz)) {
              out.push([mid[0], ny, mid[2]])
            } else {
              out.push([nx, mid[1], nz])
            }
          }
          out.push([nx, ny, nz])
        }
        const f = pts[0]!
        out.push(f)
        let curAtticY = safeYAt(f[0], f[2], Math.max(clampY(plenumY), f[1]))
        if (f[1] < atticJoistTopSafeY - 1e-3) {
          out.push([f[0], curAtticY, f[2]])
        }
        for (let idx = 1; idx < pts.length - 1; idx++) {
          const p = pts[idx]!
          const targetY =
            p[1] >= atticJoistTopSafeY - 1e-3
              ? safeYAt(p[0], p[2], p[1])
              : safeYAt(p[0], p[2], curAtticY)
          curAtticY = targetY
          pushOrtho(p[0], targetY, p[2])
        }
        const t = pts[pts.length - 1]!
        if (t[1] < atticJoistTopSafeY - 1e-3) {
          const endAtticY = safeYAt(t[0], t[2], curAtticY)
          pushOrtho(t[0], endAtticY, t[2])
          out.push(t)
        } else {
          pushOrtho(t[0], t[1], t[2])
        }
        return cleanPath(out)
      }

      const l2BandPasses: ReadonlyArray<readonly CavityBand[] | undefined> =
        effPlenumLoc === 'attic' && enforceTrueAtticFloor
          ? [['attic'], undefined]
          : [undefined]

      for (const bandOverride of l2BandPasses) {
        if (!hasHardDefect() && bestConcealedOk) break
        const cavityRes = routeHvacViaLegalCavity({
          cavityContext,
          from,
          to,
          mode: 'orthogonal',
          ductHalfSpanM,
          clearanceM: 0.02,
          plenumLocation: effPlenumLoc,
          ...(bandOverride ? { allowedBands: bandOverride } : {}),
          atticElevationM,
          flatSoffitMarginM,
          roofClearanceM: roofClearMarginM,
          preferWallFollowing: enforceTrueAtticFloor || !bestConcealedOk,
          reserveOnCommit: false,
          extraObstacles: obstacles,
        })

        if (cavityRes.path.length >= 2) {
          const withinMaxY = (pts: ReadonlyArray<Vec3>): boolean =>
            maxPlenumY === undefined ||
            pts.every((p, idx) => idx === 0 || idx === pts.length - 1 || p[1] <= maxPlenumY + 1e-4)

          const rawCavity = cleanPath([...cavityRes.path])
          if (enforceTrueAtticFloor && !isConcealedOk(rawCavity)) {
            const lifted = liftBelowCeilingLegsToAttic(rawCavity)
            if (withinMaxY(lifted)) {
              tryCandidate(lifted)
            }
            if (!isDone() && hasPitchedRoof) {
              const steppedLifted = stepUnderRoof(lifted, clampY(plenumY))
              if (withinMaxY(steppedLifted)) tryCandidate(steppedLifted)
            }
          }
          if (withinMaxY(rawCavity)) {
            tryCandidate(rawCavity)
          }
          if (!isDone() && hasPitchedRoof) {
            const stepped = stepUnderRoof(rawCavity, clampY(plenumY))
            if (withinMaxY(stepped)) tryCandidate(stepped)
          }
          if (!isDone() && (xzBounds || maxPlenumY !== undefined)) {
            const clamped = cleanPath(
              rawCavity.map((p, idx) => {
                if (idx === 0 || idx === rawCavity.length - 1) return p
                const cx = xzBounds ? Math.max(xzBounds.minX, Math.min(xzBounds.maxX, p[0])) : p[0]
                const cy = maxPlenumY !== undefined ? Math.min(maxPlenumY, p[1]) : p[1]
                const cz = xzBounds ? Math.max(xzBounds.minZ, Math.min(xzBounds.maxZ, p[2])) : p[2]
                return [cx, cy, cz] as Vec3
              }),
            )
            tryCandidate(clamped)
            if (!isDone() && hasPitchedRoof) {
              const steppedClamped = stepUnderRoof(clamped, clampY(plenumY))
              if (withinMaxY(steppedClamped)) tryCandidate(steppedClamped)
            }
          }
        }
      }
    }

    // Last-resort below-ceiling soffit fallback for `enforceTrueAtticFloor` ONLY if every above-joist
    // attic path and Layer 2 cavity still had a hard defect (`tryCandidate` ranks roof/joist/bounds/footprint/clash ahead of concealment).
    if (!isDone() && enforceTrueAtticFloor && hasHardDefect()) {
      for (const makeCand of belowPlenumBuilders) {
        if (tryCandidate(makeCand())) break
      }
    }
  }

  if (reserveOnCommit === true && cavityContext && bestPath.length >= 2) {
    cavityContext.occupancy.reserveRun({
      runId: runId ?? `hvac-duct-${nextHvacCavityRunSeq++}`,
      trade: 'hvac',
      path: bestPath,
      halfXZ: ductHalfH,
      halfY: ductHalfV,
      clearanceM: 0.02,
    })
  }

  return {
    path: bestPath,
    lengthFt: round2(polylineLengthM(bestPath) * METERS_TO_FEET),
    detoured,
    clashes: bestClashes,
  }
}

/**
 * Measure gravity slope on a condensate drain polyline (IMC 307.2.1 requires >= 1/8"/ft downward fall).
 */
export function measureCondensateSlope(path: ReadonlyArray<Vec3>): {
  hasUphillSegment: boolean
  horizontalDistFt: number
  overallSlopeInPerFt: number
} {
  let hasUphillSegment = false
  let horizM = 0
  let totalDropM = 0
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    const dy = b[1] - a[1]
    const dh = Math.hypot(b[0] - a[0], b[2] - a[2])
    if (dy > 0.002) hasUphillSegment = true
    if (dh >= 0.05) {
      horizM += dh
      totalDropM += a[1] - b[1]
    }
  }
  const horizontalDistFt = round2(horizM * METERS_TO_FEET)
  const overallSlopeInPerFt = horizM > 0.05 ? round2((totalDropM / horizM) * 12) : 0
  return { hasUphillSegment, horizontalDistFt, overallSlopeInPerFt }
}

/**
 * Route a gravity-sloped 3/4" PVC condensate drain (IMC 307.2.1 >= 1/8"/ft slope) from evaporator coil to exterior/drain.
 * Attic units (`from[1] >= 2.2m`) run sloped across the attic plenum to the exterior wall before dropping vertically
 * so pipes never drop through the middle of living spaces.
 */
export function routeCondensateDrain(params: {
  from: Vec3
  to: Vec3
  obstacles?: ReadonlyArray<HvacObstacle>
  xzBounds?: XzBounds2D
  roofEnvelope?: AtticRoofEnvelope
  slopeInPerFt?: number
  footprintContains?: (x: number, z: number) => boolean
  cavityContext?: HvacLegalCavityContext
  reserveOnCommit?: boolean
  runId?: string
}): {
  path: Vec3[]
  slopeInPerFt: number
  lengthFt: number
  detoured: boolean
  clashes: HvacObstacle[]
  warnings: string[]
} {
  const {
    from,
    to,
    obstacles = [],
    xzBounds,
    roofEnvelope,
    footprintContains,
    cavityContext,
    reserveOnCommit,
    runId,
  } = params
  const minPlacementSlope = IMC_RULE_THRESHOLDS.condensateMinSlopePlacementInPerFt
  const slopeInPerFt =
    typeof params.slopeInPerFt === 'number' && Number.isFinite(params.slopeInPerFt)
      ? Math.max(Math.max(0.13, minPlacementSlope), Math.min(1.0, params.slopeInPerFt))
      : 0.25
  const slopeRatio = slopeInPerFt / 12
  const isAtticStart = from[1] >= 2.2
  const horizEstimateM = Math.abs(to[0] - from[0]) + Math.abs(to[2] - from[2])
  const minRunStartY = to[1] + horizEstimateM * slopeRatio + 0.02
  const startY = isAtticStart
    ? from[1]
    : from[1] > to[1] + 0.05
      ? Math.min(from[1], Math.max(0.25, minRunStartY))
      : from[1]

  // Broad-phase spatial filter (HVA-OPT-01)
  const padXZ = 4.5 + 0.16
  const broadMinX = Math.min(from[0], to[0]) - padXZ
  const broadMaxX = Math.max(from[0], to[0]) + padXZ
  const broadMinZ = Math.min(from[2], to[2]) - padXZ
  const broadMaxZ = Math.max(from[2], to[2]) + padXZ
  const localObstacles =
    obstacles.length > 0
      ? obstacles.filter(
          (o) =>
            o.box.maxX >= broadMinX &&
            o.box.minX <= broadMaxX &&
            o.box.maxZ >= broadMinZ &&
            o.box.minZ <= broadMaxZ,
        )
      : obstacles

  const checkClashes = (cand: ReadonlyArray<Vec3>): HvacObstacle[] => {
    if (localObstacles.length === obstacles.length) return detectHvacClashes(cand, localObstacles, 0.02)
    let withinBroad = true
    for (const p of cand) {
      if (
        p[0] < broadMinX + 0.16 ||
        p[0] > broadMaxX - 0.16 ||
        p[2] < broadMinZ + 0.16 ||
        p[2] > broadMaxZ - 0.16
      ) {
        withinBroad = false
        break
      }
    }
    return detectHvacClashes(cand, withinBroad ? localObstacles : obstacles, 0.02)
  }

  const endpointHitKeys = new Set<string>()
  if (localObstacles.length > 0) {
    for (const hit of detectHvacClashes([from, from], localObstacles, 0.02)) {
      endpointHitKeys.add(hit.nodeId ?? hit.id)
    }
    for (const hit of detectHvacClashes([to, to], localObstacles, 0.02)) {
      endpointHitKeys.add(hit.nodeId ?? hit.id)
    }
  }
  const irreducibleEndpointClashes = endpointHitKeys.size

  const fromInBounds =
    !xzBounds ||
    (from[0] >= xzBounds.minX && from[0] <= xzBounds.maxX && from[2] >= xzBounds.minZ && from[2] <= xzBounds.maxZ)
  const toInBounds =
    !xzBounds ||
    (to[0] >= xzBounds.minX && to[0] <= xzBounds.maxX && to[2] >= xzBounds.minZ && to[2] <= xzBounds.maxZ)

  const withinXzBounds = (cand: ReadonlyArray<Vec3>): boolean => {
    if (!xzBounds) return true
    for (let i = 0; i < cand.length; i++) {
      if (i === 0 && !fromInBounds) continue
      if (i === cand.length - 1 && !toInBounds) continue
      const p = cand[i]!
      if (p[0] < xzBounds.minX || p[0] > xzBounds.maxX || p[2] < xzBounds.minZ || p[2] > xzBounds.maxZ) {
        return false
      }
    }
    return true
  }

  const isRoofOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !roofEnvelope?.hasRoofAbove ? true : pathClearOfRoof(cand, roofEnvelope, 0.02, 0.06, 0.02)

  const isJoistOk = (cand: ReadonlyArray<Vec3>): boolean =>
    pathClearOfCeilingJoists(cand, roofEnvelope, 0.02, 0.02)

  const condWalls: ReadonlyArray<CanonicalWall> | undefined = cavityContext
    ? cavityContext.anatomy.getWalls(cavityContext.levelId)
    : undefined
  const condCeilH = roofEnvelope
    ? roofEnvelope.wallH
    : cavityContext
      ? cavityContext.anatomy.getLevelHeightM(cavityContext.levelId)
      : 0
  const isConcealedOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !condWalls || condWalls.length === 0 || condCeilH <= 1.8
      ? true
      : pathClearOfOpenRoomHang(cand, condWalls, condCeilH, { footprintContains })

  const buildSlopedWithProfile = (
    waypoints: ReadonlyArray<readonly [number, number]>,
    runStartY: number,
    dropAtEnd: boolean,
    customSlopeRatio = slopeRatio,
  ): Vec3[] => {
    const pts: Vec3[] = [from]
    if (from[1] > runStartY + 0.02) pts.push([from[0], runStartY, from[2]])
    let cx = from[0]
    let cz = from[2]
    let cy = Math.min(from[1], runStartY)
    for (let i = 0; i < waypoints.length; i++) {
      const [wx, wz] = waypoints[i]!
      const leg = Math.hypot(wx - cx, wz - cz)
      const isLast = i === waypoints.length - 1
      if (!isLast && leg < 0.12) continue
      cy -= leg * customSlopeRatio
      if (isLast) {
        if (dropAtEnd && cy > to[1] + 0.05) {
          // Run sloped overhead/elevated to exterior termination X/Z, then drop vertically down exterior wall
          pts.push([wx, cy, wz])
          pts.push([wx, to[1], wz])
        } else {
          const finalY = to[1] <= cy ? to[1] : cy
          pts.push([wx, finalY, wz])
        }
      } else {
        pts.push([wx, cy, wz])
      }
      cx = wx
      cz = wz
    }
    return cleanPath(pts)
  }

  const buildSloped = (waypoints: ReadonlyArray<readonly [number, number]>): Vec3[] =>
    buildSlopedWithProfile(waypoints, startY, isAtticStart)

  const isFootprintOk = (cand: ReadonlyArray<Vec3>): boolean =>
    !footprintContains ? true : !pathCrossesOutdoorVoid(cand, footprintContains, 0.5)

  const primary = buildSloped([
    [to[0], from[2]],
    [to[0], to[2]],
  ])
  let best = primary
  let clashes = checkClashes(primary)
  let bestRoofOk = isRoofOk(primary)
  let bestJoistOk = isJoistOk(primary)
  let bestInBounds = withinXzBounds(primary)
  let bestFootprintOk = isFootprintOk(primary)
  let bestConcealedOk = isConcealedOk(primary)
  let detoured = false

  const isDone = (): boolean =>
    bestRoofOk &&
    bestJoistOk &&
    bestInBounds &&
    bestFootprintOk &&
    clashes.length <= irreducibleEndpointClashes &&
    bestConcealedOk

  const isBetterCond = (
    candInBounds: boolean,
    candFootprintOk: boolean,
    candRoofOk: boolean,
    candJoistOk: boolean,
    cLen: number,
    candConcealedOk: boolean,
  ): boolean =>
    (!bestInBounds && candInBounds) ||
    (candInBounds === bestInBounds && !bestFootprintOk && candFootprintOk) ||
    (candInBounds === bestInBounds && candFootprintOk === bestFootprintOk && !bestRoofOk && candRoofOk) ||
    (candInBounds === bestInBounds &&
      candFootprintOk === bestFootprintOk &&
      candRoofOk === bestRoofOk &&
      !bestJoistOk &&
      candJoistOk) ||
    (candInBounds === bestInBounds &&
      candFootprintOk === bestFootprintOk &&
      candRoofOk === bestRoofOk &&
      candJoistOk === bestJoistOk &&
      cLen < clashes.length) ||
    (candInBounds === bestInBounds &&
      candFootprintOk === bestFootprintOk &&
      candRoofOk === bestRoofOk &&
      candJoistOk === bestJoistOk &&
      cLen === clashes.length &&
      !bestConcealedOk &&
      candConcealedOk)

  if (!isDone()) {
    const waypointSets: Array<ReadonlyArray<readonly [number, number]>> = [
      [
        [from[0], to[2]],
        [to[0], to[2]],
      ],
      [
        [to[0], from[2]],
        [to[0], to[2]],
      ],
    ]
    for (const d of [0.45, -0.45, 0.85, -0.85, 1.35, -1.35, 2.1, -2.1, 3.0, -3.0, 4.2, -4.2]) {
      waypointSets.push([
        [from[0], from[2] + d],
        [to[0], from[2] + d],
        [to[0], to[2]],
      ])
      waypointSets.push([
        [from[0] + d, from[2]],
        [from[0] + d, to[2]],
        [to[0], to[2]],
      ])
    }
    // Wall-following lateral bypasses so floor/soffit condensate runs hug room perimeter baseboards
    if (condWalls && condWalls.length > 0) {
      for (const w of condWalls.slice(0, 16)) {
        const wdx = Math.abs(w.end[0] - w.start[0])
        const wdz = Math.abs(w.end[1] - w.start[1])
        if (Math.min(wdx, wdz) > 1e-3) continue
        const isHoriz = wdx >= wdz
        if (isHoriz) {
          const wz = w.start[1]
          for (const off of [0.12, -0.12]) {
            waypointSets.push([
              [from[0], round2(wz + off)],
              [to[0], round2(wz + off)],
              [to[0], to[2]],
            ])
          }
        } else {
          const wx = w.start[0]
          for (const off of [0.12, -0.12]) {
            waypointSets.push([
              [round2(wx + off), from[2]],
              [round2(wx + off), to[2]],
              [to[0], to[2]],
            ])
          }
        }
      }
    }
    // Obstacle-hugging lateral bypasses around blocking plumbing equipment (water heater, expansion tank),
    // floor-level dryer vents, or wide structural door/window headers
    for (const obs of clashes.slice(0, 6)) {
      const bzLo = round2(obs.box.minZ - 0.14)
      const bzHi = round2(obs.box.maxZ + 0.14)
      const bxLo = round2(obs.box.minX - 0.14)
      const bxHi = round2(obs.box.maxX + 0.14)
      waypointSets.push(
        [
          [from[0], bzLo],
          [to[0], bzLo],
          [to[0], to[2]],
        ],
        [
          [from[0], bzHi],
          [to[0], bzHi],
          [to[0], to[2]],
        ],
        [
          [bxLo, from[2]],
          [bxLo, to[2]],
          [to[0], to[2]],
        ],
        [
          [bxHi, from[2]],
          [bxHi, to[2]],
          [to[0], to[2]],
        ],
        [
          [bxLo, from[2]],
          [bxLo, bzLo],
          [to[0], bzLo],
          [to[0], to[2]],
        ],
        [
          [bxHi, from[2]],
          [bxHi, bzHi],
          [to[0], bzHi],
          [to[0], to[2]],
        ],
      )
    }

    const minJoistBot =
      roofEnvelope?.joistPlanes && roofEnvelope.joistPlanes.length > 0
        ? Math.min(...roofEnvelope.joistPlanes.map((jp) => jp.joistBotY))
        : roofEnvelope
          ? roofEnvelope.wallH - 0.012
          : startY
    const gentleRatio = Math.max(0.135 / 12, minPlacementSlope / 12)
    const profiles: Array<{ runY: number; dropAtEnd: boolean; slopeRatio?: number }> = [
      { runY: startY, dropAtEnd: isAtticStart },
      { runY: startY, dropAtEnd: isAtticStart, slopeRatio: gentleRatio },
    ]
    if (!isAtticStart && from[1] > to[1] + 0.05) {
      // Slab/baseboard low-profile gravity drain (`<= 0.11m`) so floor-unit PVC drains never form a 25cm tripwire across open rooms
      const slabStartY = round2(Math.min(from[1], Math.min(0.11, Math.max(to[1] + 0.025, to[1] + horizEstimateM * gentleRatio + 0.004))))
      if (slabStartY > to[1] + 0.015) {
        const dynSlabRatio = Math.max(gentleRatio, (slabStartY - to[1]) / Math.max(0.5, horizEstimateM * 1.15))
        profiles.unshift({ runY: slabStartY, dropAtEnd: false, slopeRatio: Math.min(slopeRatio, dynSlabRatio) })
      }
    }
    if (roofEnvelope?.hasRoofAbove && isAtticStart && from[1] > roofEnvelope.wallH - 0.04) {
      // Attic-to-wall-cavity drop profile: slope gently inside the attic above ceiling joists to an inboard wall bay,
      // drop vertically inside the wall cavity, and pitch monotonically down to `to[1]`!
      if (condWalls && condWalls.length > 0) {
        for (const w of condWalls) {
          const dxW = w.end[0] - w.start[0]
          const dzW = w.end[1] - w.start[1]
          const wallLen = Math.hypot(dxW, dzW)
          if (wallLen < 0.5) continue
          const projectOnWall = (px: number, pz: number): readonly [number, number] => {
            const padT = Math.min(0.49, 0.25 / wallLen)
            const rawT = ((px - w.start[0]) * dxW + (pz - w.start[1]) * dzW) / (wallLen * wallLen)
            const t = Math.max(padT, Math.min(1 - padT, rawT))
            return [round2(w.start[0] + t * dxW), round2(w.start[1] + t * dzW)]
          }
          const wallDropPts: Array<readonly [number, number]> = [
            projectOnWall(from[0], from[2]),
            projectOnWall(to[0], to[2]),
          ]
          for (const [wx, wz] of wallDropPts) {
            const dx1 = Math.abs(wx - from[0])
            const dz1 = Math.abs(wz - from[2])
            const leg1 = dx1 + dz1
            const hasElbow1 = dx1 > 0.05 && dz1 > 0.05
            const elbow1Y = round2(from[1] - Math.max(0.01, dx1 * gentleRatio))
            const yAtWall = round2(
              Math.min(
                hasElbow1
                  ? elbow1Y - Math.max(0.01, dz1 * gentleRatio)
                  : from[1] - Math.max(0.01, leg1 * gentleRatio),
                from[1] - 0.01,
              ),
            )
            const dx2 = Math.abs(to[0] - wx)
            const dz2 = Math.abs(to[2] - wz)
            const leg2 = dx2 + dz2
            const hasElbow2 = dx2 > 0.05 && dz2 > 0.05
            const reqLowY =
              to[1] + Math.max(hasElbow2 ? 0.025 : 0.015, leg2 * gentleRatio + (hasElbow2 ? 0.015 : 0.004))
            const lowWallY = round2(Math.max(reqLowY, Math.min(0.11, reqLowY)))
            if (yAtWall <= lowWallY + 0.01) continue
            const rawElbow2Y = round2(to[1] + (lowWallY - to[1]) * (dz2 / Math.max(1e-6, leg2)))
            const elbow2Y = hasElbow2
              ? Math.max(round2(to[1] + 0.01), Math.min(round2(lowWallY - 0.01), rawElbow2Y))
              : rawElbow2Y
            const wallCands: Vec3[][] = [
              cleanPath([
                from,
                ...(hasElbow1 ? [[wx, elbow1Y, from[2]] as Vec3] : []),
                [wx, yAtWall, wz],
                [wx, lowWallY, wz],
                ...(hasElbow2 ? [[to[0], elbow2Y, wz] as Vec3] : []),
                to,
              ]),
            ]
            for (const cand of wallCands) {
              const candInBounds = withinXzBounds(cand)
              if (bestInBounds && !candInBounds) continue
              const candFootprintOk = isFootprintOk(cand)
              if (candInBounds === bestInBounds && bestFootprintOk && !candFootprintOk) continue
              const candRoofOk = isRoofOk(cand)
              if (candInBounds === bestInBounds && bestFootprintOk === candFootprintOk && bestRoofOk && !candRoofOk) continue
              const candJoistOk = isJoistOk(cand)
              if (
                candInBounds === bestInBounds &&
                bestFootprintOk === candFootprintOk &&
                candRoofOk === bestRoofOk &&
                bestJoistOk &&
                !candJoistOk
              ) {
                continue
              }
              const c = checkClashes(cand)
              const candConcealedOk = isConcealedOk(cand)
              if (isBetterCond(candInBounds, candFootprintOk, candRoofOk, candJoistOk, c.length, candConcealedOk)) {
                const slopeCheck = measureCondensateSlope(cand)
                if (!slopeCheck.hasUphillSegment && (slopeCheck.horizontalDistFt < 1.0 || slopeCheck.overallSlopeInPerFt >= minPlacementSlope)) {
                  best = cand
                  clashes = c
                  bestRoofOk = candRoofOk
                  bestJoistOk = candJoistOk
                  bestInBounds = candInBounds
                  bestFootprintOk = candFootprintOk
                  bestConcealedOk = candConcealedOk
                  detoured = true
                  if (isDone()) break
                }
              }
            }
            if (isDone()) break
          }
          if (isDone()) break
        }
      }
      // Below-joist soffit drop profile: drop straight down vertically through a single 16" OC joist bay at `from`
      // to `minJoistBot - 0.05` (strictly below ceiling joists AND low eave rafters), then slope gently to exterior wall!
      for (const dropMargin of [0.05, 0.22, 0.36]) {
        const soffitRunY = round2(Math.min(from[1], minJoistBot - dropMargin))
        if (soffitRunY > to[1] + 0.08) {
          profiles.push({ runY: soffitRunY, dropAtEnd: true, slopeRatio: gentleRatio })
        }
      }
      if (!roofEnvelope.joistPlanes || roofEnvelope.joistPlanes.length === 0) {
        const steeperRatio = Math.max(slopeRatio, (from[1] - (roofEnvelope.wallH - 0.06)) / Math.max(0.8, horizEstimateM * 0.75))
        if (steeperRatio > slopeRatio + 0.005) {
          profiles.push({ runY: from[1], dropAtEnd: true, slopeRatio: steeperRatio })
        }
      }
    }
    if (!isAtticStart && from[1] > startY + 0.12) {
      // High-start gravity profile: slope gently from coil pan height over low obstacles (e.g., dryer vents,
      // floor pipes, valves) and drop vertically at the exterior discharge wall.
      profiles.push({ runY: from[1], dropAtEnd: true })
      const midY = round2((from[1] + startY) / 2)
      if (midY > startY + 0.1 && midY < from[1] - 0.1) {
        profiles.push({ runY: midY, dropAtEnd: true })
      }
    }

    if (!isDone()) {
      for (const prof of profiles) {
        for (const wp of waypointSets) {
          const cand = buildSlopedWithProfile(wp, prof.runY, prof.dropAtEnd, prof.slopeRatio ?? slopeRatio)
          const candInBounds = withinXzBounds(cand)
          if (bestInBounds && !candInBounds) continue
          const candFootprintOk = isFootprintOk(cand)
          if (candInBounds === bestInBounds && bestFootprintOk && !candFootprintOk) continue
          const candRoofOk = isRoofOk(cand)
          if (candInBounds === bestInBounds && bestFootprintOk === candFootprintOk && bestRoofOk && !candRoofOk) continue
          const candJoistOk = isJoistOk(cand)
          if (
            candInBounds === bestInBounds &&
            bestFootprintOk === candFootprintOk &&
            candRoofOk === bestRoofOk &&
            bestJoistOk &&
            !candJoistOk
          ) {
            continue
          }
          const c = checkClashes(cand)
          const candConcealedOk = isConcealedOk(cand)
          if (isBetterCond(candInBounds, candFootprintOk, candRoofOk, candJoistOk, c.length, candConcealedOk)) {
            const slopeCheck = measureCondensateSlope(cand)
            if (!slopeCheck.hasUphillSegment && (slopeCheck.horizontalDistFt < 1.0 || slopeCheck.overallSlopeInPerFt >= minPlacementSlope)) {
              best = cand
              clashes = c
              bestRoofOk = candRoofOk
              bestJoistOk = candJoistOk
              bestInBounds = candInBounds
              bestFootprintOk = candFootprintOk
              bestConcealedOk = candConcealedOk
              detoured = true
              if (isDone()) break
            }
          }
        }
        if (isDone()) break
      }
    }
  }

  const hasCondHardDefect =
    !bestRoofOk ||
    !bestJoistOk ||
    !bestInBounds ||
    !bestFootprintOk ||
    clashes.length > irreducibleEndpointClashes

  // Layer 2 gravity-slope legal-cavity rescue (`mode: 'gravity-slope'`, IMC 307.2.1): invoked only when fast geometric sweeps still have hard defects
  if (hasCondHardDefect && cavityContext) {
    const cavityCond = routeHvacViaLegalCavity({
      cavityContext,
      from,
      to,
      mode: 'gravity-slope',
      ductHalfSpanM: 0.02,
      clearanceM: 0.02,
      minSlopeInPerFt: slopeInPerFt,
      roofClearanceM: 0.06,
      preferWallFollowing: !bestConcealedOk,
      reserveOnCommit: false,
      extraObstacles: obstacles,
    })
    if (cavityCond.path.length >= 2) {
      const cand = cleanPath([...cavityCond.path])
      const candInBounds = withinXzBounds(cand)
      if (!xzBounds || candInBounds) {
        const candFootprintOk = isFootprintOk(cand)
        const candRoofOk = isRoofOk(cand)
        const candJoistOk = isJoistOk(cand)
        const c = checkClashes(cand)
        const candConcealedOk = isConcealedOk(cand)
        if (isBetterCond(candInBounds, candFootprintOk, candRoofOk, candJoistOk, c.length, candConcealedOk)) {
          const slopeCheck = measureCondensateSlope(cand)
          if (
            !slopeCheck.hasUphillSegment &&
            (slopeCheck.horizontalDistFt < 1.0 || slopeCheck.overallSlopeInPerFt >= minPlacementSlope)
          ) {
            best = cand
            clashes = c
            bestRoofOk = candRoofOk
            bestJoistOk = candJoistOk
            bestInBounds = candInBounds
            bestFootprintOk = candFootprintOk
            bestConcealedOk = candConcealedOk
            detoured = true
          }
        }
      }
    }
  }

  if (reserveOnCommit === true && cavityContext && best.length >= 2) {
    cavityContext.occupancy.reserveRun({
      runId: runId ?? `hvac-condensate-${nextHvacCavityRunSeq++}`,
      trade: 'hvac',
      path: best,
      halfXZ: 0.02,
      halfY: 0.02,
      clearanceM: 0.02,
    })
  }

  const measured = measureCondensateSlope(best)
  const warnings: string[] = []
  if (from[1] < to[1]) {
    warnings.push(
      `IMC 307.2.1: Condensate target elevation (${to[1]}m) is above source pan (${from[1]}m); gravity condensate cannot drain uphill without a condensate pump.`,
    )
  }

  return {
    path: best,
    slopeInPerFt: measured.overallSlopeInPerFt,
    lengthFt: round2(polylineLengthM(best) * METERS_TO_FEET),
    detoured,
    clashes,
    warnings,
  }
}

const sceneClearancesCache = new WeakMap<
  Readonly<Record<string, SceneNodeLike>>,
  DuctFramingClearance[]
>()

/**
 * Shared WeakMap-memoized helper collecting all framing penetrations & dropped-soffit chases
 * across every `hvac:duct-run` in the scene.
 */
export function collectSceneFramingClearances(
  nodes: Readonly<Record<string, SceneNodeLike>>,
): DuctFramingClearance[] {
  const cached = sceneClearancesCache.get(nodes)
  if (cached) return cached

  const out: DuctFramingClearance[] = []
  for (const n of Object.values(nodes)) {
    if (n.type !== 'hvac:duct-run' || !Array.isArray(n.path)) continue
    const lvlId = resolveNodeLevelId(nodes, n)
    const walls = extractWallSegments(nodes, lvlId)
    const framingContext = extractHvacFramingContext(nodes, lvlId)
    out.push(
      ...computeDuctFramingClearances({
        ductRunId: n.id,
        path: n.path as ReadonlyArray<Vec3>,
        shape: (n.shape as DuctShape) || 'round',
        widthIn: typeof n.width === 'number' ? n.width : 14,
        heightIn: typeof n.height === 'number' ? n.height : 8,
        diameterIn: typeof n.diameter === 'number' ? n.diameter : 6,
        walls,
        framingContext,
      }),
    )
  }
  sceneClearancesCache.set(nodes, out)
  return out
}
