/**
 * One-Click IMC / ACCA Manual J-D-S HVAC Auto-Population Planner (`src/imc/autopopulate.ts`).
 *
 * Scans live Pascal rooms, walls, and Priority #1/#2 obstacles (Structural, Plumbing, NEC 110.26(E))
 * to generate a complete, code-compliant 3D HVAC network:
 *   - Room-by-room ACCA Manual J heating/cooling load & tonnage sizing
 *   - Air handler / condensing gas furnace + outdoor heat pump / AC condenser (or multi-zone mini-split / RTU)
 *   - Supply & Return Plenums + sized rectangular main trunks + ACCA Manual D round branches
 *   - Supply registers/diffusers, central return grille, bedroom transfer grilles, smart thermostat
 *   - Insulated refrigerant lineset + gravity-sloped 3/4" PVC condensate drain (IMC 307.2)
 *   - Optional ASHRAE 62.2 ERV + bath/kitchen exhaust fans & ducts
 *   - Standardized `electricalDemand` metadata for automatic `@kruschdev/pascal-plugin-electrical` breaker allocation
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type SceneNodeLike as KernelSceneNodeLike,
  type TaggedOpeningPrism,
  TradeOccupancyGrid,
  compileBuildingAnatomy,
  countPathOpeningPrismHits,
  evaluatePlacementCandidate,
  segmentIntersectsOrientedPrismY,
} from '@kruschdev/pascal-mep-kernel'
import {
  type ElectricalPowerDemand,
  type SceneNodeLike,
  type Vec3,
  belongsToLevel,
  extractHvacFramingContext,
  extractVaultedCeilingVolumes,
  getHvacEquipmentElectricalDemand,
  inferLevelCeilingJoistGrid,
  snapRiserToJoistBay,
} from './framing-interop'
import {
  type DetectedFurnishingHvacItem,
  detectFurnishingHvacItems,
} from './furnishings-interop'
import {
  type AtticRoofEnvelope,
  type DuctClashMargin,
  type HvacLegalCavityContext,
  type HvacObstacle,
  type RoomPolygon2D,
  type WallSegment2D,
  type XzBounds2D,
  buildAtticRoofEnvelope,
  createHvacLegalCavityContext,
  detectHvacClashes,
  distancePointToSegment2D,
  extractHvacObstacles,
  extractRoomPolygons,
  extractWallSegments,
  findNearestExteriorWallPoints,
  isOpenConceptLivingKitchenRoom,
  isPointInsideBuildingFootprint,
  isPointStrictlyInsideBuilding,
  minRafterBottomYOverFootprint,
  minRoofYOverFootprint,
  pathClearOfCeilingJoists,
  pathClearOfOpenRoomHang,
  pathClearOfRoof,
  pathCrossesAnyPolygon2D,
  pointInPolygon2D,
  resolveLevelHeightM,
  resolveLowerWalledLevels,
  roomHasKitchenZone,
  routeCondensateDrain,
  routeHvacDuctRun,
  safeRoofCorridorHalfWidth,
  segmentCrossesOutdoorVoid,
} from './routing'
import {
  IECC_ATTIC_DUCT_INSULATION_RULE,
  IMC_CONDENSER_DOOR_CLEARANCE_RULE,
  IMC_CONDENSER_SIBLING_CLEARANCE_RULE,
  IMC_CONDENSER_WINDOW_PLUMBING_CLEARANCE_RULE,
  IMC_PROHIBITED_RETURN_CATEGORIES,
  IMC_PROHIBITED_RETURN_ZONES_RULE,
  IMC_RULE_THRESHOLDS,
} from './rules'
import {
  calculateAshrae622Ventilation,
  calculateManualJLoad,
  sizeDuctForCfm,
  sizeHvacEquipment,
} from './sizing'
import {
  CLIMATE_ZONES,
  type ClimateZone,
  type CodeEdition,
  type DuctMaterial,
  type DuctPlenumLocation,
  type DuctShape,
  HVAC_EQUIPMENT_SPECS,
  HVAC_TERMINAL_SPECS,
  type HvacDuctSystem,
  type HvacEquipmentKind,
  type HvacPlenumKind,
  type HvacSystemType,
  type HvacSystemTypeInput,
  type HvacTerminalKind,
  INCHES_TO_METERS,
  type OccupancyType,
  type RefrigerantType,
  normalizeHvacSystemType,
  round2,
} from './tables'

const AUXILIARY_EQUIPMENT_KINDS = new Set(['bath-exhaust-fan', 'range-hood'])
const AUXILIARY_TERMINAL_KINDS = new Set(['smart-thermostat', 'zone-sensor'])

/**
 * Returns existing primary blueprint HVAC nodes on `levelId` (`hvac:duct-run`, `hvac:plenum`,
 * primary conditioning/ventilation `hvac:equipment`, or primary air-delivery `hvac:terminal`).
 * Standalone auxiliary nodes (`smart-thermostat`, `zone-sensor`, `bath-exhaust-fan`, `range-hood`)
 * are ignored so they never silently block additive autopopulation on an otherwise unconditioned level.
 */
export function findExplicitBlueprintHvacNodes(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null,
): SceneNodeLike[] {
  return Object.values(nodes).filter((n) => {
    if (!belongsToLevel(nodes, n, levelId)) return false
    if (n.type === 'hvac:duct-run' || n.type === 'hvac:plenum') return true
    if (n.type === 'hvac:equipment') {
      const kind = typeof n.equipmentKind === 'string' ? n.equipmentKind : ''
      return !AUXILIARY_EQUIPMENT_KINDS.has(kind)
    }
    if (n.type === 'hvac:terminal') {
      const kind = typeof n.terminalKind === 'string' ? n.terminalKind : ''
      return !AUXILIARY_TERMINAL_KINDS.has(kind)
    }
    return false
  })
}

export type HvacAutoPopulateOptions = {
  levelId?: string | null
  codeEdition?: CodeEdition
  occupancy?: OccupancyType
  climateZone?: ClimateZone
  systemType?: HvacSystemTypeInput
  plenumLocation?: DuctPlenumLocation
  refrigerant?: RefrigerantType
  wallR?: number
  atticR?: number
  includeErv?: boolean
  includeExhaustFans?: boolean
  secondaryWingSystem?: 'auto' | 'ducted' | 'mini-split'
  /** Incremental mode: adopt newly placed unlinked furnishing/catalog grates & equipment and route ducts to existing trunks without wiping existing HVAC nodes. */
  syncOnly?: boolean
  /** Blueprint-respecting guard: when true and explicit HVAC equipment or duct runs already exist on the target level, preserve them untouched instead of generating duplicate autopopulated trunks/equipment on top of blueprint lines. */
  preserveBlueprintLayout?: boolean
}

export type WingPartitionZone = {
  label: string
  preferredOutdoorSide: 'west' | 'east' | 'north' | 'south'
  rooms: RoomPolygon2D[]
  conditionedRoomIds: string[]
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number; cx: number; cz: number }
  indoorBounds: XzBounds2D
  designCfm: number
  recommendedTons: number
}

export type DualWingPartitionResult = {
  axis: 'x' | 'z'
  splitCoord: number
  reason: 'over-5-ton-limit' | 'concave-courtyard-wings'
  courtyardVoidSeparated: boolean
  wings: readonly [WingPartitionZone, WingPartitionZone]
}

export type PlannedHvacEquipmentSpec = {
  id: string
  name: string
  equipmentKind: HvacEquipmentKind
  position: Vec3
  rotation: number
  roomName: string
  coolingTons: number
  heatingBtuh: number
  gasBtuh: number
  heatStripKw?: number
  airflowCfm: number
  seer2: number
  hspf2: number
  refrigerant: RefrigerantType
  hasSecondaryDrainPan: boolean
  hasFloatSwitch: boolean
  hasDisconnectWithinSight: boolean
  orientation?: 'vertical' | 'horizontal'
  heightM?: number
  electricalDemand: ElectricalPowerDemand
  furnishingSourceId?: string
  catalogSku?: string
  roughInOnly?: boolean
}

export type PlannedHvacPlenumSpec = {
  id: string
  name: string
  plenumKind: HvacPlenumKind
  position: Vec3
  rotation: number
  widthIn: number
  heightIn: number
  depthIn: number
  airflowCfm: number
  staticPressureInWg: number
  insulationR: number
  heightM?: number
}

export type PlannedHvacTerminalSpec = {
  id: string
  name: string
  terminalKind: HvacTerminalKind
  position: Vec3
  rotation: number
  roomName: string
  designCfm: number
  neckSizeIn: number
  throwFt: number
  furnishingSourceId?: string
  catalogSku?: string
  roughInOnly?: boolean
}

export type PlannedHvacDuctRunSpec = {
  id: string
  name: string
  system: HvacDuctSystem
  shape: DuctShape
  material: DuctMaterial
  width: number
  height: number
  diameter: number
  path: Vec3[]
  airflowCfm: number
  velocityFpm: number
  frictionRateInWgPer100Ft: number
  insulationR: number
  sourceNodeId?: string
  targetNodeId?: string
  showFramingClearances: boolean
}

export type HvacAutoPopulatePlan = {
  levelId: string | null
  codeEdition: CodeEdition
  climateZone: ClimateZone
  systemType: HvacSystemType
  plenumLocation: DuctPlenumLocation
  load: ReturnType<typeof calculateManualJLoad>
  equipmentSpec: ReturnType<typeof sizeHvacEquipment>
  ventilation: ReturnType<typeof calculateAshrae622Ventilation>
  equipment: PlannedHvacEquipmentSpec[]
  plenums: PlannedHvacPlenumSpec[]
  terminals: PlannedHvacTerminalSpec[]
  ductRuns: PlannedHvacDuctRunSpec[]
  summary: string
}

function nearestPointOnSpine(
  spine: ReadonlyArray<Vec3>,
  x: number,
  z: number,
  fallbackY: number,
  footprintContains?: (px: number, pz: number) => boolean,
): Vec3 {
  let bestPt: Vec3 = spine[0] ?? [x, fallbackY, z]
  let bestDist = Infinity
  let bestInteriorPt: Vec3 | null = null
  let bestInteriorDist = Infinity
  for (let i = 1; i < spine.length; i++) {
    const a = spine[i - 1]!
    const b = spine[i]!
    const dx = b[0] - a[0]
    const dz = b[2] - a[2]
    const lenSq = dx * dx + dz * dz
    if (lenSq < 1e-4) continue
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[2]) * dz) / lenSq))
    const px = a[0] + dx * t
    const py = a[1] + (b[1] - a[1]) * t
    const pz = a[2] + dz * t
    const d = Math.hypot(x - px, z - pz)
    const pt: Vec3 = [round2(px), round2(py), round2(pz)]
    if (d < bestDist) {
      bestDist = d
      bestPt = pt
    }
    if (footprintContains && d < bestInteriorDist && !segmentCrossesOutdoorVoid(pt, [x, py, z], footprintContains, 0.5)) {
      bestInteriorDist = d
      bestInteriorPt = pt
    }
  }
  return bestInteriorPt ?? bestPt
}

function sceneBounds(
  walls: ReadonlyArray<{ start: readonly [number, number]; end: readonly [number, number] }>,
  rooms: ReadonlyArray<{ category?: string; polygon: ReadonlyArray<readonly [number, number]> }>,
) {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  // When walls span a 2D footprint (> 0.5m in both X and Z), derive building bounds strictly
  // from walled geometry so outdoor pools, patios, decks, and yards never inflate the envelope (VIS-06),
  // while guarding single/collinear wall scenes from degenerate zero-width clamping (R2-HVC-03).
  for (const w of walls) {
    minX = Math.min(minX, w.start[0], w.end[0])
    maxX = Math.max(maxX, w.start[0], w.end[0])
    minZ = Math.min(minZ, w.start[1], w.end[1])
    maxZ = Math.max(maxZ, w.start[1], w.end[1])
  }
  if (Number.isFinite(minX) && maxX - minX > 0.5 && maxZ - minZ > 0.5) {
    return { minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2 }
  }
  const interiorRooms = rooms.filter((r) => r.category !== 'exterior')
  const srcRooms = interiorRooms.length > 0 ? interiorRooms : rooms
  for (const r of srcRooms) {
    for (const [x, z] of r.polygon) {
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minZ = Math.min(minZ, z)
      maxZ = Math.max(maxZ, z)
    }
  }
  if (!Number.isFinite(minX)) return { minX: 0, maxX: 10, minZ: 0, maxZ: 8, cx: 5, cz: 4 }
  return { minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2 }
}

function clampToSpan(val: number, lo: number, hi: number): number {
  if (hi < lo) return round2((lo + hi) / 2)
  return round2(Math.max(lo, Math.min(hi, val)))
}

function minClearanceToObstaclesXZ(
  x: number,
  z: number,
  obstacles: ReadonlyArray<HvacObstacle>,
): number {
  let minDist = Infinity
  for (const obs of obstacles) {
    const dx = x < obs.box.minX ? obs.box.minX - x : x > obs.box.maxX ? x - obs.box.maxX : 0
    const dz = z < obs.box.minZ ? obs.box.minZ - z : z > obs.box.maxZ ? z - obs.box.maxZ : 0
    const d = Math.hypot(dx, dz)
    if (d < minDist) minDist = d
  }
  return minDist
}

function isInsideWithMargin(
  x: number,
  z: number,
  poly: ReadonlyArray<readonly [number, number]>,
  margin = 0.22,
): boolean {
  return (
    pointInPolygon2D(x, z, poly) &&
    pointInPolygon2D(x + margin, z, poly) &&
    pointInPolygon2D(x - margin, z, poly) &&
    pointInPolygon2D(x, z + margin, poly) &&
    pointInPolygon2D(x, z - margin, poly)
  )
}

/**
 * Pick an equipment placement spot near `basePos` that stays well clear of existing
 * Priority #1 Structural columns, Priority #2 Plumbing equipment/manifolds/pipes,
 * and NEC 110.26(A)/(E) electrical panel spaces so HVAC never drops on top of a water heater,
 * invades a panel's working space, or escapes its target room polygon.
 */
function findClearMechanicalSpot(
  baseX: number,
  baseZ: number,
  obstacles: ReadonlyArray<HvacObstacle>,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  minClearanceM = 0.85,
  compactRings = false,
  insidePolygon?: ReadonlyArray<readonly [number, number]>,
): [number, number] {
  const baseInside = !insidePolygon || pointInPolygon2D(baseX, baseZ, insidePolygon)
  if (obstacles.length === 0 && baseInside) return [round2(baseX), round2(baseZ)]
  const rings: ReadonlyArray<readonly [number, number]> = compactRings
    ? [
        [0, 0],
        [0.35, 0],
        [-0.35, 0],
        [0, 0.35],
        [0, -0.35],
        [0.45, 0],
        [-0.45, 0],
        [0, 0.45],
        [0, -0.45],
        [0.65, 0.55],
        [-0.65, 0.55],
        [0.65, -0.55],
        [-0.65, -0.55],
        [0.95, 0],
        [-0.95, 0],
        [0, 0.95],
        [0, -0.95],
        [1.25, 0.85],
        [-1.25, 0.85],
        [1.25, -0.85],
        [-1.25, -0.85],
      ]
    : [
        [0, 0],
        [0.55, 0],
        [-0.55, 0],
        [0, 0.55],
        [0, -0.55],
        [0.85, 0],
        [-0.85, 0],
        [0, 0.85],
        [0, -0.85],
        [0.85, 0.65],
        [-0.85, 0.65],
        [0.85, -0.65],
        [-0.85, -0.65],
        [1.1, 0],
        [-1.1, 0],
        [0, 1.1],
        [0, -1.1],
        [1.3, 1.1],
        [-1.3, 1.1],
        [1.3, -1.1],
        [-1.3, -1.1],
        [2.0, 0],
        [-2.0, 0],
        [0, 2.0],
        [0, -2.0],
        [2.2, 1.6],
        [-2.2, 1.6],
        [2.2, -1.6],
        [-2.2, -1.6],
      ]

  const evalPass = (requireMargin: boolean): { spot: [number, number] | null; clear: number; met: boolean } => {
    let best: [number, number] | null = null
    let bestClear = -1
    for (const [ox, oz] of rings) {
      const cx = round2(baseX + ox)
      const cz = round2(baseZ + oz)
      if (!insidePolygon) {
        if (cx < bounds.minX + 0.35 || cx > bounds.maxX - 0.35 || cz < bounds.minZ + 0.35 || cz > bounds.maxZ - 0.35) {
          continue
        }
      } else {
        const ok = requireMargin ? isInsideWithMargin(cx, cz, insidePolygon, 0.22) : pointInPolygon2D(cx, cz, insidePolygon)
        if (!ok) continue
      }
      const clear = minClearanceToObstaclesXZ(cx, cz, obstacles)
      if (clear >= minClearanceM) return { spot: [cx, cz], clear, met: true }
      if (clear > bestClear) {
        bestClear = clear
        best = [cx, cz]
      }
    }
    return { spot: best, clear: bestClear, met: false }
  }

  if (insidePolygon) {
    const withMargin = evalPass(true)
    if (withMargin.met && withMargin.spot) return withMargin.spot
    const strict = evalPass(false)
    if (strict.met && strict.spot) return strict.spot
    if (withMargin.spot && withMargin.clear >= strict.clear - 0.05) return withMargin.spot
    if (strict.spot) return strict.spot
  } else {
    const res = evalPass(false)
    if (res.spot) return res.spot
  }
  return [round2(baseX), round2(baseZ)]
}

function findClearSpotForRiser(params: {
  baseX: number
  baseZ: number
  y0: number
  y1: number
  clashSpan: DuctClashMargin
  obstacles: ReadonlyArray<HvacObstacle>
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  minFloorClearanceM?: number
  insidePolygon?: ReadonlyArray<readonly [number, number]>
  excludePolygons?: ReadonlyArray<ReadonlyArray<readonly [number, number]>>
  floorObstacles?: ReadonlyArray<HvacObstacle>
  roofConstraint?: {
    roof: AtticRoofEnvelope
    requiredTopY: number
    preferRidgeWeight?: number
    footprintHalfW?: number
    footprintHalfD?: number
  }
}): { spot: [number, number]; riserClashes: number; floorClear: number; foundValid: boolean } {
  const {
    baseX,
    baseZ,
    y0,
    y1,
    clashSpan,
    obstacles,
    bounds,
    minFloorClearanceM = 0.35,
    insidePolygon,
    excludePolygons,
    floorObstacles = obstacles,
    roofConstraint,
  } = params

  const hasValidWallSpan = bounds.maxX - bounds.minX > 0.35 && bounds.maxZ - bounds.minZ > 0.35
  const inWallEnvelope = (x: number, z: number, inset: number): boolean =>
    !hasValidWallSpan ||
    (x >= bounds.minX + inset && x <= bounds.maxX - inset && z >= bounds.minZ + inset && z <= bounds.maxZ - inset)

  const candSet: Array<readonly [number, number]> = [[round2(baseX), round2(baseZ)]]
  for (const r of [0.35, 0.55, 0.78, 1.05, 1.4, 1.85, 2.4, 3.1]) {
    candSet.push(
      [round2(baseX + r), round2(baseZ)],
      [round2(baseX - r), round2(baseZ)],
      [round2(baseX), round2(baseZ + r)],
      [round2(baseX), round2(baseZ - r)],
      [round2(baseX + r * 0.75), round2(baseZ + r * 0.75)],
      [round2(baseX - r * 0.75), round2(baseZ + r * 0.75)],
      [round2(baseX + r * 0.75), round2(baseZ - r * 0.75)],
      [round2(baseX - r * 0.75), round2(baseZ - r * 0.75)],
    )
  }

  if (insidePolygon && insidePolygon.length >= 3) {
    let pMinX = Infinity
    let pMaxX = -Infinity
    let pMinZ = Infinity
    let pMaxZ = -Infinity
    for (const [px, pz] of insidePolygon) {
      if (px < pMinX) pMinX = px
      if (px > pMaxX) pMaxX = px
      if (pz < pMinZ) pMinZ = pz
      if (pz > pMaxZ) pMaxZ = pz
    }
    const steps = 5
    for (let ix = 1; ix <= steps; ix++) {
      for (let iz = 1; iz <= steps; iz++) {
        const gx = round2(pMinX + ((pMaxX - pMinX) * ix) / (steps + 1))
        const gz = round2(pMinZ + ((pMaxZ - pMinZ) * iz) / (steps + 1))
        candSet.push([gx, gz])
      }
    }
  }

  // When searching for attic placement under a pitched roof, sample along the ridge centerline
  // AND a 5x5 interior grid so asymmetric hip/multi-segment roofs find the true highest peak.
  if (roofConstraint?.roof.hasRoofAbove) {
    const r = roofConstraint.roof
    const ridgeSteps = 9
    for (let i = 1; i <= ridgeSteps; i++) {
      const frac = i / (ridgeSteps + 1)
      if (r.ridgeAlongX) {
        const rx = round2(bounds.minX + 0.45 + (bounds.maxX - bounds.minX - 0.9) * frac)
        candSet.push([rx, round2(r.center)])
      } else {
        const rz = round2(bounds.minZ + 0.45 + (bounds.maxZ - bounds.minZ - 0.9) * frac)
        candSet.push([round2(r.center), rz])
      }
    }
    const gridSteps = 5
    const spanX = bounds.maxX - bounds.minX
    const spanZ = bounds.maxZ - bounds.minZ
    if (spanX > 1.0 && spanZ > 1.0) {
      for (let ix = 1; ix <= gridSteps; ix++) {
        for (let iz = 1; iz <= gridSteps; iz++) {
          candSet.push([
            round2(bounds.minX + (spanX * ix) / (gridSteps + 1)),
            round2(bounds.minZ + (spanZ * iz) / (gridSteps + 1)),
          ])
        }
      }
    }
  }

  let bestSpot: [number, number] = [
    hasValidWallSpan ? clampToSpan(baseX, bounds.minX + 0.15, bounds.maxX - 0.15) : round2(baseX),
    hasValidWallSpan ? clampToSpan(baseZ, bounds.minZ + 0.15, bounds.maxZ - 0.15) : round2(baseZ),
  ]
  let bestClashes = Infinity
  let bestClear = -1
  let bestScore = -Infinity
  const seen = new Set<string>()

  for (const [cx, cz] of candSet) {
    const key = `${cx},${cz}`
    if (seen.has(key)) continue
    seen.add(key)

    let hasMargin = true
    if (insidePolygon) {
      if (!pointInPolygon2D(cx, cz, insidePolygon)) continue
      if (!inWallEnvelope(cx, cz, 0.15)) continue
      hasMargin = isInsideWithMargin(cx, cz, insidePolygon, 0.18)
    } else if (!inWallEnvelope(cx, cz, 0.25)) {
      continue
    }

    if (excludePolygons && excludePolygons.length > 0 && excludePolygons.some((ep) => pointInPolygon2D(cx, cz, ep))) {
      continue
    }

    if (roofConstraint && roofConstraint.roof.hasRoofAbove) {
      const roofClearY = minRoofYOverFootprint(
        roofConstraint.roof,
        cx,
        cz,
        roofConstraint.footprintHalfW ?? 0,
        roofConstraint.footprintHalfD ?? 0,
      )
      if (roofClearY < roofConstraint.requiredTopY) continue
      if (!roofConstraint.roof.isFlatRoof && typeof roofConstraint.roof.rafterBottomY === 'function') {
        const rafterClearY = minRafterBottomYOverFootprint(
          roofConstraint.roof,
          cx,
          cz,
          roofConstraint.footprintHalfW ?? 0,
          roofConstraint.footprintHalfD ?? 0,
        )
        if (rafterClearY < roofConstraint.requiredTopY - 0.14) continue
      }
    }

    const riserClashes = detectHvacClashes(
      [
        [cx, y0, cz],
        [cx, y1, cz],
      ],
      obstacles,
      clashSpan,
    ).length
    const floorClear = minClearanceToObstaclesXZ(cx, cz, floorObstacles)
    const distPen = Math.hypot(cx - baseX, cz - baseZ) * 4
    const ridgePen = (() => {
      if (!roofConstraint || !roofConstraint.roof.hasRoofAbove) return 0
      const r = roofConstraint.roof
      const cX = r.ridgeAlongX ? cx : r.center
      const cZ = r.ridgeAlongX ? r.center : cz
      // On twin-gable / multi-ridge roofs where the geometric centerline is a low valley,
      // reward local attic headroom instead of pulling trunks back toward the valley.
      if (r.roofYAt(cX, cZ) < roofConstraint.requiredTopY) {
        const localRoofY = minRoofYOverFootprint(
          r,
          cx,
          cz,
          roofConstraint.footprintHalfW ?? 0,
          roofConstraint.footprintHalfD ?? 0,
        )
        return -Math.min(1.5, Math.max(0, localRoofY - roofConstraint.requiredTopY)) * 12
      }
      return Math.abs((r.ridgeAlongX ? cz : cx) - r.center) * (roofConstraint.preferRidgeWeight ?? 22)
    })()
    const score =
      (riserClashes === 0 ? 1000 : -riserClashes * 220) +
      (floorClear >= minFloorClearanceM ? 100 : floorClear * 80) +
      Math.min(1.5, floorClear) * 8 +
      (hasMargin ? 12 : 0) -
      distPen -
      ridgePen

    if (score > bestScore) {
      bestScore = score
      bestSpot = [cx, cz]
      bestClashes = riserClashes
      bestClear = floorClear
    }
  }

  const foundValid = Number.isFinite(bestClashes)
  if (!foundValid) {
    const fallback = findClearMechanicalSpot(baseX, baseZ, floorObstacles, bounds, minFloorClearanceM, true, insidePolygon)
    bestSpot = [
      hasValidWallSpan ? clampToSpan(fallback[0], bounds.minX + 0.15, bounds.maxX - 0.15) : fallback[0],
      hasValidWallSpan ? clampToSpan(fallback[1], bounds.minZ + 0.15, bounds.maxZ - 0.15) : fallback[1],
    ]
    bestClashes = detectHvacClashes(
      [
        [bestSpot[0], y0, bestSpot[1]],
        [bestSpot[0], y1, bestSpot[1]],
      ],
      obstacles,
      clashSpan,
    ).length
    bestClear = minClearanceToObstaclesXZ(bestSpot[0], bestSpot[1], floorObstacles)
  }

  return { spot: bestSpot, riserClashes: bestClashes, floorClear: bestClear, foundValid }
}

function findWallTuckedCornerSpot(
  room: { polygon: ReadonlyArray<readonly [number, number]>; centroid: readonly [number, number] },
  obstacles: ReadonlyArray<HvacObstacle>,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  insetM = 0.48,
  minClearanceM = 1.1,
  preferNearPt?: readonly [number, number] | null,
  riserCheck?: {
    y0: number
    y1: number
    clashSpan: DuctClashMargin
    allObstacles: ReadonlyArray<HvacObstacle>
    roofConstraint?: {
      roof: AtticRoofEnvelope
      requiredTopY: number
      footprintHalfW?: number
      footprintHalfD?: number
    }
  },
): { spot: [number, number]; riserClashes: number; floorClear: number } {
  const poly = room.polygon
  const candidates: Array<readonly [number, number]> = []

  // Gather corner-inset, wall-mid-inset, quarter-wall-inset, and interior candidates strictly inside the room
  // so mechanical equipment tucks neatly against walls/corners while clearing plumbing equipment & headers.
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    const dxC = room.centroid[0] - a[0]
    const dzC = room.centroid[1] - a[1]
    const lenC = Math.hypot(dxC, dzC)
    if (lenC > insetM * 1.15) {
      candidates.push([round2(a[0] + (dxC / lenC) * insetM), round2(a[1] + (dzC / lenC) * insetM)])
    }
    for (const frac of [0.5, 0.25, 0.75, 0.15, 0.85]) {
      const mx = a[0] + (b[0] - a[0]) * frac
      const mz = a[1] + (b[1] - a[1]) * frac
      const dxM = room.centroid[0] - mx
      const dzM = room.centroid[1] - mz
      const lenM = Math.hypot(dxM, dzM)
      if (lenM > insetM * 1.1) {
        candidates.push([round2(mx + (dxM / lenM) * insetM), round2(mz + (dzM / lenM) * insetM)])
      }
    }
  }
  candidates.push([round2(room.centroid[0]), round2(room.centroid[1])])

  const evalRiser = (cx: number, cz: number): number =>
    riserCheck
      ? detectHvacClashes(
          [
            [cx, riserCheck.y0, cz],
            [cx, riserCheck.y1, cz],
          ],
          riserCheck.allObstacles,
          riserCheck.clashSpan,
        ).length
      : 0

  const isOverheadRoofClear = (cx: number, cz: number): boolean => {
    const rc = riserCheck?.roofConstraint
    if (!rc) return true
    const hw = rc.footprintHalfW ?? 0.2
    const hd = rc.footprintHalfD ?? hw
    if (minRoofYOverFootprint(rc.roof, cx, cz, hw, hd) < rc.requiredTopY) return false
    if (!rc.roof.isFlatRoof && typeof rc.roof.rafterBottomY === 'function') {
      if (minRafterBottomYOverFootprint(rc.roof, cx, cz, hw, hd) < rc.requiredTopY - 0.14) return false
    }
    return true
  }

  let best: [number, number] | null = null
  let bestScore = -Infinity
  let bestRiserClashes = Infinity
  let bestFloorClear = -1
  let bestRoofClear = false
  for (const [cx, cz] of candidates) {
    if (!isInsideWithMargin(cx, cz, poly, 0.24)) continue
    if (cx < bounds.minX + 0.3 || cx > bounds.maxX - 0.3 || cz < bounds.minZ + 0.3 || cz > bounds.maxZ - 0.3) continue
    const clear = minClearanceToObstaclesXZ(cx, cz, obstacles)
    const rClashes = evalRiser(cx, cz)
    const roofOk = isOverheadRoofClear(cx, cz)
    const prefPenalty = preferNearPt ? Math.hypot(cx - preferNearPt[0], cz - preferNearPt[1]) * 1.5 : 0
    const score =
      (rClashes === 0 ? 500 : -rClashes * 200) +
      (roofOk ? 240 : -360) +
      (clear >= minClearanceM ? 100 : clear * 60) +
      Math.min(2.0, clear) * 10 -
      prefPenalty
    if (score > bestScore) {
      bestScore = score
      best = [cx, cz]
      bestRiserClashes = rClashes
      bestFloorClear = clear
      bestRoofClear = roofOk
    }
  }

  if (best && bestRiserClashes === 0 && bestRoofClear && bestFloorClear >= minClearanceM * 0.75) {
    return { spot: best, riserClashes: bestRiserClashes, floorClear: bestFloorClear }
  }
  const fallbackBase = best ?? room.centroid
  if (riserCheck) {
    const res = findClearSpotForRiser({
      baseX: fallbackBase[0],
      baseZ: fallbackBase[1],
      y0: riserCheck.y0,
      y1: riserCheck.y1,
      clashSpan: riserCheck.clashSpan,
      obstacles: riserCheck.allObstacles,
      bounds,
      minFloorClearanceM: minClearanceM,
      insidePolygon: poly,
      floorObstacles: obstacles,
      ...(riserCheck.roofConstraint
        ? {
            roofConstraint: {
              roof: riserCheck.roofConstraint.roof,
              requiredTopY: riserCheck.roofConstraint.requiredTopY,
              preferRidgeWeight: 10,
              footprintHalfW: riserCheck.roofConstraint.footprintHalfW ?? 0.2,
              footprintHalfD:
                riserCheck.roofConstraint.footprintHalfD ??
                riserCheck.roofConstraint.footprintHalfW ??
                0.2,
            },
          }
        : {}),
    })
    if (best && bestRiserClashes < res.riserClashes && (bestRoofClear || !isOverheadRoofClear(res.spot[0], res.spot[1]))) {
      return { spot: best, riserClashes: bestRiserClashes, floorClear: bestFloorClear }
    }
    return res
  }
  const fb = findClearMechanicalSpot(fallbackBase[0], fallbackBase[1], obstacles, bounds, minClearanceM, false, poly)
  return { spot: fb, riserClashes: 0, floorClear: minClearanceToObstaclesXZ(fb[0], fb[1], obstacles) }
}

function snapPointToRoomWall(
  room: { polygon: ReadonlyArray<readonly [number, number]>; centroid: readonly [number, number] },
  walls: ReadonlyArray<{
    start: readonly [number, number]
    end: readonly [number, number]
    lengthM: number
    thicknessM: number
    ux: number
    uz: number
    nx: number
    nz: number
  }>,
  y: number,
  insetM = 0.06,
  footprintContains?: (x: number, z: number) => boolean,
  otherSideAllowed?: (x: number, z: number) => boolean,
): { position: Vec3; rotation: number; matchedWall: boolean } {
  let bestPos: Vec3 = [round2(room.centroid[0]), round2(y), round2(room.centroid[1])]
  let bestRot = 0
  let bestScore = -Infinity
  let matchedWall = false

  for (const w of walls) {
    if (w.lengthM < 0.8) continue
    // Sample midpoint along each wall and check whether the inward face lands inside the target room
    for (const frac of [0.5, 0.35, 0.65]) {
      const wx = w.start[0] + w.ux * w.lengthM * frac
      const wz = w.start[1] + w.uz * w.lengthM * frac
      const offset = w.thicknessM / 2 + insetM
      for (const sign of [1, -1] as const) {
        const px = round2(wx + w.nx * sign * offset)
        const pz = round2(wz + w.nz * sign * offset)
        if (!pointInPolygon2D(px, pz, room.polygon)) continue
        const distToCentroid = Math.hypot(px - room.centroid[0], pz - room.centroid[1])
        // Prefer interior partition walls (other side is also inside the building and not garage/wet-room) and spots close to room center
        const otherX = wx - w.nx * sign * (w.thicknessM / 2 + 0.35)
        const otherZ = wz - w.nz * sign * (w.thicknessM / 2 + 0.35)
        const otherInsideBuilding = footprintContains ? footprintContains(otherX, otherZ) : true
        const isInteriorWall = otherInsideBuilding && !pointInPolygon2D(otherX, otherZ, room.polygon) && w.lengthM >= 1.2
        const allowedOther = otherSideAllowed ? otherSideAllowed(otherX, otherZ) : true
        // A disallowed far side (garage, wet room, open porch/exterior) is a hard reject, never a soft penalty:
        // otherwise a room whose every wall is disallowed would still vent into the worst neighbour.
        if (!allowedOther) continue
        const score =
          (isInteriorWall ? 20 : 0) +
          (frac === 0.5 ? 4 : 0) -
          distToCentroid
        if (score > bestScore) {
          bestScore = score
          bestPos = [px, round2(y), pz]
          bestRot = round2(Math.atan2(w.nx * sign, w.nz * sign))
          matchedWall = true
        }
      }
    }
  }

  return { position: bestPos, rotation: bestRot, matchedWall }
}

function snapToHalfTon(tons: number): number {
  const clamped = Math.max(1.5, Math.min(5.0, tons))
  return Math.round(clamped * 2) / 2
}

/**
 * Partition rooms into two balanced, non-overlapping wings along X or Z, strongly preferring splits
 * that separate concave U-shaped courtyard wings across the outdoor void while keeping both wings <= 5.0 Tons.
 */
export function partitionRoomsIntoTwoWings(params: {
  rooms: ReadonlyArray<RoomPolygon2D>
  conditionedLoadRows: ReadonlyArray<{ roomId: string; designCfm: number }>
  totalTons: number
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number; cx: number; cz: number }
  indoorBounds: XzBounds2D
  levelH: number
  footprintContains?: (x: number, z: number) => boolean
  minRoomsPerWing?: number
  minCfmShare?: number
}): { bestOverall: Omit<DualWingPartitionResult, 'reason'> | null; bestCourtyard: Omit<DualWingPartitionResult, 'reason'> | null } {
  const {
    rooms,
    conditionedLoadRows,
    totalTons,
    bounds,
    indoorBounds,
    levelH,
    footprintContains,
    minRoomsPerWing = 2,
    minCfmShare = 0.2,
  } = params

  const cfmByRoomId = new Map<string, number>()
  for (const row of conditionedLoadRows) {
    cfmByRoomId.set(row.roomId, (cfmByRoomId.get(row.roomId) ?? 0) + row.designCfm)
  }
  const condEntries = rooms
    .filter((r) => r.category !== 'exterior' && cfmByRoomId.has(r.id))
    .map((r) => ({ room: r, cfm: cfmByRoomId.get(r.id) ?? 0 }))

  if (condEntries.length < 4) return { bestOverall: null, bestCourtyard: null }
  const totalCfm = condEntries.reduce((s, e) => s + e.cfm, 0)
  if (totalCfm <= 0) return { bestOverall: null, bestCourtyard: null }

  const spanX = bounds.maxX - bounds.minX
  const spanZ = bounds.maxZ - bounds.minZ
  const exteriorRooms = rooms.filter((r) => r.category === 'exterior')

  const countVoidPairs = (
    aList: ReadonlyArray<{ room: RoomPolygon2D }>,
    bList: ReadonlyArray<{ room: RoomPolygon2D }>,
    sameSet: boolean,
  ): number => {
    if (!footprintContains) return 0
    let hits = 0
    for (let i = 0; i < aList.length; i++) {
      const ra = aList[i]!.room
      const jStart = sameSet ? i + 1 : 0
      for (let j = jStart; j < bList.length; j++) {
        const rb = bList[j]!.room
        if (
          segmentCrossesOutdoorVoid(
            [ra.centroid[0], levelH / 2, ra.centroid[1]],
            [rb.centroid[0], levelH / 2, rb.centroid[1]],
            footprintContains,
            0.5,
          )
        ) {
          hits += 1
        }
      }
    }
    return hits
  }

  const buildWingZone = (
    axis: 'x' | 'z',
    side: 0 | 1,
    splitCoord: number,
    wingCond: ReadonlyArray<{ room: RoomPolygon2D; cfm: number }>,
  ): WingPartitionZone => {
    const axIdx = axis === 'x' ? 0 : 1
    const condIdSet = new Set(wingCond.map((e) => e.room.id))
    const wingRooms = rooms.filter((r) => {
      if (r.category === 'exterior') return false
      if (condIdSet.has(r.id)) return true
      return side === 0 ? r.centroid[axIdx] < splitCoord : r.centroid[axIdx] >= splitCoord
    })

    let wMinX = Infinity
    let wMaxX = -Infinity
    let wMinZ = Infinity
    let wMaxZ = -Infinity
    for (const r of wingRooms) {
      for (const [px, pz] of r.polygon) {
        if (px < wMinX) wMinX = px
        if (px > wMaxX) wMaxX = px
        if (pz < wMinZ) wMinZ = pz
        if (pz > wMaxZ) wMaxZ = pz
      }
    }
    if (!Number.isFinite(wMinX)) {
      wMinX = bounds.minX
      wMaxX = bounds.maxX
      wMinZ = bounds.minZ
      wMaxZ = bounds.maxZ
    }
    wMinX = Math.max(bounds.minX, wMinX)
    wMaxX = Math.min(bounds.maxX, wMaxX)
    wMinZ = Math.max(bounds.minZ, wMinZ)
    wMaxZ = Math.min(bounds.maxZ, wMaxZ)

    const wingBounds = {
      minX: round2(wMinX),
      maxX: round2(wMaxX),
      minZ: round2(wMinZ),
      maxZ: round2(wMaxZ),
      cx: round2((wMinX + wMaxX) / 2),
      cz: round2((wMinZ + wMaxZ) / 2),
    }

    const wingIndoorBounds: XzBounds2D = {
      minX:
        axis === 'x' && side === 1
          ? Math.max(indoorBounds.minX, round2(Math.min(wMinX, splitCoord) - 0.15))
          : Math.max(indoorBounds.minX, round2(wMinX + 0.12)),
      maxX:
        axis === 'x' && side === 0
          ? Math.min(indoorBounds.maxX, round2(Math.max(wMaxX, splitCoord) + 0.15))
          : Math.min(indoorBounds.maxX, round2(wMaxX - 0.12)),
      minZ:
        axis === 'z' && side === 1
          ? Math.max(indoorBounds.minZ, round2(Math.min(wMinZ, splitCoord) - 0.15))
          : Math.max(indoorBounds.minZ, round2(wMinZ + 0.12)),
      maxZ:
        axis === 'z' && side === 0
          ? Math.min(indoorBounds.maxZ, round2(Math.max(wMaxZ, splitCoord) + 0.15))
          : Math.min(indoorBounds.maxZ, round2(wMaxZ - 0.12)),
    }
    if (wingIndoorBounds.minX > wingIndoorBounds.maxX) {
      const mx = round2((wingBounds.minX + wingBounds.maxX) / 2)
      wingIndoorBounds.minX = mx
      wingIndoorBounds.maxX = mx
    }
    if (wingIndoorBounds.minZ > wingIndoorBounds.maxZ) {
      const mz = round2((wingBounds.minZ + wingBounds.maxZ) / 2)
      wingIndoorBounds.minZ = mz
      wingIndoorBounds.maxZ = mz
    }

    const designCfm = wingCond.reduce((s, e) => s + e.cfm, 0)
    const rawPropTons = totalTons * (designCfm / Math.max(1, totalCfm))
    return {
      label: axis === 'x' ? (side === 0 ? 'West Wing' : 'East Wing') : side === 0 ? 'North Wing' : 'South Wing',
      preferredOutdoorSide: axis === 'x' ? (side === 0 ? 'west' : 'east') : side === 0 ? 'north' : 'south',
      rooms: wingRooms,
      conditionedRoomIds: wingCond.map((e) => e.room.id),
      bounds: wingBounds,
      indoorBounds: wingIndoorBounds,
      designCfm,
      recommendedTons: snapToHalfTon(rawPropTons),
    }
  }

  let bestOverall: { score: number; res: Omit<DualWingPartitionResult, 'reason'> } | null = null
  let bestCourtyard: { score: number; res: Omit<DualWingPartitionResult, 'reason'> } | null = null

  for (const axis of ['x', 'z'] as const) {
    const axIdx = axis === 'x' ? 0 : 1
    const sorted = [...condEntries].sort((a, b) => a.room.centroid[axIdx] - b.room.centroid[axIdx])
    const splitCoords: number[] = []
    const pushSplit = (v: number) => {
      const rv = round2(v)
      if (!splitCoords.some((e) => Math.abs(e - rv) < 0.1)) splitCoords.push(rv)
    }
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1]!.room.centroid[axIdx]
      const b = sorted[i]!.room.centroid[axIdx]
      if (b - a > 0.05) pushSplit((a + b) / 2)
    }
    for (const ext of exteriorRooms) {
      pushSplit(ext.centroid[axIdx])
    }

    for (const sc of splitCoords) {
      const w1 = sorted.filter((e) => e.room.centroid[axIdx] < sc)
      const w2 = sorted.filter((e) => e.room.centroid[axIdx] >= sc)
      if (w1.length < minRoomsPerWing || w2.length < minRoomsPerWing) continue
      const cfm1 = w1.reduce((s, e) => s + e.cfm, 0)
      const cfm2 = w2.reduce((s, e) => s + e.cfm, 0)
      const share1 = cfm1 / totalCfm
      const share2 = cfm2 / totalCfm
      if (share1 < minCfmShare || share2 < minCfmShare) continue

      const c1: readonly [number, number] = [
        w1.reduce((s, e) => s + e.room.centroid[0] * Math.max(1, e.cfm), 0) / Math.max(1, cfm1),
        w1.reduce((s, e) => s + e.room.centroid[1] * Math.max(1, e.cfm), 0) / Math.max(1, cfm1),
      ]
      const c2: readonly [number, number] = [
        w2.reduce((s, e) => s + e.room.centroid[0] * Math.max(1, e.cfm), 0) / Math.max(1, cfm2),
        w2.reduce((s, e) => s + e.room.centroid[1] * Math.max(1, e.cfm), 0) / Math.max(1, cfm2),
      ]
      const centroidsCrossVoid = Boolean(
        footprintContains &&
          segmentCrossesOutdoorVoid([c1[0], levelH / 2, c1[1]], [c2[0], levelH / 2, c2[1]], footprintContains, 0.5),
      )
      const intraVoid1 = countVoidPairs(w1, w1, true)
      const intraVoid2 = countVoidPairs(w2, w2, true)
      const crossVoid = countVoidPairs(w1, w2, false)
      const courtyardVoidSeparated = centroidsCrossVoid || (crossVoid > 0 && intraVoid1 + intraVoid2 === 0)

      const propTons1 = totalTons * share1
      const propTons2 = totalTons * share2
      const balance = 1 - Math.abs(share1 - share2)
      const axisBonus = (axis === 'x' ? spanX >= spanZ : spanZ > spanX) ? 5 : 0
      const score =
        (centroidsCrossVoid ? 160 : 0) +
        Math.min(20, crossVoid) * 10 -
        (intraVoid1 + intraVoid2) * 80 -
        (propTons1 > 5.0 ? 200 : 0) -
        (propTons2 > 5.0 ? 200 : 0) +
        balance * 60 +
        axisBonus

      const res: Omit<DualWingPartitionResult, 'reason'> = {
        axis,
        splitCoord: sc,
        courtyardVoidSeparated,
        wings: [buildWingZone(axis, 0, sc, w1), buildWingZone(axis, 1, sc, w2)],
      }
      if (!bestOverall || score > bestOverall.score) {
        bestOverall = { score, res }
      }
      if (centroidsCrossVoid && (!bestCourtyard || score > bestCourtyard.score)) {
        bestCourtyard = { score, res }
      }
    }
  }

  return {
    bestOverall: bestOverall?.res ?? null,
    bestCourtyard: bestCourtyard?.res ?? null,
  }
}

/**
 * Determine whether a residential split or multi-zone mini-split floor should automatically partition into
 * TWO independent zoned systems:
 *  (a) Residential > 5.0-Ton ACCA Manual S residential split ceiling, OR
 *  (b) Concave multi-wing courtyard residence (long span >= 15.0m with opposite wing centroids separated by an outdoor void).
 */
export function shouldSplitIntoDualWingSystems(params: {
  nodes: Readonly<Record<string, SceneNodeLike>>
  levelId: string | null
  occupancy: OccupancyType
  systemType: HvacSystemType
  rooms: ReadonlyArray<RoomPolygon2D>
  load: ReturnType<typeof calculateManualJLoad>
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number; cx: number; cz: number }
  indoorBounds: XzBounds2D
  levelH: number
  footprintContains?: (x: number, z: number) => boolean
}): DualWingPartitionResult | null {
  const { nodes, levelId, occupancy, systemType, rooms, load, bounds, indoorBounds, levelH, footprintContains } = params
  if (occupancy !== 'residential') return null
  if (
    systemType !== 'split-heat-pump' &&
    systemType !== 'split-gas-furnace' &&
    systemType !== 'mini-split-multizone'
  ) {
    return null
  }
  if (load.rooms.length < 4) return null

  const hasSingleUnitOverride = Object.values(nodes).some(
    (n) => n.type === 'bones:equipment' && belongsToLevel(nodes, n, levelId),
  )
  if (hasSingleUnitOverride) return null

  const longSpanM = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ)
  const needsOver5TonSplit = load.recommendedTons > 5.0
  const eligibleCourtyardSplit = longSpanM >= 15.0 && Boolean(footprintContains)
  if (!needsOver5TonSplit && !eligibleCourtyardSplit) return null

  let { bestOverall, bestCourtyard } = partitionRoomsIntoTwoWings({
    rooms,
    conditionedLoadRows: load.rooms,
    totalTons: load.recommendedTons,
    bounds,
    indoorBounds,
    levelH,
    footprintContains,
    minRoomsPerWing: 2,
    minCfmShare: 0.2,
  })

  if (needsOver5TonSplit) {
    if (!bestOverall) {
      bestOverall = partitionRoomsIntoTwoWings({
        rooms,
        conditionedLoadRows: load.rooms,
        totalTons: load.recommendedTons,
        bounds,
        indoorBounds,
        levelH,
        footprintContains,
        minRoomsPerWing: 1,
        minCfmShare: 0.15,
      }).bestOverall
    }
    if (bestOverall) return { ...bestOverall, reason: 'over-5-ton-limit' }
  }
  if (eligibleCourtyardSplit && bestCourtyard) {
    return { ...bestCourtyard, reason: 'concave-courtyard-wings' }
  }
  return null
}

function plannedSpecsToObstacles(
  eqList: ReadonlyArray<PlannedHvacEquipmentSpec>,
  plList: ReadonlyArray<PlannedHvacPlenumSpec>,
  ductList: ReadonlyArray<PlannedHvacDuctRunSpec>,
): HvacObstacle[] {
  const out: HvacObstacle[] = []
  for (const eq of eqList) {
    const spec = HVAC_EQUIPMENT_SPECS[eq.equipmentKind]
    const w = spec?.dimensionsM[0] ?? 0.64
    const h = eq.heightM ?? spec?.dimensionsM[1] ?? 1.4
    const d = spec?.dimensionsM[2] ?? 0.64
    const localW = eq.orientation === 'horizontal' ? 1.32 : w
    const localD = eq.orientation === 'horizontal' ? 0.56 : d
    const rot = Number.isFinite(eq.rotation) ? eq.rotation : 0
    const absCos = Math.abs(Math.cos(rot))
    const absSin = Math.abs(Math.sin(rot))
    const halfX = (localW * absCos + localD * absSin) / 2 + 0.04
    const halfZ = (localW * absSin + localD * absCos) / 2 + 0.04
    out.push({
      id: `zone_obs_${eq.id}`,
      nodeId: eq.id,
      category: 'structural',
      label: `Existing HVAC Equipment (${eq.name})`,
      box: {
        minX: eq.position[0] - halfX,
        maxX: eq.position[0] + halfX,
        minY: eq.position[1],
        maxY: eq.position[1] + h,
        minZ: eq.position[2] - halfZ,
        maxZ: eq.position[2] + halfZ,
      },
    })
  }
  for (const pl of plList) {
    const plLocalW = Math.max(0.36, pl.widthIn * INCHES_TO_METERS)
    const plLocalD = Math.max(0.36, pl.depthIn * INCHES_TO_METERS)
    const plRot = Number.isFinite(pl.rotation) ? pl.rotation : 0
    const plCos = Math.abs(Math.cos(plRot))
    const plSin = Math.abs(Math.sin(plRot))
    const halfW = (plLocalW * plCos + plLocalD * plSin) / 2
    const halfH = Math.max(0.12, (pl.heightM ?? pl.heightIn * INCHES_TO_METERS) / 2)
    const halfD = (plLocalW * plSin + plLocalD * plCos) / 2
    out.push({
      id: `zone_obs_${pl.id}`,
      nodeId: pl.id,
      category: 'structural',
      label: `Existing HVAC Plenum (${pl.name})`,
      box: {
        minX: pl.position[0] - halfW,
        maxX: pl.position[0] + halfW,
        minY: pl.position[1] - halfH,
        maxY: pl.position[1] + halfH,
        minZ: pl.position[2] - halfD,
        maxZ: pl.position[2] + halfD,
      },
    })
  }
  for (const d of ductList) {
    const halfH =
      d.shape === 'rectangular'
        ? Math.max(0.06, (d.width * INCHES_TO_METERS) / 2)
        : Math.max(0.03, (d.diameter * INCHES_TO_METERS) / 2)
    const halfV =
      d.shape === 'rectangular'
        ? Math.max(0.05, (d.height * INCHES_TO_METERS) / 2)
        : Math.max(0.03, (d.diameter * INCHES_TO_METERS) / 2)
    for (let i = 1; i < d.path.length; i++) {
      const a = d.path[i - 1]!
      const b = d.path[i]!
      out.push({
        id: `zone_obs_${d.id}_s${i}`,
        nodeId: d.id,
        category: 'structural',
        label: `Existing HVAC Duct (${d.name})`,
        box: {
          minX: Math.min(a[0], b[0]) - halfH,
          maxX: Math.max(a[0], b[0]) + halfH,
          minY: Math.min(a[1], b[1]) - halfV,
          maxY: Math.max(a[1], b[1]) + halfV,
          minZ: Math.min(a[2], b[2]) - halfH,
          maxZ: Math.max(a[2], b[2]) + halfH,
        },
      })
    }
  }
  return out
}

/**
 * Reserve planned HVAC equipment, plenums, and duct/lineset runs directly on the shared
 * Layer 2 `TradeOccupancyGrid` so Dual-Wing Zone 2 & ERV legal-cavity routing avoids Zone 1
 * by construction (`INV-MEP-07`).
 */
function reservePlannedSpecsOnOccupancy(
  occupancy: TradeOccupancyGrid,
  eqList: ReadonlyArray<PlannedHvacEquipmentSpec>,
  plList: ReadonlyArray<PlannedHvacPlenumSpec>,
  ductList: ReadonlyArray<PlannedHvacDuctRunSpec>,
): void {
  for (const eq of eqList) {
    const spec = HVAC_EQUIPMENT_SPECS[eq.equipmentKind]
    const w = spec?.dimensionsM[0] ?? 0.64
    const h = eq.heightM ?? spec?.dimensionsM[1] ?? 1.4
    const d = spec?.dimensionsM[2] ?? 0.64
    const localW = eq.orientation === 'horizontal' ? 1.32 : w
    const localD = eq.orientation === 'horizontal' ? 0.56 : d
    const rot = Number.isFinite(eq.rotation) ? eq.rotation : 0
    const absCos = Math.abs(Math.cos(rot))
    const absSin = Math.abs(Math.sin(rot))
    const halfX = (localW * absCos + localD * absSin) / 2 + 0.04
    const halfZ = (localW * absSin + localD * absCos) / 2 + 0.04
    occupancy.reserveBox({
      id: `zone_occ_${eq.id}`,
      nodeId: eq.id,
      trade: 'hvac',
      kind: 'hvac-equipment',
      label: `Existing HVAC Equipment (${eq.name})`,
      aabb: {
        minX: eq.position[0] - halfX,
        maxX: eq.position[0] + halfX,
        minY: eq.position[1],
        maxY: eq.position[1] + h,
        minZ: eq.position[2] - halfZ,
        maxZ: eq.position[2] + halfZ,
      },
    })
  }
  for (const pl of plList) {
    const plLocalW = Math.max(0.36, pl.widthIn * INCHES_TO_METERS)
    const plLocalD = Math.max(0.36, pl.depthIn * INCHES_TO_METERS)
    const plRot = Number.isFinite(pl.rotation) ? pl.rotation : 0
    const plCos = Math.abs(Math.cos(plRot))
    const plSin = Math.abs(Math.sin(plRot))
    const halfW = (plLocalW * plCos + plLocalD * plSin) / 2
    const halfH = Math.max(0.12, (pl.heightM ?? pl.heightIn * INCHES_TO_METERS) / 2)
    const halfD = (plLocalW * plSin + plLocalD * plCos) / 2
    occupancy.reserveBox({
      id: `zone_occ_${pl.id}`,
      nodeId: pl.id,
      trade: 'hvac',
      kind: 'hvac-plenum',
      label: `Existing HVAC Plenum (${pl.name})`,
      aabb: {
        minX: pl.position[0] - halfW,
        maxX: pl.position[0] + halfW,
        minY: pl.position[1] - halfH,
        maxY: pl.position[1] + halfH,
        minZ: pl.position[2] - halfD,
        maxZ: pl.position[2] + halfD,
      },
    })
  }
  for (const d of ductList) {
    if (d.path.length < 2) continue
    const halfXZ =
      d.shape === 'rectangular'
        ? Math.max(0.06, (d.width * INCHES_TO_METERS) / 2)
        : Math.max(0.03, (d.diameter * INCHES_TO_METERS) / 2)
    const halfY =
      d.shape === 'rectangular'
        ? Math.max(0.05, (d.height * INCHES_TO_METERS) / 2)
        : Math.max(0.03, (d.diameter * INCHES_TO_METERS) / 2)
    occupancy.reserveRun({
      runId: d.id,
      trade: 'hvac',
      path: d.path,
      halfXZ,
      halfY,
      clearanceM: 0.02,
      label: `Existing HVAC Duct (${d.name})`,
    })
  }
}

type HeaderSafeExhaustCandidate = {
  readonly point: Vec3
  readonly interiorBack: Vec3
  readonly dist: number
  readonly interiorPathClear: boolean
  readonly headerHits: number
  readonly openingHits: number
  readonly totalObsHits: number
  readonly dropped: boolean
}

/**
 * Build header-safe and opening-safe exterior wall cap termination candidates for kitchen range
 * hoods (`IMC 505.4`) and bath exhaust fans (`IMC 403.3 / 501.3`).
 *
 * Explicitly checks each candidate wall penetration against structural header beams
 * (`category === 'structural'` with `box.minY >= 1.8`) AND 3D window/door opening prisms
 * (`anatomy.getOpeningPrisms`), generating lateral-past-header shifts AND drop-under-header
 * elevations (`header.box.minY - ductHalfV - 0.04`, clamped via `clampExteriorExitY` and `>= 2.05m`)
 * so exhaust ducts never penetrate LVL window headers on 1st floors beneath 2nd stories
 * (`hasRoofAbove === false`).
 */
function buildHeaderSafeExteriorExhaustTargets(params: {
  origin: readonly [number, number]
  desiredExitY: number
  ductHalfSpan: number
  walls: ReadonlyArray<WallSegment2D>
  rawRooms: ReadonlyArray<RoomPolygon2D>
  obstacles: ReadonlyArray<HvacObstacle>
  openingPrisms: readonly TaggedOpeningPrism[]
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  indoorBounds: XzBounds2D
  wallMinX: number
  wallMaxX: number
  wallMinZ: number
  wallMaxZ: number
  clampExteriorExitY: (wx: number, wz: number, desiredY: number, halfSpan: number) => number
  footprintContains?: (x: number, z: number) => boolean
}): HeaderSafeExhaustCandidate[] {
  const {
    origin,
    desiredExitY,
    ductHalfSpan,
    walls,
    rawRooms,
    obstacles,
    openingPrisms,
    bounds,
    indoorBounds,
    wallMinX,
    wallMaxX,
    wallMinZ,
    wallMaxZ,
    clampExteriorExitY,
    footprintContains,
  } = params

  const structuralHeaders = obstacles.filter((o) => o.category === 'structural' && o.box.minY >= 1.8)
  const wallById = new Map<string, WallSegment2D>()
  for (const w of walls) wallById.set(w.id, w)
  const openingPad: Vec3 = [ductHalfSpan + 0.04, ductHalfSpan + 0.04, ductHalfSpan + 0.04]
  const candidates: HeaderSafeExhaustCandidate[] = []

  const addCandidate = (
    px: number,
    y: number,
    pz: number,
    bx: number,
    bz: number,
    interiorPathClear: boolean,
    dropped: boolean,
  ): void => {
    const pt: Vec3 = [round2(px), round2(y), round2(pz)]
    if (
      candidates.some(
        (c) =>
          Math.abs(c.point[0] - pt[0]) < 0.05 &&
          Math.abs(c.point[1] - pt[1]) < 0.05 &&
          Math.abs(c.point[2] - pt[2]) < 0.05,
      )
    ) {
      return
    }
    const back: Vec3 = [
      clampToSpan(bx, indoorBounds.minX, indoorBounds.maxX),
      round2(y),
      clampToSpan(bz, indoorBounds.minZ, indoorBounds.maxZ),
    ]
    const seg: readonly Vec3[] = [back, pt]
    const headerHits = detectHvacClashes(seg, structuralHeaders, ductHalfSpan).length
    const openingHits = countPathOpeningPrismHits(seg, openingPrisms, ductHalfSpan + 0.04)
    const totalObsHits = detectHvacClashes(seg, obstacles, ductHalfSpan).length
    candidates.push({
      point: pt,
      interiorBack: back,
      dist: Math.hypot(pt[0] - origin[0], pt[2] - origin[1]),
      interiorPathClear,
      headerHits,
      openingHits,
      totalObsHits,
      dropped,
    })
  }

  if (walls.length > 0) {
    const wallSnaps = findNearestExteriorWallPoints({
      origin,
      walls,
      rooms: rawRooms,
      outwardOffsetM: 0.1,
      cornerInsetM: 0.35,
      extraOffsetsM: [0.85, -0.85, 1.7, -1.7, 2.6, -2.6, 3.8, -3.8, 5.2, -5.2],
    })

    for (const snap of wallSnaps) {
      const baseY = clampExteriorExitY(snap.point[0], snap.point[1], desiredExitY, ductHalfSpan)
      addCandidate(
        snap.point[0],
        baseY,
        snap.point[1],
        snap.interiorBack[0],
        snap.interiorBack[1],
        snap.interiorPathClear,
        false,
      )

      const backPt: Vec3 = [
        clampToSpan(snap.interiorBack[0], indoorBounds.minX, indoorBounds.maxX),
        baseY,
        clampToSpan(snap.interiorBack[1], indoorBounds.minZ, indoorBounds.maxZ),
      ]
      const exitPt: Vec3 = [snap.point[0], baseY, snap.point[1]]
      const hitHeaders = detectHvacClashes([backPt, exitPt], structuralHeaders, ductHalfSpan)
      const hitOpenings = openingPrisms.filter((op) =>
        segmentIntersectsOrientedPrismY(backPt, exitPt, op, openingPad),
      )

      // Option A: Drop strictly underneath the blocking LVL/structural header (clamped by
      // `clampExteriorExitY` and >= 2.05m), automatically checked against opening prisms so we
      // never drop into window glazing or violate a low eave / soffit cap.
      if (hitHeaders.length > 0) {
        const lowestHeaderMinY = Math.min(...hitHeaders.map((h) => h.box.minY))
        const rawDroppedY = Math.floor((lowestHeaderMinY - ductHalfSpan - 0.04) * 100) / 100
        const droppedY = clampExteriorExitY(snap.point[0], snap.point[1], rawDroppedY, ductHalfSpan)
        if (droppedY >= 2.05) {
          addCandidate(
            snap.point[0],
            droppedY,
            snap.point[1],
            snap.interiorBack[0],
            snap.interiorBack[1],
            snap.interiorPathClear,
            true,
          )
        }
      }

      // Option B: Shift laterally along the same exterior wall cleanly past blocking headers/openings.
      const hostWall = wallById.get(snap.wallId)
      if (hostWall && (hitHeaders.length > 0 || hitOpenings.length > 0)) {
        const inset = Math.min(0.35, hostWall.lengthM * 0.25)
        const backOffset = hostWall.thicknessM / 2 + 0.14
        const [outNx, outNz] = snap.outwardNormal
        const lateralPad = ductHalfSpan + 0.16

        const tryWallU = (u: number): void => {
          if (u < inset || u > hostWall.lengthM - inset) return
          const cx = hostWall.start[0] + hostWall.ux * u
          const cz = hostWall.start[1] + hostWall.uz * u
          const px = round2(cx + outNx * 0.1)
          const pz = round2(cz + outNz * 0.1)
          const bx = round2(cx - outNx * backOffset)
          const bz = round2(cz - outNz * backOffset)
          const ey = clampExteriorExitY(px, pz, desiredExitY, ductHalfSpan)
          const pathClear =
            !footprintContains ||
            !segmentCrossesOutdoorVoid([origin[0], 0, origin[1]], [bx, 0, bz], footprintContains, 0.5)
          addCandidate(px, ey, pz, bx, bz, pathClear, false)
        }

        for (const h of hitHeaders) {
          const corners: readonly (readonly [number, number])[] = [
            [h.box.minX, h.box.minZ],
            [h.box.maxX, h.box.minZ],
            [h.box.maxX, h.box.maxZ],
            [h.box.minX, h.box.maxZ],
          ]
          let uMin = Infinity
          let uMax = -Infinity
          for (const [cx, cz] of corners) {
            const u = (cx - hostWall.start[0]) * hostWall.ux + (cz - hostWall.start[1]) * hostWall.uz
            if (u < uMin) uMin = u
            if (u > uMax) uMax = u
          }
          if (Number.isFinite(uMin) && Number.isFinite(uMax)) {
            tryWallU(uMin - lateralPad)
            tryWallU(uMax + lateralPad)
          }
        }

        for (const op of hitOpenings) {
          const localCorners: readonly (readonly [number, number])[] = [
            [op.lxMin, op.lzMin],
            [op.lxMax, op.lzMin],
            [op.lxMax, op.lzMax],
            [op.lxMin, op.lzMax],
          ]
          let uMin = Infinity
          let uMax = -Infinity
          for (const [lx, lz] of localCorners) {
            const wx = op.centerX + lx * op.cos - lz * op.sin
            const wz = op.centerZ + lx * op.sin + lz * op.cos
            const u = (wx - hostWall.start[0]) * hostWall.ux + (wz - hostWall.start[1]) * hostWall.uz
            if (u < uMin) uMin = u
            if (u > uMax) uMax = u
          }
          if (Number.isFinite(uMin) && Number.isFinite(uMax)) {
            tryWallU(uMin - lateralPad)
            tryWallU(uMax + lateralPad)
          }
        }
      }
    }
  }

  if (candidates.length === 0) {
    const cx = clampToSpan(origin[0], wallMinX, wallMaxX)
    const cz = clampToSpan(origin[1], wallMinZ, wallMaxZ)
    const fallbacks: ReadonlyArray<readonly [number, number, number, number]> = [
      [cx, round2(bounds.minZ - 0.1), cx, round2(bounds.minZ + 0.18)],
      [cx, round2(bounds.maxZ + 0.1), cx, round2(bounds.maxZ - 0.18)],
      [round2(bounds.minX - 0.1), cz, round2(bounds.minX + 0.18), cz],
      [round2(bounds.maxX + 0.1), cz, round2(bounds.maxX - 0.18), cz],
    ]
    for (const [px, pz, bx, bz] of fallbacks) {
      const ey = clampExteriorExitY(px, pz, desiredExitY, ductHalfSpan)
      addCandidate(px, ey, pz, bx, bz, true, false)
      const hitHeaders = detectHvacClashes([[bx, ey, bz], [px, ey, pz]], structuralHeaders, ductHalfSpan)
      if (hitHeaders.length > 0) {
        const lowestHeaderMinY = Math.min(...hitHeaders.map((h) => h.box.minY))
        const rawDroppedY = Math.floor((lowestHeaderMinY - ductHalfSpan - 0.04) * 100) / 100
        const droppedY = clampExteriorExitY(px, pz, rawDroppedY, ductHalfSpan)
        if (droppedY >= 2.05) {
          addCandidate(px, droppedY, pz, bx, bz, true, true)
        }
      }
    }
  }

  const tierOf = (c: HeaderSafeExhaustCandidate): number => {
    if (c.headerHits === 0 && c.openingHits === 0 && c.totalObsHits === 0) return 0
    if (c.headerHits === 0 && c.openingHits === 0) return 1
    if (c.headerHits === 0) return 2
    return 3
  }

  const exteriorPorchPolygons = rawRooms.filter((r) => r.category === 'exterior').map((r) => r.polygon)
  const isPorchMidair = (pt: Vec3): boolean =>
    pt[1] > 0.35 &&
    desiredExitY > pt[1] + 0.15 &&
    exteriorPorchPolygons.some((poly) => pointInPolygon2D(pt[0], pt[2], poly))

  candidates.sort((a, b) => {
    const ta = tierOf(a)
    const tb = tierOf(b)
    if (ta !== tb) return ta - tb
    if (a.interiorPathClear !== b.interiorPathClear) return a.interiorPathClear ? -1 : 1
    const wasClampedA = desiredExitY > a.point[1] + 0.15
    const wasClampedB = desiredExitY > b.point[1] + 0.15
    const effDistA =
      a.dist + (a.dropped ? 0.35 : 0) + (wasClampedA ? 18.0 : 0) + (isPorchMidair(a.point) ? 6.5 : 0)
    const effDistB =
      b.dist + (b.dropped ? 0.35 : 0) + (wasClampedB ? 18.0 : 0) + (isPorchMidair(b.point) ? 6.5 : 0)
    return effDistA - effDistB
  })

  return candidates
}

function routeHeaderSafeExhaustRun(params: {
  from: Vec3
  targets: ReadonlyArray<HeaderSafeExhaustCandidate>
  plenumY: number
  maxPlenumY?: number
  ductHalfSpan: number
  obstacles: ReadonlyArray<HvacObstacle>
  openingPrisms: readonly TaggedOpeningPrism[]
  indoorBounds: XzBounds2D
  roofEnvelope?: AtticRoofEnvelope
  footprintContains?: (x: number, z: number) => boolean
  interiorCorridorSpines?: { xs?: ReadonlyArray<number>; zs?: ReadonlyArray<number> }
  cavityContext?: HvacLegalCavityContext
  plenumLocation?: 'attic' | 'conditioned-soffit' | 'crawlspace' | 'basement'
}): { path: Vec3[]; clashes: HvacObstacle[]; openingHits: number } {
  const {
    from,
    targets,
    plenumY,
    maxPlenumY,
    ductHalfSpan,
    obstacles,
    openingPrisms,
    indoorBounds,
    roofEnvelope,
    footprintContains,
    interiorCorridorSpines,
    cavityContext,
    plenumLocation,
  } = params
  const openingPadM = ductHalfSpan + 0.04
  const isPathRoofOk = (p: ReadonlyArray<Vec3>): boolean =>
    !roofEnvelope || pathClearOfRoof(p, roofEnvelope, ductHalfSpan, 0.14, ductHalfSpan)
  const isPathFootprintOk = (p: ReadonlyArray<Vec3>): boolean => {
    if (!footprintContains || p.length < 2) return true
    for (let i = 1; i < p.length; i++) {
      if (segmentCrossesOutdoorVoid(p[i - 1]!, p[i]!, footprintContains, 0.5)) return false
    }
    return true
  }
  const isPathJoistOk = (p: ReadonlyArray<Vec3>): boolean =>
    pathClearOfCeilingJoists(p, roofEnvelope, ductHalfSpan, ductHalfSpan)
  const exWalls = cavityContext ? cavityContext.anatomy.getWalls(cavityContext.levelId) : undefined
  const enforceAtticExhaust = Boolean(
    plenumLocation === 'attic' &&
      roofEnvelope?.hasRoofAbove &&
      !roofEnvelope.isFlatRoof &&
      roofEnvelope.ridgeY >= roofEnvelope.wallH + 0.85,
  )
  const isPathConcealedOk = (p: ReadonlyArray<Vec3>): boolean =>
    !enforceAtticExhaust || !roofEnvelope || !exWalls || exWalls.length === 0
      ? true
      : pathClearOfOpenRoomHang(p, exWalls, roofEnvelope.wallH, { footprintContains })
  type ExhaustEval = {
    path: Vec3[]
    clashes: HvacObstacle[]
    openingHits: number
    roofOk: boolean
    joistOk: boolean
    footprintOk: boolean
    concealedOk: boolean
  }
  const isBetterExhaust = (cand: ExhaustEval, cur: ExhaustEval): boolean => {
    if (cand.footprintOk !== cur.footprintOk) return cand.footprintOk
    if (cand.roofOk !== cur.roofOk) return cand.roofOk
    if (cand.joistOk !== cur.joistOk) return cand.joistOk
    if (cand.clashes.length !== cur.clashes.length) return cand.clashes.length < cur.clashes.length
    if (cand.openingHits !== cur.openingHits) return cand.openingHits < cur.openingHits
    if (cand.concealedOk !== cur.concealedOk) return cand.concealedOk
    return false
  }

  const evalCandidate = (cand: HeaderSafeExhaustCandidate, fastLayer1Only = false): ExhaustEval => {
    const isDroppedBelowAttic = cand.dropped || cand.point[1] < plenumY - 0.12
    // In attic mode (`enforceAtticExhaust`), keep the indoor horizontal run inside the attic (`plenumY`)
    // and drop vertically at `cand.interiorBack` against the exterior wall instead of hanging across open rooms!
    const effPlenumY = !enforceAtticExhaust && isDroppedBelowAttic ? Math.min(plenumY, cand.point[1]) : plenumY
    const effMaxY =
      !enforceAtticExhaust && isDroppedBelowAttic
        ? maxPlenumY !== undefined
          ? Math.min(maxPlenumY, cand.point[1])
          : cand.point[1]
        : maxPlenumY

    // Approach perpendicular to the exterior wall via `interiorBack -> point` so the duct
    // never clips an adjacent LVL header or window opening diagonally.
    const inner = routeHvacDuctRun({
      from,
      to: cand.interiorBack,
      plenumY: effPlenumY,
      maxPlenumY: effMaxY,
      ductHalfSpanM: ductHalfSpan,
      allowDiagonalBranch: false,
      obstacles,
      xzBounds: indoorBounds,
      roofEnvelope,
      footprintContains,
      interiorCorridorSpines,
      cavityContext,
      plenumLocation,
      skipLayer2Cavity: fastLayer1Only,
    })
    const stubPath: Vec3[] = [...inner.path]
    const last = stubPath[stubPath.length - 1]
    if (!last || Math.hypot(cand.point[0] - last[0], cand.point[1] - last[1], cand.point[2] - last[2]) > 0.01) {
      stubPath.push(cand.point)
    }
    let bestLocal: ExhaustEval = {
      path: stubPath,
      clashes: detectHvacClashes(stubPath, obstacles, ductHalfSpan),
      openingHits: countPathOpeningPrismHits(stubPath, openingPrisms, openingPadM),
      roofOk: isPathRoofOk(stubPath),
      joistOk: isPathJoistOk(stubPath),
      footprintOk: isPathFootprintOk(stubPath),
      concealedOk: isPathConcealedOk(stubPath),
    }

    if (
      !bestLocal.footprintOk ||
      !bestLocal.roofOk ||
      !bestLocal.joistOk ||
      bestLocal.clashes.length > 0 ||
      bestLocal.openingHits > 0
    ) {
      const direct = routeHvacDuctRun({
        from,
        to: cand.point,
        plenumY: effPlenumY,
        maxPlenumY: effMaxY,
        ductHalfSpanM: ductHalfSpan,
        allowDiagonalBranch: false,
        obstacles,
        roofEnvelope,
        footprintContains,
        interiorCorridorSpines,
        cavityContext,
        plenumLocation,
        skipLayer2Cavity: fastLayer1Only,
      })
      const directEval: ExhaustEval = {
        path: direct.path,
        clashes: direct.clashes,
        openingHits: countPathOpeningPrismHits(direct.path, openingPrisms, openingPadM),
        roofOk: isPathRoofOk(direct.path),
        joistOk: isPathJoistOk(direct.path),
        footprintOk: isPathFootprintOk(direct.path),
        concealedOk: isPathConcealedOk(direct.path),
      }
      if (isBetterExhaust(directEval, bestLocal)) {
        bestLocal = directEval
      }
    }
    return bestLocal
  }

  const isExhaustClean = (e: ExhaustEval): boolean =>
    e.footprintOk && e.roofOk && e.joistOk && e.clashes.length === 0 && e.openingHits === 0 && e.concealedOk

  let best = evalCandidate(targets[0]!, true)
  const pass1Ranked: Array<{ target: (typeof targets)[number]; eval: ExhaustEval }> = [
    { target: targets[0]!, eval: best },
  ]
  const maxChecks = Math.min(targets.length, 18)
  for (let i = 1; i < maxChecks; i++) {
    if (isExhaustClean(best)) break
    const cand = evalCandidate(targets[i]!, true)
    pass1Ranked.push({ target: targets[i]!, eval: cand })
    if (isBetterExhaust(cand, best)) {
      best = cand
    }
  }
  // Wall-perimeter cabinet-soffit L-chase (`IMC 505.1` / `MEP-HANG-01`):
  // When a below-ceiling wall-backed appliance (e.g., a 30" range hood collar `<= 0.54m` off an interior partition
  // wall) cannot rise cleanly through an overhead trunk/truss attic zone on Pass 1, trace 1-wall / 2-wall room-perimeter
  // cabinet-soffit chases (`0.215m` = `8.5"` inboard of intersecting walls — simultaneously `< 0.24m` concealed wall-hug
  // AND centered in the first `16"` OC exterior wall stud bay `0.5 * 0.4064m = 0.203m`!) out to an adjacent exterior wall.
  if (
    !isExhaustClean(best) &&
    exWalls &&
    exWalls.length > 0 &&
    from[1] <= (roofEnvelope?.wallH ?? 2.4) - 0.35
  ) {
    const wallOffM = 0.22
    for (const w1 of exWalls) {
      if (isExhaustClean(best)) break
      const dx1 = w1.end[0] - w1.start[0]
      const dz1 = w1.end[1] - w1.start[1]
      const len1 = Math.hypot(dx1, dz1)
      if (len1 < 0.8) continue
      const tx1 = dx1 / len1
      const tz1 = dz1 / len1
      const rawT1 = (from[0] - w1.start[0]) * tx1 + (from[2] - w1.start[1]) * tz1
      if (rawT1 < -0.05 || rawT1 > len1 + 0.05) continue
      const projT1 = Math.max(0, Math.min(len1, rawT1))
      const px1 = w1.start[0] + tx1 * projT1
      const pz1 = w1.start[1] + tz1 * projT1
      const signedPerp1 = (from[0] - px1) * -tz1 + (from[2] - pz1) * tx1
      const d1 = Math.abs(signedPerp1)
      if (d1 < 0.03 || d1 > 0.54) continue
      const nx1 = signedPerp1 >= 0 ? -tz1 : tz1
      const nz1 = signedPerp1 >= 0 ? tx1 : -tx1
      const wx1 = round2(px1 + nx1 * wallOffM)
      const wz1 = round2(pz1 + nz1 * wallOffM)
      if (Math.hypot(wx1 - px1, wz1 - pz1) > 0.238) continue

      for (const end1 of [w1.start, w1.end] as const) {
        if (isExhaustClean(best)) break
        for (const w2 of exWalls) {
          if (isExhaustClean(best) || w2 === w1) continue
          const dx2 = w2.end[0] - w2.start[0]
          const dz2 = w2.end[1] - w2.start[1]
          const len2 = Math.hypot(dx2, dz2)
          if (len2 < 0.8) continue
          const tx2 = dx2 / len2
          const tz2 = dz2 / len2
          if (Math.abs(tx1 * tx2 + tz1 * tz2) > 0.35) continue
          const projT2 = Math.max(0, Math.min(len2, (end1[0] - w2.start[0]) * tx2 + (end1[1] - w2.start[1]) * tz2))
          const jx = w2.start[0] + tx2 * projT2
          const jz = w2.start[1] + tz2 * projT2
          if (Math.hypot(end1[0] - jx, end1[1] - jz) > 0.35) continue
          // Pick the room-interior normal of `w2` (pointing toward `from` along `w1`)
          const toFromDot = (from[0] - jx) * -tz2 + (from[2] - jz) * tx2
          const n2x = toFromDot >= 0 ? -tz2 : tz2
          const n2z = toFromDot >= 0 ? tx2 : -tx2
          const kx12 = round2(jx + nx1 * wallOffM + n2x * wallOffM)
          const kz12 = round2(jz + nz1 * wallOffM + n2z * wallOffM)
          if (footprintContains && !footprintContains(kx12, kz12)) continue

          // Shoot ray from `(kx12, kz12)` along `±(tx2, tz2)` across any number of collinear wall segments
          // directly onto `cand.interiorBack`'s exterior wall plane (`isPathConcealedOk` verifies continuous wall support!)
          for (const dirSign of [1, -1] as const) {
            if (isExhaustClean(best)) break
            const u2x = tx2 * dirSign
            const u2z = tz2 * dirSign
            for (const cand of targets.slice(0, maxChecks)) {
              const outDx = cand.point[0] - cand.interiorBack[0]
              const outDz = cand.point[2] - cand.interiorBack[2]
              const outLen = Math.hypot(outDx, outDz)
              if (outLen < 0.05) continue
              const ox = outDx / outLen
              const oz = outDz / outLen
              const align = ox * u2x + oz * u2z
              if (align < 0.7) continue
              const rayT = ((cand.interiorBack[0] - kx12) * ox + (cand.interiorBack[2] - kz12) * oz) / align
              if (rayT < 0.15 || rayT > 18) continue
              const inBackX = round2(kx12 + u2x * rayT)
              const inBackZ = round2(kz12 + u2z * rayT)
              if (footprintContains && !footprintContains(inBackX, inBackZ)) continue
              const extOutX = round2(inBackX + outDx)
              const extOutZ = round2(inBackZ + outDz)
              const matchesVettedTarget = Math.hypot(extOutX - cand.point[0], extOutZ - cand.point[2]) <= 0.16

              const wallCeilH = roofEnvelope?.wallH ?? 2.74
              const chaseYCands = Array.from(
                new Set([
                  round2(Math.max(from[1], wallCeilH - 0.36)),
                  round2(Math.max(from[1], wallCeilH - 0.3)),
                  from[1],
                  round2(Math.min(from[1], cand.point[1])),
                ]),
              )
              for (const chaseY of chaseYCands) {
                const lowEaveExitY = round2(Math.min(chaseY, Math.max(1.95, wallCeilH - 0.62)))
                const exitYCands = lowEaveExitY < chaseY - 0.04 ? [chaseY, lowEaveExitY] : [chaseY]
                const perimPaths: Vec3[][] = []
                for (const exitY of exitYCands) {
                  const finalExitY = cand.dropped ? round2(Math.min(exitY, cand.point[1])) : exitY
                  if (matchesVettedTarget) {
                    perimPaths.push([
                      from,
                      [wx1, from[1], wz1],
                      ...(chaseY !== from[1] ? ([[wx1, chaseY, wz1]] as Vec3[]) : []),
                      [kx12, chaseY, kz12],
                      [inBackX, chaseY, inBackZ],
                      ...(finalExitY !== chaseY ? ([[inBackX, finalExitY, inBackZ]] as Vec3[]) : []),
                      [extOutX, finalExitY, extOutZ],
                    ])
                  }
                  perimPaths.push([
                    from,
                    [wx1, from[1], wz1],
                    ...(chaseY !== from[1] ? ([[wx1, chaseY, wz1]] as Vec3[]) : []),
                    [kx12, chaseY, kz12],
                    [inBackX, chaseY, inBackZ],
                    [cand.interiorBack[0], chaseY, cand.interiorBack[2]],
                    ...(finalExitY !== chaseY
                      ? ([[cand.interiorBack[0], finalExitY, cand.interiorBack[2]]] as Vec3[])
                      : []),
                    [cand.point[0], finalExitY, cand.point[2]],
                  ])
                }
                for (const rawP of perimPaths) {
                  const p: Vec3[] = [rawP[0]!]
                  for (let pi = 1; pi < rawP.length; pi++) {
                    const prev = p[p.length - 1]!
                    const cur = rawP[pi]!
                    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]) > 0.015) {
                      p.push(cur)
                    }
                  }
                  const ev: ExhaustEval = {
                    path: p,
                    clashes: detectHvacClashes(p, obstacles, ductHalfSpan),
                    openingHits: countPathOpeningPrismHits(p, openingPrisms, openingPadM),
                    roofOk: isPathRoofOk(p),
                    joistOk: isPathJoistOk(p),
                    footprintOk: isPathFootprintOk(p),
                    concealedOk: isPathConcealedOk(p),
                  }
                  if (isBetterExhaust(ev, best)) {
                    best = ev
                  }
                  if (isExhaustClean(best)) break
                }
                if (isExhaustClean(best)) break
              }
              if (isExhaustClean(best)) break
            }
          }
        }
      }
    }
  }

  const hasExhaustHardDefect = (e: ExhaustEval): boolean =>
    !e.footprintOk || !e.roofOk || !e.joistOk || e.clashes.length > 0 || e.openingHits > 0
  const bestHasHardDefect = hasExhaustHardDefect(best)
  if (!isExhaustClean(best) && (bestHasHardDefect || (exWalls?.length ?? 0) > 4)) {
    pass1Ranked.sort((a, b) => (isBetterExhaust(a.eval, b.eval) ? -1 : isBetterExhaust(b.eval, a.eval) ? 1 : 0))
    const l2Candidates = bestHasHardDefect ? pass1Ranked : pass1Ranked.filter((x) => !hasExhaustHardDefect(x.eval))
    const maxL2 = Math.min(l2Candidates.length, 2)
    for (let i = 0; i < maxL2; i++) {
      if (isExhaustClean(best)) break
      const cand = evalCandidate(l2Candidates[i]!.target, false)
      if (isBetterExhaust(cand, best)) {
        best = cand
      }
    }
  }
  return { path: best.path, clashes: best.clashes, openingHits: best.openingHits }
}

/**
 * Generate a complete IMC / ACCA Manual J-D-S HVAC layout plan from live Pascal geometry.
 */
export function planHvacAutoPopulate(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  options: HvacAutoPopulateOptions = {},
): HvacAutoPopulatePlan {
  const all = Object.values(nodes)
  const levelId = options.levelId ?? all.find((n) => n.type === 'level')?.id ?? null
  const codeEdition: CodeEdition = options.codeEdition ?? 'IMC-2021'
  const occupancy: OccupancyType = options.occupancy ?? 'residential'
  const climateZone: ClimateZone = options.climateZone ?? '4A'
  const systemType: HvacSystemType = normalizeHvacSystemType(options.systemType)
  const plenumLocation: DuctPlenumLocation = options.plenumLocation ?? 'attic'
  const refrigerant: RefrigerantType = options.refrigerant ?? 'R-454B'
  const includeErv = options.includeErv ?? true
  const includeExhaustFans = options.includeExhaustFans ?? true

  const zoneMeta = CLIMATE_ZONES[climateZone] ?? CLIMATE_ZONES['4A']
  const wallR = options.wallR ?? zoneMeta.ieccWallR
  const atticR = options.atticR ?? zoneMeta.ieccAtticR
  const ductR = plenumLocation === 'attic' ? zoneMeta.ieccAtticDuctR : zoneMeta.ieccCrawlDuctR

  const walls = extractWallSegments(nodes, levelId)
  const rawRooms = extractRoomPolygons(nodes, levelId)
  const levelH = resolveLevelHeightM(nodes, levelId)
  const bounds = sceneBounds(walls, rawRooms)

  // Synthesize a fallback room if scene has walls/bounds without explicit room polygons
  const rooms =
    rawRooms.length > 0
      ? rawRooms
      : [
          {
            id: 'room_default',
            name: 'Main Conditioned Zone',
            category: 'living' as const,
            polygon: [
              [bounds.minX, bounds.minZ],
              [bounds.maxX, bounds.minZ],
              [bounds.maxX, bounds.maxZ],
              [bounds.minX, bounds.maxZ],
            ] as const,
            centroid: [bounds.cx, bounds.cz] as const,
            areaSqm: Math.max(40, (bounds.maxX - bounds.minX) * (bounds.maxZ - bounds.minZ)),
            areaSqft: round2(Math.max(40, (bounds.maxX - bounds.minX) * (bounds.maxZ - bounds.minZ)) * 10.7639),
          },
        ]

  const load = calculateManualJLoad({
    rooms: rooms.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      areaSqft: r.areaSqft,
      ceilingHeightFt: round2(levelH * 3.28084),
    })),
    climateZone,
    occupancy,
    wallR,
    atticR,
  })

  const equipmentSpec = sizeHvacEquipment({
    coolingTons: load.recommendedTons,
    heatingBtuh: load.totalHeatingBtuh,
    systemType,
    refrigerant,
    climateZone,
  })

  const bedrooms = Math.max(1, rooms.filter((r) => r.category === 'bedroom').length)
  const bathrooms = rooms.filter((r) => r.category === 'bathroom').length
  const hasKitchen = rooms.some((r) => roomHasKitchenZone(r))
  const ventilation = calculateAshrae622Ventilation({
    conditionedSqft: Math.max(400, load.conditionedSqft),
    bedrooms,
    bathrooms,
    hasKitchen,
  })

  // Blueprint-Respecting Guard (before expensive 3D anatomy & occupancy voxel compilation):
  // when preserveBlueprintLayout is enabled and explicit primary HVAC equipment, plenums,
  // terminals, or duct runs already exist on this level (e.g. traced from Sheet A2.60 / M1.01),
  // preserve them untouched instead of generating duplicate autopopulated trunks/equipment.
  if (options.preserveBlueprintLayout === true && options.syncOnly !== true) {
    const existingHvacOnLevel = findExplicitBlueprintHvacNodes(nodes, levelId)
    if (existingHvacOnLevel.length > 0) {
      return {
        levelId,
        codeEdition,
        climateZone,
        systemType,
        plenumLocation,
        load,
        ventilation,
        equipmentSpec,
        equipment: [],
        plenums: [],
        terminals: [],
        ductRuns: [],
        summary: `Blueprint layout preserved: skipped HVAC autopopulate because ${existingHvacOnLevel.length} explicit HVAC node(s) already exist on level ${levelId ?? 'default'}.`,
      }
    }
  }

  const obstacles = extractHvacObstacles(nodes, levelId)
  const anatomy = compileBuildingAnatomy(nodes as Readonly<Record<string, KernelSceneNodeLike>>)
  const levelOpeningPrisms = anatomy.getOpeningPrisms(levelId)
  const levelOccupancy = anatomy.createOccupancyGrid(levelId, {
    forTrade: 'hvac',
    includeElectricalWorkingSpace: true,
  })
  const cavityContext = createHvacLegalCavityContext(nodes, levelId, {
    anatomy,
    occupancy: levelOccupancy,
    rooms: rawRooms,
  })
  const framingCtx = extractHvacFramingContext(nodes, levelId)
  const levelJoistGrid = inferLevelCeilingJoistGrid(nodes, levelId)
  const vaultedVolumes = extractVaultedCeilingVolumes(nodes, levelId)
  const vaultedObstacleBoxes = vaultedVolumes.map((vv, vIdx) => {
    let vMinX = Number.POSITIVE_INFINITY
    let vMaxX = Number.NEGATIVE_INFINITY
    let vMinZ = Number.POSITIVE_INFINITY
    let vMaxZ = Number.NEGATIVE_INFINITY
    for (const [vx, vz] of vv.polygon) {
      if (vx < vMinX) vMinX = vx
      if (vx > vMaxX) vMaxX = vx
      if (vz < vMinZ) vMinZ = vz
      if (vz > vMaxZ) vMaxZ = vz
    }
    return {
      id: `hvac-vaulted-ceiling-vol-${vIdx}`,
      label: `Vaulted Ceiling (${vv.roomName ?? vv.ceilingId})`,
      category: 'structural' as const,
      polygon: vv.polygon,
      collarTieTopY: vv.collarTieTopY,
      peakY: vv.peakHeightM,
      box: {
        minX: vMinX - 0.08,
        maxX: vMaxX + 0.08,
        minY: 0,
        maxY: Math.max(vv.collarTieTopY, vv.peakHeightM),
        minZ: vMinZ - 0.08,
        maxZ: vMaxZ + 0.08,
      },
    }
  })
  const lowerLevels = resolveLowerWalledLevels(nodes, levelId)
  const indoorBounds: XzBounds2D = {
    minX: bounds.maxX - bounds.minX > 0.35 ? round2(bounds.minX + 0.15) : round2(bounds.minX),
    maxX: bounds.maxX - bounds.minX > 0.35 ? round2(bounds.maxX - 0.15) : round2(bounds.maxX),
    minZ: bounds.maxZ - bounds.minZ > 0.35 ? round2(bounds.minZ + 0.15) : round2(bounds.minZ),
    maxZ: bounds.maxZ - bounds.minZ > 0.35 ? round2(bounds.maxZ - 0.15) : round2(bounds.maxZ),
  }
  const hasFootprintGeometry = walls.length >= 3 || rawRooms.some((r) => r.category !== 'exterior')
  const footprintContains = hasFootprintGeometry
    ? (x: number, z: number) => isPointInsideBuildingFootprint(x, z, walls, rawRooms, 0.16)
    : undefined
  const interiorCorridorSpines = (() => {
    const xs: number[] = []
    const zs: number[] = []
    const pushDedup = (arr: number[], v: number) => {
      const rv = round2(v)
      if (!arr.some((e) => Math.abs(e - rv) < 0.25)) arr.push(rv)
    }
    for (const r of rawRooms) {
      if (r.category === 'exterior') continue
      pushDedup(xs, clampToSpan(r.centroid[0], indoorBounds.minX, indoorBounds.maxX))
      pushDedup(zs, clampToSpan(r.centroid[1], indoorBounds.minZ, indoorBounds.maxZ))
    }
    for (const w of walls) {
      const mx = (w.start[0] + w.end[0]) / 2
      const mz = (w.start[1] + w.end[1]) / 2
      pushDedup(xs, clampToSpan(mx, indoorBounds.minX, indoorBounds.maxX))
      pushDedup(zs, clampToSpan(mz, indoorBounds.minZ, indoorBounds.maxZ))
    }
    return { xs, zs }
  })()
  const roofEnvelope = buildAtticRoofEnvelope(nodes, levelId, bounds, levelH)
  const hasPitchedAtticAbove =
    roofEnvelope.hasRoofAbove && !roofEnvelope.isFlatRoof && (roofEnvelope.pitchRiseOver12 > 0 || roofEnvelope.ridgeY > levelH + 0.35)
  const ceilingJoistClearM = round2(
    Math.max(
      hasPitchedAtticAbove ? 0.19 : 0,
      framingCtx.framingPresent
        ? Math.max(0.18, Math.min(0.42, framingCtx.joistDepthIn * INCHES_TO_METERS))
        : 0.2,
    ),
  )
  const atticRoof = plenumLocation === 'attic' && roofEnvelope.hasRoofAbove ? roofEnvelope : undefined
  const overheadRoof = roofEnvelope.hasRoofAbove && systemType !== 'rooftop-package' ? roofEnvelope : undefined
  const ridgeCenterX = roofEnvelope.ridgeAlongX ? bounds.cx : roofEnvelope.center
  const ridgeCenterZ = roofEnvelope.ridgeAlongX ? roofEnvelope.center : bounds.cz
  // Sample a footprint-contained 5x5 grid across bounds so twin-gable / L / U roofs find true attic peak headroom
  // instead of collapsing onto a low center valley cricket.
  let ridgePeakY = roofEnvelope.roofYAt(ridgeCenterX, ridgeCenterZ)
  if (roofEnvelope.hasRoofAbove && !roofEnvelope.isFlatRoof) {
    for (const fx of [0.18, 0.34, 0.5, 0.66, 0.82]) {
      const sx = round2(bounds.minX + (bounds.maxX - bounds.minX) * fx)
      for (const fz of [0.18, 0.34, 0.5, 0.66, 0.82]) {
        const sz = round2(bounds.minZ + (bounds.maxZ - bounds.minZ) * fz)
        if (footprintContains && !footprintContains(sx, sz)) continue
        const ry = roofEnvelope.roofYAt(sx, sz)
        if (ry > ridgePeakY) ridgePeakY = ry
      }
    }
  }

  const wallMinX = bounds.maxX - bounds.minX > 0.65 ? round2(bounds.minX + 0.3) : round2(bounds.cx)
  const wallMaxX = bounds.maxX - bounds.minX > 0.65 ? round2(bounds.maxX - 0.3) : round2(bounds.cx)
  const wallMinZ = bounds.maxZ - bounds.minZ > 0.65 ? round2(bounds.minZ + 0.3) : round2(bounds.cz)
  const wallMaxZ = bounds.maxZ - bounds.minZ > 0.65 ? round2(bounds.maxZ - 0.3) : round2(bounds.cz)

  const maxPlenumYFor = (halfV: number, zonePeakY?: number): number | undefined => {
    if (systemType === 'rooftop-package') {
      return round2(levelH - Math.max(0.14, halfV + 0.06))
    }
    if (plenumLocation === 'conditioned-soffit' || (plenumLocation === 'attic' && !roofEnvelope.hasRoofAbove)) {
      return round2(levelH - Math.max(0.08, halfV + 0.04))
    }
    if (plenumLocation === 'crawlspace' || plenumLocation === 'basement') {
      return round2(-Math.max(0.1, halfV + 0.04))
    }
    if (atticRoof) {
      const soffitCap = round2(levelH - Math.max(0.08, halfV + 0.04))
      const peakY = zonePeakY !== undefined && Number.isFinite(zonePeakY) ? zonePeakY : ridgePeakY
      return round2(Math.max(soffitCap, peakY - halfV - 0.1))
    }
    return undefined
  }

  const equipment: PlannedHvacEquipmentSpec[] = []
  const plenums: PlannedHvacPlenumSpec[] = []
  const terminals: PlannedHvacTerminalSpec[] = []
  const ductRuns: PlannedHvacDuctRunSpec[] = []

  const seq = { eq: 1, pl: 1, term: 1, duct: 1 }
  const allocId = (prefix: string, key: keyof typeof seq) => {
    while (nodes[`${prefix}_${seq[key]}`]) seq[key] += 1
    return `${prefix}_${seq[key]++}`
  }

  const nextEqId = () => allocId('hvaceq_auto', 'eq')
  const nextPlId = () => allocId('hvacpl_auto', 'pl')
  const nextTermId = () => allocId('hvacterm_auto', 'term')
  const nextDuctId = () => allocId('hvacduct_auto', 'duct')

  const hasOverheadSlabPlumbing = obstacles.some(
    (o) => o.category === 'plumbing' && o.box.maxY >= levelH - 0.35 && o.box.minY <= levelH,
  )
  const useTrueAtticPlenum = plenumLocation === 'attic' && roofEnvelope.hasRoofAbove && systemType !== 'rooftop-package'
  const hasExplicitJoistPlanes = Boolean(roofEnvelope.joistPlanes && roofEnvelope.joistPlanes.length > 0)
  const maxExplicitJoistTopY =
    roofEnvelope.joistPlanes && roofEnvelope.joistPlanes.length > 0
      ? Math.max(...roofEnvelope.joistPlanes.map((jp) => jp.joistTopY))
      : levelH + ceilingJoistClearM
  const atticPlatformY =
    hasExplicitJoistPlanes && ridgePeakY - levelH >= 1.45
      ? round2(Math.max(maxExplicitJoistTopY + 0.24, levelH + ceilingJoistClearM + 0.22))
      : round2(levelH + 0.08)
  const resolveInsulPadM = (rVal: number): number => (rVal >= 8 ? 0.02 : rVal > 0 ? 0.014 : 0)
  const atticDuctInsulPadM = resolveInsulPadM(
    useTrueAtticPlenum ? Math.max(ductR, zoneMeta.ieccAtticDuctR) : ductR,
  )

  const snapExitOutsideJoistPlanes = (wx: number, wz: number, rawY: number, halfSpan: number, capY: number): number => {
    const planes = roofEnvelope.joistPlanes
    if (!planes || planes.length === 0) return rawY
    const wallX = clampToSpan(wx, bounds.minX, bounds.maxX)
    const wallZ = clampToSpan(wz, bounds.minZ, bounds.maxZ)
    let y = rawY
    for (const jp of planes) {
      const checkX = (qx: number, qz: number): boolean => {
        const dx = qx - jp.px
        const dz = qz - jp.pz
        const lx = dx * jp.cosR - dz * jp.sinR
        const lz = dx * jp.sinR + dz * jp.cosR
        return (
          lx >= jp.localMinX - halfSpan - 0.12 &&
          lx <= jp.localMaxX + halfSpan + 0.12 &&
          lz >= jp.localMinZ - halfSpan - 0.12 &&
          lz <= jp.localMaxZ + halfSpan + 0.12
        )
      }
      if (!checkX(wx, wz) && !checkX(wallX, wallZ)) continue
      if (y + halfSpan > jp.joistBotY - 0.01 && y - halfSpan < jp.joistTopY + 0.01) {
        const aboveY = round2(jp.joistTopY + halfSpan + 0.025)
        const belowY = round2(jp.joistBotY - halfSpan - 0.03)
        y = aboveY <= capY - 0.01 && rawY >= jp.joistTopY - 0.04 ? aboveY : belowY
      }
    }
    return y
  }

  // Helper to sample lowest overhanging rafter bottom across an exterior penetration point and its inward wall approach
  // (catches eave rafter tails even when `wx, wz` protrudes slightly past the fascia edge where overhangShell returns null).
  const minPenetrationRafterBottomY = (
    roof: AtticRoofEnvelope,
    wx: number,
    wz: number,
    halfSpan: number,
  ): number => {
    const wallX = clampToSpan(wx, bounds.minX, bounds.maxX)
    const wallZ = clampToSpan(wz, bounds.minZ, bounds.maxZ)
    const dirX = Math.sign(bounds.cx - wx)
    const dirZ = Math.sign(bounds.cz - wz)
    let best = minRafterBottomYOverFootprint(roof, wx, wz, halfSpan, halfSpan)
    best = Math.min(best, minRafterBottomYOverFootprint(roof, wallX, wallZ, halfSpan, halfSpan))
    for (const d of [0.12, 0.24]) {
      best = Math.min(
        best,
        minRafterBottomYOverFootprint(roof, wx + dirX * d, wz, halfSpan, halfSpan),
        minRafterBottomYOverFootprint(roof, wx, wz + dirZ * d, halfSpan, halfSpan),
      )
    }
    return best
  }

  // Helper to clamp exterior wall penetration height strictly below roof/overhang rafters, outside ceiling-joist bands, or below upper-story floor slab (VIS-01 / HVA-BUG-03 / R2-HVC-03 / R6-BUG-01)
  const clampExteriorExitY = (wx: number, wz: number, desiredY: number, halfSpan: number): number => {
    let soffitExitY = round2(Math.min(levelH - Math.max(0.18, halfSpan + 0.08), desiredY))
    const roofForClamp = atticRoof ?? overheadRoof
    if (roofForClamp && roofEnvelope.hasRoofAbove && !roofForClamp.isFlatRoof) {
      const overhangCap = minPenetrationRafterBottomY(roofForClamp, wx, wz, halfSpan) - halfSpan - 0.035
      if (Number.isFinite(overhangCap)) {
        soffitExitY = overhangCap >= 0.35 ? round2(Math.min(soffitExitY, overhangCap)) : soffitExitY
      }
    }
    if (!roofEnvelope.hasRoofAbove || !useTrueAtticPlenum) {
      return soffitExitY
    }
    if (!roofForClamp) return desiredY
    const wallX = clampToSpan(wx, bounds.minX, bounds.maxX)
    const wallZ = clampToSpan(wz, bounds.minZ, bounds.maxZ)
    const wallRoofCap = roofForClamp.roofYAt(wallX, wallZ) - halfSpan - 0.1
    const extRafterCap = !roofForClamp.isFlatRoof
      ? minPenetrationRafterBottomY(roofForClamp, wx, wz, halfSpan) - halfSpan - 0.035
      : wallRoofCap
    const roofCap = Math.min(wallRoofCap, extRafterCap)
    if (roofCap <= levelH + 0.05) return soffitExitY
    const clamped = round2(Math.min(desiredY, roofCap))
    return snapExitOutsideJoistPlanes(wx, wz, clamped, halfSpan, roofCap)
  }

  // Shared upper-story ground-plane geometry for outdoor condenser grounding (VIS-V3-03)
  const isUpperStory = lowerLevels.cumulativeBelowHeightM > 0.1
  const gradeY = isUpperStory ? round2(-lowerLevels.cumulativeBelowHeightM) : 0
  const groundBounds = isUpperStory
    ? sceneBounds(lowerLevels.groundWalls, lowerLevels.groundRooms)
    : bounds
  const unionBounds = (() => {
    if (!isUpperStory) return bounds
    let minX = Math.min(bounds.minX, groundBounds.minX)
    let maxX = Math.max(bounds.maxX, groundBounds.maxX)
    let minZ = Math.min(bounds.minZ, groundBounds.minZ)
    let maxZ = Math.max(bounds.maxZ, groundBounds.maxZ)
    for (const w of lowerLevels.allLowerWalls) {
      minX = Math.min(minX, w.start[0], w.end[0])
      maxX = Math.max(maxX, w.start[0], w.end[0])
      minZ = Math.min(minZ, w.start[1], w.end[1])
      maxZ = Math.max(maxZ, w.start[1], w.end[1])
    }
    return { minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2 }
  })()
  const groundObstacles = isUpperStory && lowerLevels.groundLevelId
    ? extractHvacObstacles(nodes, lowerLevels.groundLevelId)
    : []
  const allExtPlumbingObstacles = [...obstacles, ...groundObstacles].filter((o) => o.category === 'plumbing')
  const allExtElecObstacles = [...obstacles, ...groundObstacles].filter(
    (o) => o.category === 'electrical-working-space' || o.category === 'electrical-dedicated-space',
  )

  // Extract door & window world XZ locations on the active level (and ground level when upper-story grounded)
  // so outdoor heat pump / AC / mini-split condensers NEVER land beside front entry doors (< 2.4m) or walkways.
  const extractWallOpeningPoints = (
    openingType: 'door' | 'window',
    targetLevelIds: ReadonlySet<string | null>,
  ): Array<{ x: number; z: number }> => {
    const pts: Array<{ x: number; z: number }> = []
    for (const n of all) {
      if (n.type !== openingType || n.visible === false) continue
      const parent = n.parentId ? nodes[n.parentId] : undefined
      let inScope = false
      for (const lid of targetLevelIds) {
        if (belongsToLevel(nodes, n, lid)) {
          inScope = true
          break
        }
      }
      if (!inScope) continue
      if (parent && parent.type === 'wall' && Array.isArray(parent.start) && Array.isArray(parent.end)) {
        const sx = Number(parent.start[0] ?? 0)
        const sz = Number(parent.start[1] ?? 0)
        const ex = Number(parent.end[0] ?? 0)
        const ez = Number(parent.end[1] ?? 0)
        const dx = ex - sx
        const dz = ez - sz
        const len = Math.hypot(dx, dz)
        if (len > 0.05) {
          const along =
            Array.isArray(n.position) && typeof n.position[0] === 'number' && Number.isFinite(n.position[0])
              ? Number(n.position[0])
              : len / 2
          const clampedAlong = Math.max(0, Math.min(len, along))
          pts.push({ x: round2(sx + (dx / len) * clampedAlong), z: round2(sz + (dz / len) * clampedAlong) })
          continue
        }
      }
      if (Array.isArray(n.position) && n.position.length >= 3) {
        const px = Number(n.position[0] ?? 0)
        const pz = Number(n.position[2] ?? 0)
        if (Number.isFinite(px) && Number.isFinite(pz)) pts.push({ x: round2(px), z: round2(pz) })
      }
    }
    return pts
  }
  const outdoorOpeningLevels = new Set<string | null>([levelId])
  if (isUpperStory && lowerLevels.groundLevelId) outdoorOpeningLevels.add(lowerLevels.groundLevelId)
  const exteriorDoorPoints = extractWallOpeningPoints('door', outdoorOpeningLevels)
  const exteriorWindowPoints = extractWallOpeningPoints('window', outdoorOpeningLevels)
  const MIN_DOOR_CLEARANCE_M = IMC_RULE_THRESHOLDS.condenserDoorClearanceM
  const MIN_WIN_PLUMB_CLEARANCE_M = IMC_RULE_THRESHOLDS.condenserWindowPlumbingClearanceM
  const minDistToDoors = (cx: number, cz: number): number => {
    let best = Infinity
    for (const d of exteriorDoorPoints) {
      const dist = Math.hypot(cx - d.x, cz - d.z)
      if (dist < best) best = dist
    }
    return best
  }
  const wallEdgeHasEntryDoor = (wallCoord: number, axis: 'z' | 'x', lo: number, hi: number): boolean =>
    exteriorDoorPoints.some((d) => {
      const perp = axis === 'z' ? Math.abs(d.x - wallCoord) : Math.abs(d.z - wallCoord)
      const along = axis === 'z' ? d.z : d.x
      return perp <= 0.75 && along >= lo - 0.5 && along <= hi + 0.5
    })
  const minDistToWindows = (cx: number, cz: number): number => {
    let best = Infinity
    for (const w of exteriorWindowPoints) {
      const dist = Math.hypot(cx - w.x, cz - w.z)
      if (dist < best) best = dist
    }
    return best
  }

  const prohibitedReturnCats = IMC_PROHIBITED_RETURN_CATEGORIES
  const prohibitedReturnRooms = rooms.filter(
    (r) => prohibitedReturnCats.has(r.category) && r.category !== 'attic' && !isOpenConceptLivingKitchenRoom(r.name, r.category),
  )
  const prohibitedReturnPolygons = prohibitedReturnRooms.map((r) => r.polygon)
  const garagePolygons = rooms.filter((r) => r.category === 'garage').map((r) => r.polygon)
  const segmentCrossesPolygons2D = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    polys: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  ): boolean => pathCrossesAnyPolygon2D([[x0, 0, z0], [x1, 0, z1]], polys, 0.25)
  const pathCrossesPolygons2D = (
    path: ReadonlyArray<Vec3>,
    polys: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  ): boolean => pathCrossesAnyPolygon2D(path, polys, 0.25)

  const detectedFurnishingItems = detectFurnishingHvacItems(nodes, levelId)
  const adoptedFurnishingIds = new Set<string>()
  const isInsideAnyGarage = (x: number, z: number): boolean =>
    garagePolygons.some((poly) => pointInPolygon2D(x, z, poly))

  // Single-source IECC R403.3.1 conservative placement check (`levelH + 0.05 - 0.07 = levelH - 0.02`, INV-MEP-08)
  const effectiveDuctR = (path: ReadonlyArray<Vec3>): number =>
    path.some(
      (p) =>
        !evaluatePlacementCandidate(
          [IECC_ATTIC_DUCT_INSULATION_RULE],
          { kind: 'supply-trunk', pos: p, ceilingHeightM: levelH },
          'placement',
        ).legal,
    )
      ? Math.max(ductR, zoneMeta.ieccAtticDuctR)
      : ductR

  // Incremental Sync-Only Mode: adopt newly placed unlinked furnishing/catalog grates & equipment
  // and route ducts/linesets to existing trunks/plenums/AHUs without wiping existing HVAC nodes.
  if (options.syncOnly === true) {
    const linkedSourceIds = new Set<string>()
    const existingSupplyTrunks: Array<{ id: string; path: Vec3[] }> = []
    const existingReturnTrunks: Array<{ id: string; path: Vec3[] }> = []
    const existingAhus: Array<{ id: string; position: Vec3 }> = []
    for (const n of all) {
      if (!belongsToLevel(nodes, n, levelId)) continue
      if (typeof n.furnishingSourceId === 'string' && n.furnishingSourceId) {
        linkedSourceIds.add(n.furnishingSourceId)
      }
      if (n.type === 'hvac:duct-run' && Array.isArray(n.path) && n.path.length >= 2) {
        if (n.system === 'supply-trunk') existingSupplyTrunks.push({ id: n.id, path: n.path as Vec3[] })
        else if (n.system === 'return-trunk') existingReturnTrunks.push({ id: n.id, path: n.path as Vec3[] })
      }
      if (
        n.type === 'hvac:equipment' &&
        (n.equipmentKind === 'air-handler' || n.equipmentKind === 'gas-furnace-96' || n.equipmentKind === 'gas-furnace-80') &&
        Array.isArray(n.position) &&
        n.position.length >= 3
      ) {
        existingAhus.push({ id: n.id, position: [Number(n.position[0]), Number(n.position[1]), Number(n.position[2])] })
      }
    }

    const syncEquipment: PlannedHvacEquipmentSpec[] = []
    const syncTerminals: PlannedHvacTerminalSpec[] = []
    const syncDuctRuns: PlannedHvacDuctRunSpec[] = []
    const syncExistingHoods: Array<readonly [number, number]> = []
    for (const n of all) {
      if (
        n.type === 'hvac:equipment' &&
        n.equipmentKind === 'range-hood' &&
        belongsToLevel(nodes, n, levelId) &&
        Array.isArray(n.position) &&
        n.position.length >= 3
      ) {
        syncExistingHoods.push([Number(n.position[0]), Number(n.position[2])])
      }
    }
    const syncUseTrueAttic =
      plenumLocation === 'attic' && systemType !== 'rooftop-package' && roofEnvelope.hasRoofAbove
    const syncFlatSoffitMarginM = 0.08
    const syncPlenumY = syncUseTrueAttic
      ? round2(levelH + ceilingJoistClearM + 0.14)
      : plenumLocation === 'attic' || plenumLocation === 'conditioned-soffit'
        ? round2(levelH - 0.22)
        : -0.26

    const nearestPointOnTrunk3D = (spine: ReadonlyArray<Vec3>, x: number, z: number): Vec3 => {
      let best: Vec3 = [spine[0]![0], spine[0]![1], spine[0]![2]]
      let bestDist = Infinity
      for (let i = 1; i < spine.length; i++) {
        const a = spine[i - 1]!
        const b = spine[i]!
        const res = distancePointToSegment2D(x, z, a[0], a[2], b[0], b[2])
        if (res.dist < bestDist) {
          bestDist = res.dist
          best = [round2(res.closestX), round2(a[1] + (b[1] - a[1]) * res.t), round2(res.closestZ)]
        }
      }
      return best
    }

    const nextSyncId = (prefix: string) => {
      let idx = 1
      while (
        nodes[`${prefix}_sync_${idx}`] ||
        syncEquipment.some((e) => e.id === `${prefix}_sync_${idx}`) ||
        syncTerminals.some((t) => t.id === `${prefix}_sync_${idx}`) ||
        syncDuctRuns.some((d) => d.id === `${prefix}_sync_${idx}`)
      ) {
        idx += 1
      }
      return `${prefix}_sync_${idx}`
    }

    const syncAuxObstacles: HvacObstacle[] = [...obstacles]
    for (const n of all) {
      if (!belongsToLevel(nodes, n, levelId)) continue
      if (n.type === 'hvac:duct-run' && Array.isArray(n.path) && n.path.length >= 2) {
        const dShape = n.shape === 'rectangular' ? 'rectangular' : 'round'
        const dW = typeof n.width === 'number' && Number.isFinite(n.width) && n.width > 0 ? n.width : 6
        const dH = typeof n.height === 'number' && Number.isFinite(n.height) && n.height > 0 ? n.height : 6
        const dDiam = typeof n.diameter === 'number' && Number.isFinite(n.diameter) && n.diameter > 0 ? n.diameter : 6
        syncAuxObstacles.push(
          ...plannedSpecsToObstacles([], [], [
            {
              id: n.id,
              name: typeof n.name === 'string' ? n.name : n.id,
              system: 'supply-branch',
              shape: dShape,
              material: 'galvanized-sheet',
              width: dW,
              height: dH,
              diameter: dDiam,
              path: n.path as Vec3[],
              airflowCfm: 0,
              velocityFpm: 0,
              frictionRateInWgPer100Ft: 0,
              insulationR: 0,
              showFramingClearances: false,
            },
          ]),
        )
      }
    }

    const routeSyncedExhaust = (eqId: string, eqPos: Vec3, ek: 'range-hood' | 'bath-exhaust-fan', roomLabel: string) => {
      const exCfm = ek === 'range-hood' ? 250 : 80
      const exMat = ek === 'range-hood' ? IMC_RULE_THRESHOLDS.rangeHoodRequiredMaterial : 'galvanized-sheet'
      const exSized = sizeDuctForCfm({ cfm: exCfm, shape: 'round', material: exMat, occupancy })
      const exDiam = Math.max(ek === 'range-hood' ? 6 : 4, exSized.diameterIn)
      const exHalf = Math.max(0.06, (exDiam * 0.0254) / 2)
      const exMaxY = maxPlenumYFor(exHalf)
      const exCappedBelowSlab =
        plenumLocation === 'conditioned-soffit' || !roofEnvelope.hasRoofAbove || systemType === 'rooftop-package'
      const exSoffitCapY = round2(levelH - Math.max(0.16, exHalf + 0.06))
      const exOverheadMaxY = overheadRoof ? round2(Math.max(exSoffitCapY, ridgePeakY - exHalf - 0.1)) : undefined
      const rawExPlenumY = exCappedBelowSlab ? exSoffitCapY : round2(levelH + ceilingJoistClearM + exHalf + 0.04)
      const exUpperCapY =
        exMaxY !== undefined && exMaxY > 0
          ? exOverheadMaxY !== undefined
            ? Math.min(exMaxY, exOverheadMaxY)
            : exMaxY
          : exOverheadMaxY
      const exPlenumY = exCappedBelowSlab
        ? rawExPlenumY
        : exUpperCapY !== undefined
          ? Math.min(rawExPlenumY, exUpperCapY) <= levelH + 0.05
            ? exSoffitCapY
            : Math.min(rawExPlenumY, exUpperCapY)
          : rawExPlenumY
      const startPt: Vec3 = [eqPos[0], round2(eqPos[1] + (ek === 'range-hood' ? 0.25 : 0.06)), eqPos[2]]
      const syncTargets = buildHeaderSafeExteriorExhaustTargets({
        origin: [eqPos[0], eqPos[2]],
        desiredExitY: exPlenumY,
        ductHalfSpan: exHalf,
        walls,
        rawRooms,
        obstacles: syncAuxObstacles,
        openingPrisms: levelOpeningPrisms,
        bounds,
        indoorBounds,
        wallMinX,
        wallMaxX,
        wallMinZ,
        wallMaxZ,
        clampExteriorExitY,
        footprintContains,
      })
      const exRouteMaxY = exCappedBelowSlab ? exSoffitCapY : exUpperCapY
      const route = routeHeaderSafeExhaustRun({
        from: startPt,
        targets: syncTargets,
        plenumY: exPlenumY,
        maxPlenumY: exRouteMaxY,
        ductHalfSpan: exHalf,
        obstacles: syncAuxObstacles,
        openingPrisms: levelOpeningPrisms,
        indoorBounds,
        roofEnvelope: overheadRoof,
        footprintContains,
        interiorCorridorSpines,
        cavityContext,
        plenumLocation,
      })
      const ductSpec: PlannedHvacDuctRunSpec = {
        id: nextSyncId('hvacduct'),
        name:
          ek === 'range-hood'
            ? `${exDiam}" Rigid Kitchen Range Hood Exhaust (${roomLabel}, IMC 505.4)`
            : `${exDiam}" Bath Exhaust Duct (${roomLabel}, IMC 501.3)`,
        system: 'exhaust-duct',
        shape: 'round',
        material: exMat,
        width: exDiam,
        height: exDiam,
        diameter: exDiam,
        path: route.path,
        airflowCfm: exCfm,
        velocityFpm: exSized.velocityFpm,
        frictionRateInWgPer100Ft: exSized.frictionRateInWgPer100Ft,
        insulationR: effectiveDuctR(route.path),
        sourceNodeId: eqId,
        showFramingClearances: true,
      }
      syncDuctRuns.push(ductSpec)
      syncAuxObstacles.push(...plannedSpecsToObstacles([], [], [ductSpec]))
      reservePlannedSpecsOnOccupancy(levelOccupancy, [], [], [ductSpec])
    }

    for (const item of detectedFurnishingItems) {
      if (linkedSourceIds.has(item.sourceId)) continue
      const containingRoom = rooms.find((r) => pointInPolygon2D(item.position[0], item.position[2], r.polygon))
      const inGarage = isInsideAnyGarage(item.position[0], item.position[2]) || containingRoom?.category === 'garage'

      if (item.role.role === 'terminal') {
        const tk = item.role.terminalKind
        const isSupplyOrReturn =
          tk === 'supply-floor-register' ||
          tk === 'supply-wall-register' ||
          tk === 'supply-ceiling-diffuser' ||
          tk === 'return-grille' ||
          tk === 'transfer-grille'
        if (inGarage && isSupplyOrReturn) continue
        if (
          tk === 'return-grille' &&
          prohibitedReturnPolygons.some((poly) => pointInPolygon2D(item.position[0], item.position[2], poly))
        ) {
          continue
        }

        const termId = nextSyncId('hvacterm')
        const roomLabel = containingRoom?.name ?? item.roomName ?? 'Living Room'
        const cfm = item.role.defaultCfm
        const neckIn = item.role.defaultNeckIn
        syncTerminals.push({
          id: termId,
          name: `${item.role.label}${item.role.sku ? ` [${item.role.sku}]` : ''}`,
          terminalKind: tk,
          position: item.position,
          rotation: item.rotation,
          roomName: roomLabel,
          designCfm: cfm,
          neckSizeIn: neckIn,
          throwFt: cfm > 0 ? Math.min(16, Math.max(6, Math.round(cfm / 12))) : 0,
          furnishingSourceId: item.sourceId,
          catalogSku: item.role.sku,
          roughInOnly: true,
        })

        const isSupply =
          tk === 'supply-floor-register' || tk === 'supply-wall-register' || tk === 'supply-ceiling-diffuser'
        const isReturn = tk === 'return-grille'
        const targetTrunks = isSupply ? existingSupplyTrunks : isReturn ? existingReturnTrunks : []
        let tapPt: Vec3 | null = null
        let sourceTrunkId: string | undefined
        if (targetTrunks.length > 0) {
          let bestDist = Infinity
          for (const tr of targetTrunks) {
            const pt = nearestPointOnSpine(tr.path, item.position[0], item.position[2], syncPlenumY, footprintContains)
            const d = Math.hypot(pt[0] - item.position[0], pt[2] - item.position[2])
            if (d < bestDist) {
              bestDist = d
              tapPt = pt
              sourceTrunkId = tr.id
            }
          }
        } else if ((isSupply || isReturn) && existingAhus.length > 0) {
          const ahu = existingAhus[0]!
          tapPt = [ahu.position[0], syncPlenumY, ahu.position[2]]
          sourceTrunkId = ahu.id
        }

        if (tapPt && (isSupply || isReturn)) {
          const branchCfm = Math.max(40, cfm)
          const sized = sizeDuctForCfm({
            cfm: branchCfm,
            shape: 'round',
            material: ductR >= 8 ? 'flex-r8' : 'flex-r6',
            isTrunk: false,
            isReturn,
            occupancy,
          })
          const halfSpan = Math.max(0.08, (sized.diameterIn * 0.0254) / 2)
          const branchMaxY = maxPlenumYFor(halfSpan)
          const soffitCapY = round2(levelH - halfSpan - syncFlatSoffitMarginM)
          const effPlenumY = syncUseTrueAttic
            ? Math.min(tapPt[1], branchMaxY ?? tapPt[1])
            : Math.min(tapPt[1], soffitCapY, branchMaxY ?? soffitCapY)
          const termEndPt: Vec3 =
            !syncUseTrueAttic && item.position[1] > soffitCapY
              ? [item.position[0], soffitCapY, item.position[2]]
              : item.position
          const route = routeHvacDuctRun({
            from: isSupply ? tapPt : termEndPt,
            to: isSupply ? termEndPt : tapPt,
            plenumY: effPlenumY,
            maxPlenumY: syncUseTrueAttic ? branchMaxY : Math.min(soffitCapY, branchMaxY ?? soffitCapY),
            ductHalfSpanM: halfSpan,
            allowDiagonalBranch: false,
            obstacles,
            xzBounds: indoorBounds,
            roofEnvelope: atticRoof,
            footprintContains,
            interiorCorridorSpines,
            cavityContext,
            plenumLocation,
          })
          const hitsGarage =
            garagePolygons.length > 0 && pathCrossesAnyPolygon2D(route.path, garagePolygons, 0.25, levelH + 0.05)
          syncDuctRuns.push({
            id: nextSyncId('hvacduct'),
            name: `${sized.diameterIn}" ${isReturn ? 'Return' : 'Supply'} Branch (${roomLabel}, ${branchCfm} CFM)`,
            system: isReturn ? 'return-branch' : 'supply-branch',
            shape: 'round',
            material: hitsGarage ? 'galvanized-sheet' : ductR >= 8 ? 'flex-r8' : 'flex-r6',
            width: sized.diameterIn,
            height: sized.diameterIn,
            diameter: sized.diameterIn,
            path: route.path,
            airflowCfm: branchCfm,
            velocityFpm: sized.velocityFpm,
            frictionRateInWgPer100Ft: sized.frictionRateInWgPer100Ft,
            insulationR: effectiveDuctR(route.path),
            sourceNodeId: isSupply ? sourceTrunkId : termId,
            targetNodeId: isSupply ? termId : sourceTrunkId,
            showFramingClearances: true,
          })
        }
      } else if (item.role.role === 'kitchen-range') {
        const covered = syncExistingHoods.some(
          ([hx, hz]) => Math.hypot(hx - item.position[0], hz - item.position[2]) <= 1.25,
        )
        if (covered) continue
        const hoodId = nextSyncId('hvaceq')
        const hoodY = round2(Math.min(levelH - 0.5, 1.78))
        const hoodPos: Vec3 = [item.position[0], hoodY, item.position[2]]
        const roomLabel = containingRoom?.name ?? item.roomName ?? 'Kitchen'
        const hoodSpec: PlannedHvacEquipmentSpec = {
          id: hoodId,
          name: `${roomLabel} Range Hood (250 CFM)`,
          equipmentKind: 'range-hood',
          position: hoodPos,
          rotation: item.rotation,
          roomName: roomLabel,
          coolingTons: 0,
          heatingBtuh: 0,
          gasBtuh: 0,
          airflowCfm: 250,
          seer2: 0,
          hspf2: 0,
          refrigerant,
          hasSecondaryDrainPan: false,
          hasFloatSwitch: false,
          hasDisconnectWithinSight: true,
          electricalDemand: getHvacEquipmentElectricalDemand({ kind: 'range-hood', coolingTons: 0, occupancy }),
          furnishingSourceId: item.sourceId,
          catalogSku: item.role.sku,
        }
        syncEquipment.push(hoodSpec)
        syncExistingHoods.push([hoodPos[0], hoodPos[2]])
        routeSyncedExhaust(hoodId, hoodPos, 'range-hood', roomLabel)
        syncAuxObstacles.push(...plannedSpecsToObstacles([hoodSpec], [], []))
        reservePlannedSpecsOnOccupancy(levelOccupancy, [hoodSpec], [], [])
      } else if (item.role.role === 'equipment') {
        const ek = item.role.equipmentKind
        const spec = HVAC_EQUIPMENT_SPECS[ek]
        const eqId = nextSyncId('hvaceq')
        const tons =
          item.role.coolingTons ??
          (ek === 'erv-ventilator' || ek === 'range-hood' || ek === 'bath-exhaust-fan' || ek === 'dehumidifier-whole-house'
            ? 0
            : 3)
        const gasBtuh = spec.usesFuelGas ? 60000 : 0
        const heatStripKw = ek === 'air-handler' ? 10 : 0
        const isHeatPump =
          ek === 'heat-pump-condenser' ||
          ek === 'mini-split-outdoor' ||
          ek === 'mini-split-indoor' ||
          ek === 'rooftop-package-unit'
        const heatingBtuh =
          ek === 'ac-condenser'
            ? 0
            : ek === 'gas-furnace-80'
              ? Math.round(gasBtuh * 0.8)
              : ek === 'gas-furnace-96'
                ? Math.round(gasBtuh * 0.96)
                : ek === 'air-handler'
                  ? Math.round(heatStripKw * 3412)
                  : tons > 0
                    ? Math.round(tons * 12000)
                    : 0
        const airflowCfm =
          tons > 0
            ? Math.round(tons * 400)
            : ek === 'gas-furnace-80' || ek === 'gas-furnace-96' || ek === 'air-handler'
              ? 1200
              : ek === 'range-hood'
                ? 250
                : ek === 'bath-exhaust-fan'
                  ? 80
                  : 120
        const needsPan =
          !spec.isOutdoor && (ek === 'gas-furnace-80' || ek === 'air-handler' ? tons > 0 : spec.needsCondensate)
        const roomLabel =
          containingRoom?.name ?? item.roomName ?? (spec.isOutdoor ? 'Exterior Pad' : 'Mechanical')
        const syncedEqSpec: PlannedHvacEquipmentSpec = {
          id: eqId,
          name: `${item.role.label}${item.role.sku ? ` [${item.role.sku}]` : ''}`,
          equipmentKind: ek,
          position: item.position,
          rotation: item.rotation,
          roomName: roomLabel,
          coolingTons: tons,
          heatingBtuh,
          gasBtuh,
          ...(ek === 'air-handler' ? { heatStripKw } : {}),
          airflowCfm,
          seer2: tons > 0 ? 15.2 : 0,
          hspf2: tons > 0 && isHeatPump ? 7.5 : 0,
          refrigerant,
          hasSecondaryDrainPan: needsPan,
          hasFloatSwitch: needsPan,
          hasDisconnectWithinSight: true,
          electricalDemand: getHvacEquipmentElectricalDemand({
            kind: ek,
            coolingTons: tons,
            heatStripKw,
            occupancy,
          }),
          furnishingSourceId: item.sourceId,
          catalogSku: item.role.sku,
          roughInOnly: true,
        }
        syncEquipment.push(syncedEqSpec)

        if (ek === 'range-hood' || ek === 'bath-exhaust-fan') {
          if (ek === 'range-hood') syncExistingHoods.push([item.position[0], item.position[2]])
          routeSyncedExhaust(eqId, item.position, ek, roomLabel)
        } else if ((ek === 'heat-pump-condenser' || ek === 'ac-condenser') && existingAhus.length > 0) {
          const ahu = existingAhus[0]!
          const lineMaxY = maxPlenumYFor(0.03)
          const linePlenumY = syncUseTrueAttic
            ? round2(Math.min(levelH + ceilingJoistClearM + 0.06, lineMaxY ?? levelH + ceilingJoistClearM + 0.06))
            : round2(Math.min(levelH - 0.18, lineMaxY ?? levelH - 0.18))
          const route = routeHvacDuctRun({
            from: [ahu.position[0], round2(ahu.position[1] + 0.95), ahu.position[2]],
            to: [item.position[0], round2(item.position[1] + 0.25), item.position[2]],
            plenumY: linePlenumY,
            maxPlenumY: lineMaxY,
            ductHalfSpanM: 0.03,
            allowDiagonalBranch: false,
            obstacles,
            roofEnvelope: atticRoof,
            interiorCorridorSpines,
            cavityContext,
            plenumLocation,
          })
          syncDuctRuns.push({
            id: nextSyncId('hvacduct'),
            name: `Refrigerant Lineset (${refrigerant})`,
            system: 'refrigerant-lineset',
            shape: 'round',
            material: 'insulated-copper',
            width: 2,
            height: 2,
            diameter: 2,
            path: route.path,
            airflowCfm: 0,
            velocityFpm: 0,
            frictionRateInWgPer100Ft: 0,
            insulationR: 4,
            sourceNodeId: ahu.id,
            targetNodeId: eqId,
            showFramingClearances: true,
          })
        }
        syncAuxObstacles.push(...plannedSpecsToObstacles([syncedEqSpec], [], []))
        reservePlannedSpecsOnOccupancy(levelOccupancy, [syncedEqSpec], [], [])
      }
    }

    const syncSummary =
      syncTerminals.length + syncEquipment.length > 0
        ? `Synced ${syncTerminals.length} grate/terminal(s) and ${syncEquipment.length} equipment SKU(s), routing ${syncDuctRuns.length} duct/lineset run(s).`
        : 'All placed furnishing grates and catalog HVAC SKUs on this level are already synced.'

    return {
      levelId,
      codeEdition,
      climateZone,
      systemType,
      plenumLocation,
      load,
      equipmentSpec,
      ventilation,
      equipment: syncEquipment,
      plenums: [],
      terminals: syncTerminals,
      ductRuns: syncDuctRuns,
      summary: syncSummary,
    }
  }

  // Evaluate Dual-Wing / >5-Ton residential multi-system zoning (split systems & multi-zone mini-splits)
  const dualPartition = shouldSplitIntoDualWingSystems({
    nodes,
    levelId,
    occupancy,
    systemType,
    rooms,
    load,
    bounds,
    indoorBounds,
    levelH,
    footprintContains,
  })

  type OutdoorSide = 'west' | 'east' | 'north' | 'south'
  type ZonePlanInput = {
    label: string | null
    namePrefix: string
    preferredOutdoorSide: OutdoorSide | null
    zoneSystemType: HvacSystemType
    zoneRooms: ReadonlyArray<RoomPolygon2D>
    zoneLoad: ReturnType<typeof calculateManualJLoad>
    zoneEquipmentSpec: ReturnType<typeof sizeHvacEquipment>
    zoneBounds: { minX: number; maxX: number; minZ: number; maxZ: number; cx: number; cz: number }
    zoneIndoorBounds: XzBounds2D
    zoneWallMinX: number
    zoneWallMaxX: number
    zoneWallMinZ: number
    zoneWallMaxZ: number
    zoneSpines: { xs: number[]; zs: number[] }
  }

  const buildZoneSpines = (
    zRooms: ReadonlyArray<RoomPolygon2D>,
    zBounds: { minX: number; maxX: number; minZ: number; maxZ: number },
    zInBounds: XzBounds2D,
  ): { xs: number[]; zs: number[] } => {
    const xs: number[] = []
    const zs: number[] = []
    const pushDedup = (arr: number[], v: number) => {
      const rv = round2(v)
      if (!arr.some((e) => Math.abs(e - rv) < 0.25)) arr.push(rv)
    }
    for (const r of zRooms) {
      if (r.category === 'exterior') continue
      pushDedup(xs, clampToSpan(r.centroid[0], zInBounds.minX, zInBounds.maxX))
      pushDedup(zs, clampToSpan(r.centroid[1], zInBounds.minZ, zInBounds.maxZ))
    }
    for (const w of walls) {
      const mx = (w.start[0] + w.end[0]) / 2
      const mz = (w.start[1] + w.end[1]) / 2
      if (mx >= zBounds.minX - 0.5 && mx <= zBounds.maxX + 0.5 && mz >= zBounds.minZ - 0.5 && mz <= zBounds.maxZ + 0.5) {
        pushDedup(xs, clampToSpan(mx, zInBounds.minX, zInBounds.maxX))
        pushDedup(zs, clampToSpan(mz, zInBounds.minZ, zInBounds.maxZ))
      }
    }
    return xs.length > 0 && zs.length > 0 ? { xs, zs } : interiorCorridorSpines
  }

  const zonePlans: ZonePlanInput[] = (() => {
    if (!dualPartition) {
      return [
        {
          label: null,
          namePrefix: '',
          preferredOutdoorSide: null,
          zoneSystemType: systemType,
          zoneRooms: rooms,
          zoneLoad: load,
          zoneEquipmentSpec: equipmentSpec,
          zoneBounds: bounds,
          zoneIndoorBounds: indoorBounds,
          zoneWallMinX: wallMinX,
          zoneWallMaxX: wallMaxX,
          zoneWallMinZ: wallMinZ,
          zoneWallMaxZ: wallMaxZ,
          zoneSpines: interiorCorridorSpines,
        },
      ]
    }

    const rawWingLoads = dualPartition.wings.map((w) => {
      const wl = calculateManualJLoad({
        rooms: w.rooms.map((r) => ({
          id: r.id,
          name: r.name,
          category: r.category,
          areaSqft: r.areaSqft,
          ceilingHeightFt: round2(levelH * 3.28084),
        })),
        climateZone,
        occupancy,
        wallR,
        atticR,
      })
      return wl.recommendedTons > 5.0 ? { ...wl, recommendedTons: 5.0 } : wl
    })

    const smallerWingIdx =
      rawWingLoads[0]!.recommendedTons < rawWingLoads[1]!.recommendedTons ? 0 : 1

    return dualPartition.wings.map((w, wi) => {
      const zLoad = rawWingLoads[wi]!
      let zSys: HvacSystemType = systemType
      if (
        (systemType === 'split-heat-pump' || systemType === 'split-gas-furnace') &&
        wi === smallerWingIdx
      ) {
        const secMode = options.secondaryWingSystem ?? 'auto'
        if (secMode === 'mini-split') {
          zSys = 'mini-split-multizone'
        } else if (secMode === 'auto') {
          const wHasMechRoom = w.rooms.some(
            (r) => r.category === 'utility' || r.category === 'laundry' || r.category === 'garage',
          )
          const wRoofHeadroom = atticRoof
            ? Math.max(
                atticRoof.roofYAt(w.bounds.cx, w.bounds.cz),
                minRoofYOverFootprint(atticRoof, w.bounds.cx, w.bounds.cz, 0.35, 0.35),
              )
            : 0
          const wHasAtticHeadroom =
            plenumLocation === 'attic' &&
            Boolean(atticRoof) &&
            wRoofHeadroom >= atticPlatformY + 0.52 + 0.14
          if (zLoad.recommendedTons <= 2.0 && !wHasMechRoom && !wHasAtticHeadroom) {
            zSys = 'mini-split-multizone'
          }
        }
      }
      const zEqSpec = sizeHvacEquipment({
        coolingTons: zLoad.recommendedTons,
        heatingBtuh: zLoad.totalHeatingBtuh,
        systemType: zSys,
        refrigerant,
        climateZone,
      })
      const wb = w.bounds
      const zWallMinX = wb.maxX - wb.minX > 0.65 ? round2(wb.minX + 0.3) : round2(wb.cx)
      const zWallMaxX = wb.maxX - wb.minX > 0.65 ? round2(wb.maxX - 0.3) : round2(wb.cx)
      const zWallMinZ = wb.maxZ - wb.minZ > 0.65 ? round2(wb.minZ + 0.3) : round2(wb.cz)
      const zWallMaxZ = wb.maxZ - wb.minZ > 0.65 ? round2(wb.maxZ - 0.3) : round2(wb.cz)
      return {
        label: w.label,
        namePrefix: `${w.label} `,
        preferredOutdoorSide: w.preferredOutdoorSide,
        zoneSystemType: zSys,
        zoneRooms: w.rooms,
        zoneLoad: zLoad,
        zoneEquipmentSpec: zEqSpec,
        zoneBounds: wb,
        zoneIndoorBounds: w.indoorBounds,
        zoneWallMinX: zWallMinX,
        zoneWallMaxX: zWallMaxX,
        zoneWallMinZ: zWallMinZ,
        zoneWallMaxZ: zWallMaxZ,
        zoneSpines: buildZoneSpines(w.rooms, wb, w.indoorBounds),
      }
    })
  })()

  let omittedReturnNote = ''
  const placedOutdoorPositions: Array<readonly [number, number]> = []
  const priorZoneObstacles: HvacObstacle[] = []
  let primaryErvContext: {
    indoorId: string
    indoorPos: Vec3
    isAtticMountedAhu: boolean
    isHorizontalAtticAhu: boolean
    mechRoom: RoomPolygon2D
    plenumY: number
  } | null = null

  const vaultKeepoutObstacles: HvacObstacle[] = vaultedObstacleBoxes.map(({ id, label, category, box }) => ({
    id,
    label,
    category,
    box,
  }))
  // Stepped roof-segment ceiling-joist keepout AND sub-gable 2x10 ridge-board keepout:
  // 1) When a pitched roof-segment sits at posY > levelH + 0.06 (e.g. 10'-5.5" center gable adjacent to 9'-0" side wings),
  //    its 2x8 ceiling joists occupy [posY - 0.015, posY + 0.175] so attic ducts step under or over the stepped joist plane.
  // 2) Every pitched gable/hip/dutch-hip/jerkinhead roof-segment frames a 2x10 ridge board (or structural LVL ridge beam)
  //    along its ridge spine ([peakY - 0.24, peakY + 0.06]) — even where a taller intersecting gable overlaps above it!
  const steppedJoistObstacles: HvacObstacle[] = []
  for (const rn of all) {
    if (!rn || rn.visible === false || rn.type !== 'roof-segment' || !belongsToLevel(nodes, rn, levelId)) continue
    const rRec = rn as Record<string, unknown>
    const rMeta = rRec.metadata && typeof rRec.metadata === 'object' ? (rRec.metadata as Record<string, unknown>) : null
    if (rMeta?.valleyClip || rMeta?.openSides || rRec.roofType === 'flat' || rRec.actualRoofStyle === 'shed' || rMeta?.actualRoofStyle === 'shed') {
      continue
    }
    const pRoof = rn.parentId ? nodes[rn.parentId] : undefined
    const pPos = pRoof?.type === 'roof' && Array.isArray(pRoof.position) ? pRoof.position : null
    const rPos = Array.isArray(rn.position) ? rn.position : null
    const posY =
      (pPos && typeof pPos[1] === 'number' && Number.isFinite(pPos[1]) ? pPos[1] : 0) +
      (rPos && typeof rPos[1] === 'number' && Number.isFinite(rPos[1])
        ? rPos[1]
        : pPos
          ? 0
          : levelH)
    const rawRot = rRec.rotation
    const pRawRot = pRoof?.type === 'roof' ? (pRoof as Record<string, unknown>).rotation : 0
    const pRotY =
      typeof pRawRot === 'number' && Number.isFinite(pRawRot)
        ? pRawRot
        : Array.isArray(pRawRot) && typeof pRawRot[1] === 'number' && Number.isFinite(pRawRot[1])
          ? pRawRot[1]
          : 0
    const sRotY =
      typeof rawRot === 'number' && Number.isFinite(rawRot)
        ? rawRot
        : Array.isArray(rawRot) && typeof rawRot[1] === 'number' && Number.isFinite(rawRot[1])
          ? rawRot[1]
          : 0
    const cosP = Math.cos(pRotY)
    const sinP = Math.sin(pRotY)
    const rawOffX = rPos && typeof rPos[0] === 'number' && Number.isFinite(rPos[0]) ? rPos[0] : pPos ? 0 : bounds.cx
    const rawOffZ = rPos && typeof rPos[2] === 'number' && Number.isFinite(rPos[2]) ? rPos[2] : pPos ? 0 : bounds.cz
    const rpx =
      (pPos && typeof pPos[0] === 'number' && Number.isFinite(pPos[0]) ? pPos[0] : 0) +
      (pPos ? rawOffX * cosP + rawOffZ * sinP : rawOffX)
    const rpz =
      (pPos && typeof pPos[2] === 'number' && Number.isFinite(pPos[2]) ? pPos[2] : 0) +
      (pPos ? -rawOffX * sinP + rawOffZ * cosP : rawOffZ)
    const rw = typeof rRec.width === 'number' && Number.isFinite(rRec.width) ? rRec.width : 4
    const rd = typeof rRec.depth === 'number' && Number.isFinite(rRec.depth) ? rRec.depth : 4
    const rWallH = typeof rRec.wallHeight === 'number' && Number.isFinite(rRec.wallHeight) ? Math.max(0, rRec.wallHeight) : 0
    const rOv = typeof rRec.overhang === 'number' && Number.isFinite(rRec.overhang) ? Math.max(0, rRec.overhang) : 0.3
    const rPitchDeg = typeof rRec.pitch === 'number' && Number.isFinite(rRec.pitch) ? Math.max(0, Math.min(75, rRec.pitch)) : 0
    const nClip =
      typeof rMeta?.northClipRun === 'number' && Number.isFinite(rMeta.northClipRun)
        ? rMeta.northClipRun
        : rd / 2
    const sClip =
      typeof rMeta?.southClipRun === 'number' && Number.isFinite(rMeta.southClipRun)
        ? rMeta.southClipRun
        : rd / 2
    const rotY = pRotY + sRotY
    const cosR = Math.cos(rotY)
    const sinR = Math.sin(rotY)

    if (rPitchDeg > 0.5 && rRec.roofType !== 'shed') {
      const slope = Math.tan((rPitchDeg * Math.PI) / 180)
      const southRun =
        typeof rMeta?.southRun === 'number' && Number.isFinite(rMeta.southRun) ? rMeta.southRun : rd * 0.5
      const northRun =
        typeof rMeta?.northRun === 'number' && Number.isFinite(rMeta.northRun) ? rMeta.northRun : rd * 0.5
      const segPeakY = posY + rWallH + Math.max(southRun, northRun) * slope
      const isHipLike = rRec.roofType === 'hip' || rRec.roofType === 'dutch-hip' || rRec.roofType === 'jerkinhead'
      const halfRidgeLen = isHipLike ? Math.max(0.25, (rw - rd) * 0.5) : rw * 0.5 + rOv
      if (halfRidgeLen > 0.15) {
        const ux = cosR
        const uz = -sinR
        // Clip strictly to contiguous sub-intervals where a taller intersecting roof rises > 0.10m above `segPeakY`
        // (so outermost wing peaks remain governed by `roofEnvelope` and H-plan mid-ridges are never bridged!).
        const rSamples = Math.max(8, Math.ceil((halfRidgeLen * 2) / 0.25))
        const subRuns: Array<[number, number]> = []
        let curStart = -1
        for (let rs = 0; rs <= rSamples; rs++) {
          const lOff = -halfRidgeLen + ((halfRidgeLen * 2) * rs) / rSamples
          const sx = rpx + lOff * ux
          const sz = rpz + lOff * uz
          if (roofEnvelope.roofYAt(sx, sz) > segPeakY + 0.1) {
            if (curStart < 0) curStart = rs
          } else if (curStart >= 0) {
            subRuns.push([curStart, rs - 1])
            curStart = -1
          }
        }
        if (curStart >= 0) subRuns.push([curStart, rSamples])
        subRuns.forEach(([subFirst, subLast], runIdx) => {
          const l0 = -halfRidgeLen + ((halfRidgeLen * 2) * Math.max(0, subFirst - 1)) / rSamples
          const l1 = -halfRidgeLen + ((halfRidgeLen * 2) * Math.min(rSamples, subLast + 1)) / rSamples
          if (l1 - l0 > 0.08) {
            const halfThick = 0.045
            const rx0 = rpx + l0 * ux
            const rz0 = rpz + l0 * uz
            const rx1 = rpx + l1 * ux
            const rz1 = rpz + l1 * uz
            const ridgeMinY = segPeakY - 0.24
            const ridgeMaxY = segPeakY + 0.06
            const ridgeBox = {
              minX: Math.min(rx0, rx1) - halfThick,
              maxX: Math.max(rx0, rx1) + halfThick,
              minY: ridgeMinY,
              maxY: ridgeMaxY,
              minZ: Math.min(rz0, rz1) - halfThick,
              maxZ: Math.max(rz0, rz1) + halfThick,
            }
            steppedJoistObstacles.push({
              id: `hvac-roof-ridge-board-${rn.id}${subRuns.length > 1 ? `-s${runIdx}` : ''}`,
              label: `Submerged Sub-Gable Ridge Board (${rn.name ?? rn.id})`,
              category: 'structural',
              box: ridgeBox,
              prism: {
                centerX: rpx,
                centerZ: rpz,
                cos: ux,
                sin: uz,
                lxMin: l0,
                lxMax: l1,
                lzMin: -halfThick,
                lzMax: halfThick,
                yMin: ridgeMinY,
                yMax: ridgeMaxY,
                aabb: ridgeBox,
              },
            })
          }
        })
      }
    }

    if (posY <= levelH + 0.06) continue
    const localCz = (sClip - nClip) * 0.5
    const localHalfD = Math.max(0, (sClip + nClip) * 0.5)
    if (localHalfD < 0.05) continue
    const wallHalfW = Math.max(0.2, rw * 0.5)
    const worldCx = rpx + localCz * sinR
    const worldCz = rpz + localCz * cosR
    const halfX = wallHalfW * Math.abs(cosR) + localHalfD * Math.abs(sinR)
    const halfZ = wallHalfW * Math.abs(sinR) + localHalfD * Math.abs(cosR)
    if (vaultedVolumes.length > 0) {
      let nvMinX = Number.POSITIVE_INFINITY
      let nvMaxX = Number.NEGATIVE_INFINITY
      let nvMinZ = Number.POSITIVE_INFINITY
      let nvMaxZ = Number.NEGATIVE_INFINITY
      const gStepsX = Math.max(1, Math.ceil((wallHalfW * 2) / 0.25))
      const gStepsZ = Math.max(1, Math.ceil((localHalfD * 2) / 0.25))
      const dxHalf = wallHalfW / gStepsX
      const dzHalf = localHalfD / gStepsZ
      for (let gx = 0; gx < gStepsX; gx++) {
        const lx = -wallHalfW + dxHalf * (2 * gx + 1)
        for (let gz = 0; gz < gStepsZ; gz++) {
          const lz = localCz - localHalfD + dzHalf * (2 * gz + 1)
          const wx = rpx + lx * cosR + lz * sinR
          const wz = rpz - lx * sinR + lz * cosR
          if (!vaultedVolumes.some((vv) => pointInPolygon2D(wx, wz, vv.polygon))) {
            if (wx < nvMinX) nvMinX = wx
            if (wx > nvMaxX) nvMaxX = wx
            if (wz < nvMinZ) nvMinZ = wz
            if (wz > nvMaxZ) nvMaxZ = wz
          }
        }
      }
      if (!Number.isFinite(nvMinX)) continue
      const cellPadX = dxHalf * Math.abs(cosR) + dzHalf * Math.abs(sinR)
      const cellPadZ = dxHalf * Math.abs(sinR) + dzHalf * Math.abs(cosR)
      steppedJoistObstacles.push({
        id: `hvac-stepped-ceiling-joists-${rn.id}`,
        label: `Stepped Ceiling Joists (${rn.name ?? rn.id})`,
        category: 'structural',
        box: {
          minX: Math.max(worldCx - halfX, nvMinX - cellPadX),
          maxX: Math.min(worldCx + halfX, nvMaxX + cellPadX),
          minY: rRec.roofType === 'shed' ? posY - 0.02 : posY - 0.012,
          maxY: rRec.roofType === 'shed' ? posY + 0.14 : posY + 0.172,
          minZ: Math.max(worldCz - halfZ, nvMinZ - cellPadZ),
          maxZ: Math.min(worldCz + halfZ, nvMaxZ + cellPadZ),
        },
      })
      continue
    }
    steppedJoistObstacles.push({
      id: `hvac-stepped-ceiling-joists-${rn.id}`,
      label: `Stepped Ceiling Joists (${rn.name ?? rn.id})`,
      category: 'structural',
      box: {
        minX: worldCx - halfX,
        maxX: worldCx + halfX,
        minY: posY - 0.015,
        maxY: posY + 0.175,
        minZ: worldCz - halfZ,
        maxZ: worldCz + halfZ,
      },
    })
  }

  for (let zi = 0; zi < zonePlans.length; zi++) {
    const zone = zonePlans[zi]!
    const zPrefix = zone.namePrefix
    const zSys = zone.zoneSystemType
    const zRooms = zone.zoneRooms
    const zLoad = zone.zoneLoad
    const zEquipSpec = zone.zoneEquipmentSpec
    const zBounds = zone.zoneBounds
    const zIndoorBounds = zone.zoneIndoorBounds
    const zWallMinX = zone.zoneWallMinX
    const zWallMaxX = zone.zoneWallMaxX
    const zWallMinZ = zone.zoneWallMinZ
    const zWallMaxZ = zone.zoneWallMaxZ
    const zSpines = zone.zoneSpines
    const baseZoneObstacles = priorZoneObstacles.length > 0 ? [...obstacles, ...priorZoneObstacles] : obstacles
    const zObstacles =
      vaultKeepoutObstacles.length > 0 || steppedJoistObstacles.length > 0
        ? [...baseZoneObstacles, ...vaultKeepoutObstacles, ...steppedJoistObstacles]
        : baseZoneObstacles
    const eqStartIdx = equipment.length
    const plStartIdx = plenums.length
    const ductStartIdx = ductRuns.length

    const zUseTrueAtticPlenum =
      plenumLocation === 'attic' && roofEnvelope.hasRoofAbove && zSys !== 'rooftop-package'
    const zDuctPadM = zUseTrueAtticPlenum ? atticDuctInsulPadM : resolveInsulPadM(ductR)

    // Pre-size supply & return trunks so AHU placement, vertical plenum risers, and return grille clearance
    // account for the true outer insulated rectangular duct half-spans against Priority #1 headers & Priority #2 plumbing.
    const supplyTrunkSize = sizeDuctForCfm({
      cfm: zLoad.designTotalCfm,
      shape: 'rectangular',
      material: 'galvanized-sheet',
      isTrunk: true,
      isReturn: false,
      occupancy,
      maxHeightIn: occupancy === 'commercial' ? 12 : 8,
    })
    const returnTrunkSize = sizeDuctForCfm({
      cfm: zLoad.designTotalCfm,
      shape: 'rectangular',
      material: 'galvanized-sheet',
      isTrunk: true,
      isReturn: true,
      occupancy,
      maxHeightIn: occupancy === 'commercial' ? 14 : 10,
    })
    const supplyHalfX = Math.max(0.12, (supplyTrunkSize.widthIn * 0.0254) / 2 + zDuctPadM)
    const supplyHalfV = Math.max(0.05, (supplyTrunkSize.heightIn * 0.0254) / 2 + zDuctPadM)
    const supplyClashSpan = { horizontal: supplyHalfX, vertical: supplyHalfV }
    const retHalfX = Math.max(0.12, (returnTrunkSize.widthIn * 0.0254) / 2 + zDuctPadM)
    const retHalfV = Math.max(0.05, (returnTrunkSize.heightIn * 0.0254) / 2 + zDuctPadM)
    const retClashSpan = { horizontal: retHalfX, vertical: retHalfV }
    const supplyPlenumH = Math.max(0.2, supplyTrunkSize.heightIn * 0.0254)
    const retPlenumH = Math.max(0.2, returnTrunkSize.heightIn * 0.0254)
    // Elevate attic trunks & branches clear above ceiling joists/tie beams (default 0.20m or structural joistDepthIn)
    // while still clamping strictly beneath ridgePeakY - halfV - 0.14 below.
    // On tall non-attic ceilings (e.g. 9'-10" / >= 2.85m 1st floor below a 2nd story), keep ceiling soffit
    // trunks tucked tight above 8'-0" interior door headers (~2.62m) rather than hanging at head height.
    const flatSoffitMarginM = levelH >= 2.6 ? 0.16 : 0.08
    const soffitCandY = round2(levelH - Math.max(0.22, supplyHalfV + flatSoffitMarginM))
    // Drop below overhead slab plumbing only when plumbing actually occupies this soffit elevation band
    const overheadPlumbingInSoffitBand =
      hasOverheadSlabPlumbing &&
      obstacles.some(
        (o) =>
          o.category === 'plumbing' &&
          o.box.maxY >= soffitCandY - supplyHalfV &&
          o.box.minY <= soffitCandY + supplyHalfV,
      )
    const nonAtticSoffitSupY = overheadPlumbingInSoffitBand
      ? round2(Math.max(2.35, levelH - 0.54))
      : soffitCandY
    let plenumY = zUseTrueAtticPlenum
      ? round2(levelH + ceilingJoistClearM + supplyHalfV + 0.04)
      : zSys === 'rooftop-package'
        ? round2(levelH - Math.max(0.28, supplyHalfV + 0.12))
        : plenumLocation === 'conditioned-soffit' || plenumLocation === 'attic'
          ? nonAtticSoffitSupY
          : round2(Math.min(-0.26, maxPlenumYFor(supplyHalfV) ?? -0.26))
    const isSoffitNonAttic = plenumLocation === 'conditioned-soffit' || plenumLocation === 'attic'
    let retPlenumY = zUseTrueAtticPlenum
      ? round2(Math.max(plenumY + 0.24, levelH + ceilingJoistClearM + retHalfV + 0.08))
      : zSys === 'rooftop-package'
        ? round2(Math.min(plenumY - 0.16, levelH - Math.max(0.34, retHalfV + 0.14)))
        : isSoffitNonAttic && levelH >= 2.85
          ? round2(Math.min(plenumY - 0.03, levelH - retHalfV - flatSoffitMarginM))
          : round2(Math.min(plenumY - 0.24, levelH - retHalfV - flatSoffitMarginM - 0.04))

    let zBestSupRoofY: number | undefined
    let zBestRetRoofY: number | undefined
    if (atticRoof) {
      // Sample a footprint-contained symmetric 5x5 grid across this zone (including off-center wings on
      // twin-gable / L / U roofs where the geometric centerline may be a low valley cricket).
      const zRidgeX = atticRoof.ridgeAlongX
        ? clampToSpan(zBounds.cx, zBounds.minX, zBounds.maxX)
        : clampToSpan(roofEnvelope.center, zBounds.minX, zBounds.maxX)
      const zRidgeZ = atticRoof.ridgeAlongX
        ? clampToSpan(roofEnvelope.center, zBounds.minZ, zBounds.maxZ)
        : clampToSpan(zBounds.cz, zBounds.minZ, zBounds.maxZ)
      let bestSupRoofY = minRoofYOverFootprint(atticRoof, zRidgeX, zRidgeZ, supplyHalfX, supplyHalfX)
      let bestRetRoofY = minRoofYOverFootprint(atticRoof, zRidgeX, zRidgeZ, retHalfX, retHalfX)
      for (const fx of [0.18, 0.34, 0.5, 0.66, 0.82]) {
        const sx = round2(zBounds.minX + (zBounds.maxX - zBounds.minX) * fx)
        for (const fz of [0.18, 0.34, 0.5, 0.66, 0.82]) {
          const sz = round2(zBounds.minZ + (zBounds.maxZ - zBounds.minZ) * fz)
          if (footprintContains && !footprintContains(sx, sz)) continue
          const sy = minRoofYOverFootprint(atticRoof, sx, sz, supplyHalfX, supplyHalfX)
          const ry = minRoofYOverFootprint(atticRoof, sx, sz, retHalfX, retHalfX)
          if (sy > bestSupRoofY) bestSupRoofY = sy
          if (ry > bestRetRoofY) bestRetRoofY = ry
        }
      }
      zBestSupRoofY = bestSupRoofY
      zBestRetRoofY = bestRetRoofY
      const ridgeSupCap = round2(bestSupRoofY - supplyHalfV - 0.14)
      const ridgeRetCap = round2(bestRetRoofY - retHalfV - 0.14)
      if (ridgeSupCap <= levelH + 0.05) {
        plenumY = round2(levelH - Math.max(0.18, supplyHalfV + 0.06))
      } else if (plenumY > ridgeSupCap) {
        plenumY = ridgeSupCap
      }
      if (ridgeRetCap <= levelH + 0.05) {
        retPlenumY = round2(levelH - Math.max(0.24, retHalfV + 0.08))
      } else if (retPlenumY > ridgeRetCap) {
        retPlenumY = ridgeRetCap
      }
    }

    // 1. Place Primary Mechanical Equipment (Indoor Air Handler/Furnace + Outdoor Condenser)
    const wetCoreRoom =
      zRooms.find((r) => r.category === 'kitchen') ??
      zRooms.find((r) => r.category === 'bathroom') ??
      zRooms.find((r) => r.category === 'hallway') ??
      null

    // Cross-trade synchronicity: align near existing plumbing water-heater/service core inside this wing
    const existingWh = zObstacles.find(
      (o) =>
        o.category === 'plumbing' &&
        /water.?heater|wh_|manifold|tank/i.test(`${o.label} ${o.nodeId}`) &&
        (zonePlans.length === 1 ||
          ((o.box.minX + o.box.maxX) / 2 >= zBounds.minX - 0.5 &&
            (o.box.minX + o.box.maxX) / 2 <= zBounds.maxX + 0.5 &&
            (o.box.minZ + o.box.maxZ) / 2 >= zBounds.minZ - 0.5 &&
            (o.box.minZ + o.box.maxZ) / 2 <= zBounds.maxZ + 0.5)),
    )
    const preferServicePt: readonly [number, number] = existingWh
      ? [(existingWh.box.minX + existingWh.box.maxX) / 2, (existingWh.box.minZ + existingWh.box.maxZ) / 2]
      : wetCoreRoom
        ? wetCoreRoom.centroid
        : [zone.preferredOutdoorSide === 'west' ? zBounds.minX + 0.8 : zBounds.maxX - 0.8, zBounds.cz]

    const floorLevelObstacles = zObstacles.filter((o) => o.box.minY < 1.85)
    const atticLevelObstacles = zObstacles.filter((o) => o.box.maxY >= atticPlatformY - 0.05)

    const dedicatedMechCandidates = zRooms
      .filter((r) => r.category === 'utility' || r.category === 'laundry' || r.category === 'garage')
      .sort((a, b) => {
        const rank = (r: (typeof zRooms)[number]) =>
          r.category === 'garage' ? 2 : r.areaSqft >= 28 ? 3 : 1
        const dr = rank(b) - rank(a)
        if (dr !== 0) return dr
        return b.areaSqft - a.areaSqft
      })

    const canMountInAttic =
      plenumLocation === 'attic' &&
      roofEnvelope.hasRoofAbove &&
      (zSys === 'split-heat-pump' || zSys === 'split-gas-furnace')

    let chosenDedicatedRoom: (typeof zRooms)[number] | null = null
    let chosenFloorSpot: [number, number] | null = null
    let bestFallbackDedicated: {
      room: (typeof zRooms)[number]
      spot: [number, number]
      riserClashes: number
      floorClear: number
    } | null = null

    const supplyPlenumMidOffset = 0.05 + 1.38 + supplyPlenumH / 2
    const ahuMinFloorClear = Math.max(0.72, supplyHalfX + 0.34)
    const floorAhuRoofConstraint =
      zUseTrueAtticPlenum && atticRoof
        ? {
            roof: atticRoof,
            requiredTopY: round2(plenumY + supplyHalfV + 0.165),
            footprintHalfW: Math.max(0.28, supplyHalfX),
            footprintHalfD: Math.max(0.28, supplyHalfX),
          }
        : undefined
    for (const candRoom of dedicatedMechCandidates) {
      const evalRes = findWallTuckedCornerSpot(
        candRoom,
        floorLevelObstacles,
        zBounds,
        0.48,
        Math.max(1.1, ahuMinFloorClear),
        preferServicePt,
        {
          y0: supplyPlenumMidOffset,
          y1: plenumY,
          clashSpan: supplyClashSpan,
          allObstacles: zObstacles,
          roofConstraint: floorAhuRoofConstraint,
        },
      )
      if (
        !bestFallbackDedicated ||
        evalRes.riserClashes < bestFallbackDedicated.riserClashes ||
        (evalRes.riserClashes === bestFallbackDedicated.riserClashes &&
          evalRes.floorClear > bestFallbackDedicated.floorClear)
      ) {
        bestFallbackDedicated = { room: candRoom, ...evalRes }
      }
      if (evalRes.riserClashes === 0 && evalRes.floorClear >= 0.72) {
        // Multi-wing cross-gable continuity guard: when a building is partitioned into >= 2 HVAC zones and a
        // candidate garage sub-gable is separated from this wing's conditioned centroid by an intersecting roof
        // valley (neither in-wing above-joist L-corridor clears the rafters for supply/return trunks, forcing this
        // wing's trunks to invade the sibling wing's attic spine), prefer horizontal attic mounting over the wing's
        // conditioned rooms when walkable/horizontal attic headroom exists (falling back to `bestFallbackDedicated`
        // automatically if `tryAtticMode` finds insufficient headroom).
        let valleyPinchedGarage = false
        if (
          zonePlans.length > 1 &&
          candRoom.category === 'garage' &&
          canMountInAttic &&
          zUseTrueAtticPlenum &&
          atticRoof &&
          !atticRoof.isFlatRoof &&
          Boolean(atticRoof.hasCrossGables)
        ) {
          const zCondOnly = zRooms.filter((r) => r.category !== 'garage' && r.category !== 'exterior')
          if (zCondOnly.length > 0) {
            const cCx = zCondOnly.reduce((s, r) => s + r.centroid[0], 0) / zCondOnly.length
            const cCz = zCondOnly.reduce((s, r) => s + r.centroid[1], 0) / zCondOnly.length
            const minJoistTopY =
              atticRoof.joistPlanes && atticRoof.joistPlanes.length > 0
                ? Math.min(...atticRoof.joistPlanes.map((jp) => jp.joistTopY))
                : levelH + ceilingJoistClearM
            const reqHalfV = Math.max(supplyHalfV, retHalfV)
            const reqHalfX = Math.max(supplyHalfX, retHalfX)
            const testY = round2(minJoistTopY + reqHalfV + 0.012)
            const sx = evalRes.spot[0]
            const sz = evalRes.spot[1]
            const legA: Vec3[] = [
              [sx, testY, sz],
              [cCx, testY, sz],
              [cCx, testY, cCz],
            ]
            const legB: Vec3[] = [
              [sx, testY, sz],
              [sx, testY, cCz],
              [cCx, testY, cCz],
            ]
            const aOk = pathClearOfRoof(legA, atticRoof, reqHalfV, 0.14, reqHalfX)
            const bOk = pathClearOfRoof(legB, atticRoof, reqHalfV, 0.14, reqHalfX)
            if (!aOk && !bOk) {
              valleyPinchedGarage = true
            }
          }
        }
        if (!valleyPinchedGarage) {
          chosenDedicatedRoom = candRoom
          chosenFloorSpot = evalRes.spot
          break
        }
      }
    }

    // Evaluate attic headroom under pitched roof (VIS-01 / 4-corner footprint clearance)
    const zRidgeSpanM = roofEnvelope.ridgeAlongX ? zBounds.maxX - zBounds.minX : zBounds.maxZ - zBounds.minZ
    const supplyPlenumHalfW = Math.max(0.35, (supplyTrunkSize.widthIn * INCHES_TO_METERS) / 2)
    const retPlenumHalfW = Math.max(0.35, (returnTrunkSize.widthIn * INCHES_TO_METERS) / 2)
    const vertAtticRequiredRoofY =
      atticPlatformY + 1.43 + Math.max(0.45, supplyPlenumH * 1.5) + 0.14
    const horizAtticRequiredRoofY = atticPlatformY + 0.52 + 0.14
    const horizPlenumRequiredRoofY =
      atticPlatformY + 0.05 + Math.max(0.45, Math.max(supplyPlenumH, retPlenumH) * 1.5) + 0.14
    let isAtticMountedAhu = !chosenDedicatedRoom && canMountInAttic
    let isHorizontalAtticAhu = false

    let clearX: number | null = null
    let clearZ: number | null = null

    if (isAtticMountedAhu) {
      const ridgeInset = Math.min(1.1, Math.max(0.45, zRidgeSpanM * 0.15))
      const ridgeBaseX = roofEnvelope.ridgeAlongX
        ? clampToSpan(preferServicePt[0], zBounds.minX + ridgeInset, zBounds.maxX - ridgeInset)
        : clampToSpan(roofEnvelope.center, zBounds.minX + 0.45, zBounds.maxX - 0.45)
      const ridgeBaseZ = roofEnvelope.ridgeAlongX
        ? clampToSpan(roofEnvelope.center, zBounds.minZ + 0.45, zBounds.maxZ - 0.45)
        : clampToSpan(preferServicePt[1], zBounds.minZ + ridgeInset, zBounds.maxZ - ridgeInset)

      const tryAtticMode = (
        requiredRoofY: number,
        topCheckY: number,
        gableInsetM = 0.45,
        footprintHalfW = supplyPlenumHalfW,
        footprintHalfD = 0.35,
      ): [number, number] | null => {
        const searchBounds =
          gableInsetM > 0.5 && zRidgeSpanM > gableInsetM * 2 + 0.3
            ? roofEnvelope.ridgeAlongX
              ? {
                  ...zBounds,
                  minX: round2(zBounds.minX + gableInsetM),
                  maxX: round2(zBounds.maxX - gableInsetM),
                }
              : {
                  ...zBounds,
                  minZ: round2(zBounds.minZ + gableInsetM),
                  maxZ: round2(zBounds.maxZ - gableInsetM),
                }
            : zBounds
        const baseSearchX = clampToSpan(ridgeBaseX, searchBounds.minX, searchBounds.maxX)
        const baseSearchZ = clampToSpan(ridgeBaseZ, searchBounds.minZ, searchBounds.maxZ)
        const res = findClearSpotForRiser({
          baseX: baseSearchX,
          baseZ: baseSearchZ,
          y0: atticPlatformY,
          y1: Math.max(plenumY, topCheckY),
          clashSpan: supplyClashSpan,
          obstacles: zObstacles,
          bounds: searchBounds,
          minFloorClearanceM: 0.95,
          floorObstacles: atticLevelObstacles,
          roofConstraint: atticRoof
            ? {
                roof: atticRoof,
                requiredTopY: requiredRoofY,
                preferRidgeWeight: 30,
                footprintHalfW,
                footprintHalfD,
              }
            : undefined,
        })
        if (
          res.foundValid &&
          (!footprintContains || footprintContains(res.spot[0], res.spot[1])) &&
          (!atticRoof ||
            (minRoofYOverFootprint(atticRoof, res.spot[0], res.spot[1], footprintHalfW, footprintHalfD) >= requiredRoofY &&
              (atticRoof.isFlatRoof ||
                !atticRoof.hasCrossGables ||
                minRafterBottomYOverFootprint(atticRoof, res.spot[0], res.spot[1], footprintHalfW, footprintHalfD) >=
                  requiredRoofY - 0.14)))
        ) {
          return res.spot
        }
        return null
      }

      const vertSpot = tryAtticMode(
        vertAtticRequiredRoofY,
        round2(atticPlatformY + supplyPlenumMidOffset),
        0.45,
        supplyPlenumHalfW,
        0.38,
      )
      if (vertSpot) {
        ;[clearX, clearZ] = vertSpot
        isHorizontalAtticAhu = false
      } else {
        const horizReqY = Math.max(horizAtticRequiredRoofY, horizPlenumRequiredRoofY)
        const maxPlenumHalfW = Math.max(supplyPlenumHalfW, retPlenumHalfW)
        const horizLongHalf = atticRoof?.hasCrossGables
          ? Math.max(1.38, 0.66 + maxPlenumHalfW * 2 + 0.08)
          : Math.max(1.05, 0.66 + maxPlenumHalfW)
        const horizFootprintHalfX = roofEnvelope.ridgeAlongX
          ? horizLongHalf
          : Math.max(0.36, supplyPlenumHalfW)
        const horizFootprintHalfZ = roofEnvelope.ridgeAlongX
          ? Math.max(0.36, supplyPlenumHalfW)
          : horizLongHalf
        const horizSpot =
          zRidgeSpanM >= 2.8
            ? tryAtticMode(
                horizReqY,
                round2(atticPlatformY + 0.52),
                1.2,
                horizFootprintHalfX,
                horizFootprintHalfZ,
              )
            : null
        if (horizSpot) {
          ;[clearX, clearZ] = horizSpot
          isHorizontalAtticAhu = true
        } else {
          isAtticMountedAhu = false
          isHorizontalAtticAhu = false
        }
      }
    }

    const mechRoom =
      chosenDedicatedRoom ??
      (!isAtticMountedAhu ? bestFallbackDedicated?.room : null) ??
      zRooms.find((r) => r.category === 'closet') ??
      zRooms.find((r) => r.category === 'hallway') ??
      wetCoreRoom ??
      zRooms[0] ??
      rooms[0]!

    if (clearX === null || clearZ === null) {
      if (zSys === 'mini-split-multizone') {
        // Seed outdoor condenser near the wing's conditioned mini-split head centroid to minimize lineset length
        const headRooms = zRooms.filter(
          (r) =>
            r.category !== 'exterior' &&
            r.category !== 'bathroom' &&
            r.category !== 'hallway' &&
            r.category !== 'utility' &&
            r.category !== 'closet' &&
            r.category !== 'garage',
        )
        const seedList = headRooms.length > 0 ? headRooms : zRooms
        clearX = round2(seedList.reduce((s, r) => s + r.centroid[0], 0) / Math.max(1, seedList.length))
        clearZ = round2(seedList.reduce((s, r) => s + r.centroid[1], 0) / Math.max(1, seedList.length))
      } else if (chosenFloorSpot) {
        ;[clearX, clearZ] = chosenFloorSpot
      } else if (bestFallbackDedicated) {
        ;[clearX, clearZ] = bestFallbackDedicated.spot
      } else {
        const fallbackRes = findWallTuckedCornerSpot(
          mechRoom,
          floorLevelObstacles,
          zBounds,
          0.48,
          1.1,
          preferServicePt,
          {
            y0: supplyPlenumMidOffset,
            y1: plenumY,
            clashSpan: supplyClashSpan,
            allObstacles: zObstacles,
            roofConstraint: floorAhuRoofConstraint,
          },
        )
        ;[clearX, clearZ] = fallbackRes.spot
      }
    }

    const indoorPos: Vec3 = [
      clampToSpan(clearX, zIndoorBounds.minX, zIndoorBounds.maxX),
      isAtticMountedAhu ? atticPlatformY : 0,
      clampToSpan(clearZ, zIndoorBounds.minZ, zIndoorBounds.maxZ),
    ]
    const indoorRoomLabel = isAtticMountedAhu ? 'Attic Mechanical Platform' : mechRoom.name
    const horizAlongX = roofEnvelope.ridgeAlongX
    const horizDischargeSign = horizAlongX
      ? zBounds.maxX - indoorPos[0] >= indoorPos[0] - zBounds.minX
        ? 1
        : -1
      : zBounds.maxZ - indoorPos[2] >= indoorPos[2] - zBounds.minZ
        ? 1
        : -1
    const indoorRotation = isHorizontalAtticAhu
      ? horizAlongX
        ? horizDischargeSign === 1
          ? 0
          : round2(Math.PI)
        : horizDischargeSign === 1
          ? round2(-Math.PI / 2)
          : round2(Math.PI / 2)
      : 0

    // Place outdoor condenser on an exterior wall outside the building footprint, maintaining
    // declarative IMC 304 / M1403 clearances (>= 2.4m from entry doors, >= 1.2m from windows &
    // fuel-gas/plumbing equipment, >= 1.5m from sibling zone condensers).
    const minDistToPlacedCondensers = (cx: number, cz: number): number => {
      let best = Infinity
      for (const [ox, oz] of placedOutdoorPositions) {
        const dist = Math.hypot(cx - ox, cz - oz)
        if (dist < best) best = dist
      }
      return best
    }
    const evaluateCondenserClearance = (
      cx: number,
      cz: number,
      plumbingDistM: number,
    ): { doorClear: boolean; plumbClear: boolean; sibClear: boolean; winClear: boolean } => {
      const doorDist = minDistToDoors(cx, cz)
      const winDist = minDistToWindows(cx, cz)
      const sibDist = minDistToPlacedCondensers(cx, cz)
      const doorClear = evaluatePlacementCandidate(
        [IMC_CONDENSER_DOOR_CLEARANCE_RULE],
        {
          kind: 'outdoor-condenser',
          role: 'outdoor-condenser',
          pos: [cx, gradeY, cz],
          nearFixtures: Number.isFinite(doorDist) ? [{ kind: 'door', horizontalDistM: doorDist }] : [],
        },
        'placement',
      ).legal
      const plumbClear = evaluatePlacementCandidate(
        [IMC_CONDENSER_WINDOW_PLUMBING_CLEARANCE_RULE],
        {
          kind: 'outdoor-condenser',
          role: 'outdoor-condenser',
          pos: [cx, gradeY, cz],
          nearFixtures: Number.isFinite(plumbingDistM)
            ? [{ kind: 'plumbing', horizontalDistM: plumbingDistM }]
            : [],
        },
        'placement',
      ).legal
      const winClear = evaluatePlacementCandidate(
        [IMC_CONDENSER_WINDOW_PLUMBING_CLEARANCE_RULE],
        {
          kind: 'outdoor-condenser',
          role: 'outdoor-condenser',
          pos: [cx, gradeY, cz],
          nearFixtures: Number.isFinite(winDist) ? [{ kind: 'window', horizontalDistM: winDist }] : [],
        },
        'placement',
      ).legal
      const sibClear = evaluatePlacementCandidate(
        [IMC_CONDENSER_SIBLING_CLEARANCE_RULE],
        {
          kind: 'outdoor-condenser',
          role: 'outdoor-condenser',
          pos: [cx, gradeY, cz],
          nearFixtures: Number.isFinite(sibDist)
            ? [{ kind: 'sibling-condenser', horizontalDistM: sibDist }]
            : [],
        },
        'placement',
      ).legal
      return { doorClear, plumbClear, sibClear, winClear }
    }

    let outdoorSide: OutdoorSide
    let outdoorX: number
    let outdoorZ: number
    let outdoorWallCoord: number

    if (isUpperStory) {
      const overlapMinZ = Math.max(zBounds.minZ, groundBounds.minZ)
      const overlapMaxZ = Math.min(zBounds.maxZ, groundBounds.maxZ)
      const spanMinZ = overlapMaxZ - overlapMinZ >= 0.8 ? overlapMinZ + 0.4 : Math.max(bounds.minZ, groundBounds.minZ) + 0.4
      const spanMaxZ = overlapMaxZ - overlapMinZ >= 0.8 ? overlapMaxZ - 0.4 : Math.min(bounds.maxZ, groundBounds.maxZ) - 0.4
      const overlapMinX = Math.max(zBounds.minX, groundBounds.minX)
      const overlapMaxX = Math.min(zBounds.maxX, groundBounds.maxX)
      const spanMinX = overlapMaxX - overlapMinX >= 0.8 ? overlapMinX + 0.4 : Math.max(bounds.minX, groundBounds.minX) + 0.4
      const spanMaxX = overlapMaxX - overlapMinX >= 0.8 ? overlapMaxX - 0.4 : Math.min(bounds.maxX, groundBounds.maxX) - 0.4

      const pickClearAlongAxis = (
        baseCoord: number,
        lo: number,
        hi: number,
        fixedCoord: number,
        axis: 'z' | 'x',
      ): { coord: number; doorClear: boolean; plumbClear: boolean; sibClear: boolean; winClear: boolean } => {
        const safeLo = Math.min(lo, hi)
        const safeHi = Math.max(lo, hi)
        const evalCand = (v: number) => {
          const cx = axis === 'z' ? fixedCoord : v
          const cz = axis === 'z' ? v : fixedCoord
          let minPlumbDist = Infinity
          for (const o of allExtPlumbingObstacles) {
            const ox = (o.box.minX + o.box.maxX) / 2
            const oz = (o.box.minZ + o.box.maxZ) / 2
            const d = Math.hypot(cx - ox, cz - oz)
            if (d < minPlumbDist) minPlumbDist = d
          }
          const { doorClear, plumbClear, sibClear, winClear } = evaluateCondenserClearance(cx, cz, minPlumbDist)
          const shiftPenalty = Math.abs(v - baseCoord) * 1.5
          const score =
            (doorClear ? 300 : -450) +
            (plumbClear ? 120 : -180) +
            (sibClear ? 150 : -250) +
            (winClear ? 12 : 0) -
            shiftPenalty
          return { coord: v, doorClear, plumbClear, sibClear, winClear, score }
        }
        const primary = clampToSpan(baseCoord, safeLo, safeHi)
        const candidates: number[] = [primary]
        for (const d of [1.6, -1.6, 2.4, -2.4, 3.2, -3.2, 4.4, -4.4]) {
          const cand = round2(primary + d)
          if (cand >= safeLo && cand <= safeHi && !candidates.some((e) => Math.abs(e - cand) < 0.15)) {
            candidates.push(cand)
          }
        }
        if (safeHi - safeLo >= 1.0) {
          for (const edge of [round2(safeLo), round2(safeHi)]) {
            if (!candidates.some((e) => Math.abs(e - edge) < 0.15)) candidates.push(edge)
          }
        }
        let best = evalCand(primary)
        for (let i = 1; i < candidates.length; i++) {
          const cur = evalCand(candidates[i]!)
          if (cur.score > best.score) best = cur
        }
        return best
      }

      const sideSpecs: Array<{
        side: OutdoorSide
        x: number
        z: number
        wallCoord: number
        alignedGap: number
        score: number
      }> = [
        (() => {
          const x = round2(unionBounds.minX - 0.95)
          const pick = pickClearAlongAxis(indoorPos[2], spanMinZ, spanMaxZ, x, 'z')
          const z = pick.coord
          const alignedGap = Math.abs(zBounds.minX - unionBounds.minX)
          const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
          const prefBonus = zone.preferredOutdoorSide === 'west' ? 45 : 0
          const doorBonus = pick.doorClear ? 180 : -350
          const plumbPenalty = pick.plumbClear ? 0 : -220
          const sibPenalty = pick.sibClear ? 0 : -250
          const winPenalty = pick.winClear ? 0 : -12
          return {
            side: 'west' as const,
            x,
            z,
            wallCoord: unionBounds.minX,
            alignedGap,
            score: (alignedGap <= 0.35 ? 100 : -alignedGap * 25) - dist * 3 + 2 + prefBonus + doorBonus + plumbPenalty + sibPenalty + winPenalty,
          }
        })(),
        (() => {
          const x = round2(unionBounds.maxX + 0.95)
          const pick = pickClearAlongAxis(indoorPos[2], spanMinZ, spanMaxZ, x, 'z')
          const z = pick.coord
          const alignedGap = Math.abs(zBounds.maxX - unionBounds.maxX)
          const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
          const prefBonus = zone.preferredOutdoorSide === 'east' ? 45 : 0
          const doorBonus = pick.doorClear ? 180 : -350
          const plumbPenalty = pick.plumbClear ? 0 : -220
          const sibPenalty = pick.sibClear ? 0 : -250
          const winPenalty = pick.winClear ? 0 : -12
          return {
            side: 'east' as const,
            x,
            z,
            wallCoord: unionBounds.maxX,
            alignedGap,
            score: (alignedGap <= 0.35 ? 100 : -alignedGap * 25) - dist * 3 + 2 + prefBonus + doorBonus + plumbPenalty + sibPenalty + winPenalty,
          }
        })(),
        (() => {
          const z = round2(unionBounds.minZ - 0.95)
          const pick = pickClearAlongAxis(indoorPos[0], spanMinX, spanMaxX, z, 'x')
          const x = pick.coord
          const alignedGap = Math.abs(zBounds.minZ - unionBounds.minZ)
          const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
          const prefBonus = zone.preferredOutdoorSide === 'north' ? 45 : 0
          const doorBonus = pick.doorClear ? 180 : -350
          const plumbPenalty = pick.plumbClear ? 0 : -220
          const sibPenalty = pick.sibClear ? 0 : -250
          const winPenalty = pick.winClear ? 0 : -12
          return {
            side: 'north' as const,
            x,
            z,
            wallCoord: unionBounds.minZ,
            alignedGap,
            score: (alignedGap <= 0.35 ? 100 : -alignedGap * 25) - dist * 3 + prefBonus + doorBonus + plumbPenalty + sibPenalty + winPenalty,
          }
        })(),
        (() => {
          const z = round2(unionBounds.maxZ + 0.95)
          const pick = pickClearAlongAxis(indoorPos[0], spanMinX, spanMaxX, z, 'x')
          const x = pick.coord
          const alignedGap = Math.abs(zBounds.maxZ - unionBounds.maxZ)
          const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
          const prefBonus = zone.preferredOutdoorSide === 'south' ? 45 : 0
          const doorBonus = pick.doorClear ? 180 : -350
          const plumbPenalty = pick.plumbClear ? 0 : -220
          const sibPenalty = pick.sibClear ? 0 : -250
          const winPenalty = pick.winClear ? 0 : -12
          return {
            side: 'south' as const,
            x,
            z,
            wallCoord: unionBounds.maxZ,
            alignedGap,
            score: (alignedGap <= 0.35 ? 100 : -alignedGap * 25) - dist * 3 + prefBonus + doorBonus + plumbPenalty + sibPenalty + winPenalty,
          }
        })(),
      ]
      sideSpecs.sort((a, b) => b.score - a.score)
      const chosenSide = sideSpecs[0]!
      outdoorSide = chosenSide.side
      outdoorX = chosenSide.x
      outdoorZ = chosenSide.z
      outdoorWallCoord = chosenSide.wallCoord
    } else {
      const pickGroundClear = (
        baseCoord: number,
        lo: number,
        hi: number,
        _wallCoord: number,
        fixedCoord: number,
        axis: 'z' | 'x',
      ): { coord: number; doorClear: boolean; plumbClear: boolean; sibClear: boolean; wallBacked: boolean } => {
        const safeLo = Math.min(lo, hi)
        const safeHi = Math.max(lo, hi)
        const wallInCoord = _wallCoord + (fixedCoord >= _wallCoord ? -0.25 : 0.25)
        // Strict (5 cm) footprint predicate: `footprintContains` carries a 0.45m wall-proximity tolerance that would
        // let a 0.88m condenser overhang a facade corner by up to ~0.34m.
        const strictWallContains = hasFootprintGeometry
          ? (x: number, z: number) => isPointInsideBuildingFootprint(x, z, walls, rawRooms, 0.05)
          : undefined
        const evalCand = (v: number) => {
          const cx = axis === 'z' ? fixedCoord : v
          const cz = axis === 'z' ? v : fixedCoord
          // The 0.88m-wide condenser (+0.45m wall-proximity tolerance of footprintContains) must be backed by building wall along its full width (never overhanging a
          // facade corner or floating off a stepped/L-shaped footprint where the wall ends).
          const wallBacked = strictWallContains
            ? axis === 'z'
              ? strictWallContains(wallInCoord, cz - 0.5) && strictWallContains(wallInCoord, cz + 0.5)
              : strictWallContains(cx - 0.5, wallInCoord) && strictWallContains(cx + 0.5, wallInCoord)
            : !footprintContains ||
              (axis === 'z'
                ? footprintContains(wallInCoord, cz - 0.9) && footprintContains(wallInCoord, cz + 0.9)
                : footprintContains(cx - 0.9, wallInCoord) && footprintContains(cx + 0.9, wallInCoord))
          let minPlumbDist = Infinity
          for (const o of allExtPlumbingObstacles) {
            const ox = (o.box.minX + o.box.maxX) / 2
            const oz = (o.box.minZ + o.box.maxZ) / 2
            const d = Math.hypot(cx - ox, cz - oz)
            if (d < minPlumbDist) minPlumbDist = d
          }
          const { doorClear, plumbClear, sibClear, winClear } = evaluateCondenserClearance(cx, cz, minPlumbDist)
          const elecClear = !allExtElecObstacles.some(
            (o) =>
              cx + 0.55 >= o.box.minX &&
              cx - 0.55 <= o.box.maxX &&
              cz + 0.55 >= o.box.minZ &&
              cz - 0.55 <= o.box.maxZ,
          )
          const fpClear = !footprintContains || !footprintContains(cx, cz)
          const shiftPenalty = Math.abs(v - baseCoord) * 1.5
          const score =
            (fpClear ? 200 : -600) +
            (wallBacked ? 180 : -550) +
            (elecClear ? 260 : -520) +
            (doorClear ? 300 : -450) +
            (plumbClear ? 120 : -180) +
            (sibClear ? 150 : -250) +
            (winClear ? 12 : 0) -
            shiftPenalty
          return { coord: v, doorClear, plumbClear, sibClear, elecClear, fpClear, wallBacked, score }
        }
        const primary = clampToSpan(baseCoord, safeLo, safeHi)
        const candidates: number[] = [primary]
        for (const d of [1.4, -1.4, 2.2, -2.2, 3.0, -3.0, 4.0, -4.0, 5.2, -5.2]) {
          const c = round2(primary + d)
          if (c >= safeLo && c <= safeHi && !candidates.some((e) => Math.abs(e - c) < 0.15)) {
            candidates.push(c)
          }
        }
        if (safeHi - safeLo >= 1.0) {
          for (const edge of [round2(safeLo), round2(safeHi)]) {
            if (!candidates.some((e) => Math.abs(e - edge) < 0.15)) candidates.push(edge)
          }
        }
        let best = evalCand(primary)
        for (let i = 1; i < candidates.length; i++) {
          const cur = evalCand(candidates[i]!)
          if (cur.score > best.score) best = cur
        }
        return best
      }

      const indoorInGarage = mechRoom?.category === 'garage'
      const defaultSingleSide: OutdoorSide =
        Math.abs(indoorPos[0] - zBounds.minX) < Math.abs(zBounds.maxX - indoorPos[0]) ? 'west' : 'east'
      const preferredSide: OutdoorSide = zone.preferredOutdoorSide ?? defaultSingleSide

      const groundSides: OutdoorSide[] = ['west', 'east', 'north', 'south']
      const groundSpecs = groundSides.map((side) => {
        if (side === 'west' || side === 'east') {
          const sign = side === 'west' ? -1 : 1
          const wingWall = side === 'west' ? zBounds.minX : zBounds.maxX
          const fullWall = side === 'west' ? bounds.minX : bounds.maxX
          const rawZ = clampToSpan(indoorPos[2], zBounds.minZ + 0.4, zBounds.maxZ - 0.4)
          const useWingWall =
            Math.abs(wingWall - fullWall) > 0.25 &&
            Boolean(footprintContains && !footprintContains(round2(wingWall + sign * 0.95), rawZ))
          const wallCoord = useWingWall ? wingWall : fullWall
          const x = round2(wallCoord + sign * 0.95)
          const picked = pickGroundClear(indoorPos[2], zBounds.minZ + 0.4, zBounds.maxZ - 0.4, wallCoord, x, 'z')
          const z = picked.coord
          const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
          const facadeHasDoor = wallEdgeHasEntryDoor(wallCoord, 'z', zBounds.minZ, zBounds.maxZ)
          const prefBonus = side === preferredSide ? 45 : 0
          const sideWallBonus = 12
          const wingEdgeBonus = Math.abs(wingWall - fullWall) <= 0.35 || useWingWall ? 20 : -30
          const garageCrossPenalty =
            !indoorInGarage && segmentCrossesPolygons2D(indoorPos[0], indoorPos[2], x, z, garagePolygons) ? -95 : 0
          const longLinesetPenalty = dist > 10 ? -55 : 0
          const score =
            (picked.doorClear ? 300 : -450) +
            (picked.sibClear ? 140 : -240) +
            (picked.plumbClear ? 80 : -120) +
            (picked.wallBacked ? 0 : -300) +
            (facadeHasDoor ? -35 : 0) +
            (minDistToWindows(x, z) < MIN_WIN_PLUMB_CLEARANCE_M ? -15 : 0) +
            prefBonus +
            sideWallBonus +
            wingEdgeBonus +
            garageCrossPenalty +
            longLinesetPenalty -
            dist * 3
          return { side, x, z, wallCoord, score }
        }
        const sign = side === 'north' ? -1 : 1
        const wingWall = side === 'north' ? zBounds.minZ : zBounds.maxZ
        const fullWall = side === 'north' ? bounds.minZ : bounds.maxZ
        const rawX = clampToSpan(indoorPos[0], zBounds.minX + 0.4, zBounds.maxX - 0.4)
        const useWingWall =
          Math.abs(wingWall - fullWall) > 0.25 &&
          Boolean(footprintContains && !footprintContains(rawX, round2(wingWall + sign * 0.95)))
        const wallCoord = useWingWall ? wingWall : fullWall
        const z = round2(wallCoord + sign * 0.95)
        const picked = pickGroundClear(indoorPos[0], zBounds.minX + 0.4, zBounds.maxX - 0.4, wallCoord, z, 'x')
        const x = picked.coord
        const dist = Math.hypot(x - indoorPos[0], z - indoorPos[2])
        const facadeHasDoor = wallEdgeHasEntryDoor(wallCoord, 'x', zBounds.minX, zBounds.maxX)
        const prefBonus = side === preferredSide ? 45 : 0
        const wingEdgeBonus = Math.abs(wingWall - fullWall) <= 0.35 || useWingWall ? 20 : -30
        const garageCrossPenalty =
          !indoorInGarage && segmentCrossesPolygons2D(indoorPos[0], indoorPos[2], x, z, garagePolygons) ? -95 : 0
        const longLinesetPenalty = dist > 10 ? -55 : 0
        const score =
          (picked.doorClear ? 300 : -450) +
          (picked.sibClear ? 140 : -240) +
          (picked.plumbClear ? 80 : -120) +
            (picked.wallBacked ? 0 : -300) +
          (facadeHasDoor ? -35 : 0) +
          (minDistToWindows(x, z) < MIN_WIN_PLUMB_CLEARANCE_M ? -15 : 0) +
          prefBonus +
          wingEdgeBonus +
          garageCrossPenalty +
          longLinesetPenalty -
          dist * 3
        return { side, x, z, wallCoord, score }
      })
      groundSpecs.sort((a, b) => b.score - a.score)
      const chosenGround = groundSpecs[0]!
      outdoorSide = chosenGround.side
      outdoorX = chosenGround.x
      outdoorZ = chosenGround.z
      outdoorWallCoord = chosenGround.wallCoord
    }

    // Adopt user-placed outdoor condenser SKU (e.g. Carrier CAR-24ACC636) only for ground-condenser systems
    // and only when positioned adjacent to this wing (never steal a sibling wing's condenser or consume in RTU mode).
    const acceptsSplitCondenser = zSys === 'split-heat-pump' || zSys === 'split-gas-furnace'
    const acceptsMiniSplitOutdoor = zSys === 'mini-split-multizone'
    const placedCondenser =
      !isUpperStory && (acceptsSplitCondenser || acceptsMiniSplitOutdoor)
        ? detectedFurnishingItems.find((it) => {
            if (adoptedFurnishingIds.has(it.sourceId) || it.role.role !== 'equipment') return false
            const ek = it.role.equipmentKind
            const kindMatches = acceptsSplitCondenser
              ? ek === 'heat-pump-condenser' || ek === 'ac-condenser'
              : ek === 'mini-split-outdoor'
            if (!kindMatches) return false
            if (footprintContains && footprintContains(it.position[0], it.position[2])) return false
            if (zonePlans.length > 1) {
              const distToWing = Math.hypot(
                Math.max(zBounds.minX - it.position[0], 0, it.position[0] - zBounds.maxX),
                Math.max(zBounds.minZ - it.position[2], 0, it.position[2] - zBounds.maxZ),
              )
              if (distToWing > 3.5) return false
            }
            return true
          })
        : undefined
    const resolveActualExteriorWallCoord = (
      side: OutdoorSide,
      alongCoord: number,
      refOuterCoord: number,
      fallbackCoord: number,
    ): number => {
      if (walls.length === 0) return fallbackCoord
      if (side === 'west' || side === 'east') {
        let bestX: number | null = null
        for (const w of walls) {
          if (Math.abs(w.uz) < 0.85) continue
          const zMin = Math.min(w.start[1], w.end[1])
          const zMax = Math.max(w.start[1], w.end[1])
          if (alongCoord < zMin - 0.35 || alongCoord > zMax + 0.35) continue
          const wx = (w.start[0] + w.end[0]) * 0.5
          const probeZ = clampToSpan(alongCoord, zMin + 0.05, zMax - 0.05)
          const probeX = side === 'west' ? wx - 0.45 : wx + 0.45
          if (hasFootprintGeometry && isPointStrictlyInsideBuilding(probeX, probeZ, walls, rawRooms)) continue
          if (side === 'west' && wx >= refOuterCoord - 0.3) {
            if (bestX === null || wx < bestX) bestX = wx
          } else if (side === 'east' && wx <= refOuterCoord + 0.3) {
            if (bestX === null || wx > bestX) bestX = wx
          }
        }
        return bestX !== null ? round2(bestX) : fallbackCoord
      }
      let bestZ: number | null = null
      for (const w of walls) {
        if (Math.abs(w.ux) < 0.85) continue
        const xMin = Math.min(w.start[0], w.end[0])
        const xMax = Math.max(w.start[0], w.end[0])
        if (alongCoord < xMin - 0.35 || alongCoord > xMax + 0.35) continue
        const wz = (w.start[1] + w.end[1]) * 0.5
        const probeX = clampToSpan(alongCoord, xMin + 0.05, xMax - 0.05)
        const probeZ = side === 'north' ? wz - 0.45 : wz + 0.45
        if (hasFootprintGeometry && isPointStrictlyInsideBuilding(probeX, probeZ, walls, rawRooms)) continue
        if (side === 'north' && wz >= refOuterCoord - 0.3) {
          if (bestZ === null || wz < bestZ) bestZ = wz
        } else if (side === 'south' && wz <= refOuterCoord + 0.3) {
          if (bestZ === null || wz > bestZ) bestZ = wz
        }
      }
      return bestZ !== null ? round2(bestZ) : fallbackCoord
    }

    if (placedCondenser) {
      adoptedFurnishingIds.add(placedCondenser.sourceId)
      outdoorX = placedCondenser.position[0]
      outdoorZ = placedCondenser.position[2]
      const dxW = Math.abs(outdoorX - zBounds.minX)
      const dxE = Math.abs(outdoorX - zBounds.maxX)
      const dzN = Math.abs(outdoorZ - zBounds.minZ)
      const dzS = Math.abs(outdoorZ - zBounds.maxZ)
      const minD = Math.min(dxW, dxE, dzN, dzS)
      outdoorSide = minD === dxW ? 'west' : minD === dxE ? 'east' : minD === dzN ? 'north' : 'south'
      const rawPlacedWallCoord =
        outdoorSide === 'west'
          ? zBounds.minX
          : outdoorSide === 'east'
            ? zBounds.maxX
            : outdoorSide === 'north'
              ? zBounds.minZ
              : zBounds.maxZ
      outdoorWallCoord = resolveActualExteriorWallCoord(
        outdoorSide,
        outdoorSide === 'west' || outdoorSide === 'east' ? outdoorZ : outdoorX,
        outdoorSide === 'west' || outdoorSide === 'east' ? outdoorX : outdoorZ,
        rawPlacedWallCoord,
      )
    } else {
      const prevWallCoord = outdoorWallCoord
      outdoorWallCoord = resolveActualExteriorWallCoord(
        outdoorSide,
        outdoorSide === 'west' || outdoorSide === 'east' ? outdoorZ : outdoorX,
        outdoorSide === 'west' || outdoorSide === 'east' ? outdoorX : outdoorZ,
        outdoorWallCoord,
      )
      if (Math.abs(outdoorWallCoord - prevWallCoord) > 0.02) {
        const candOutX =
          outdoorSide === 'west' || outdoorSide === 'east'
            ? round2(outdoorX + (outdoorWallCoord - prevWallCoord))
            : outdoorX
        const candOutZ =
          outdoorSide === 'north' || outdoorSide === 'south'
            ? round2(outdoorZ + (outdoorWallCoord - prevWallCoord))
            : outdoorZ
        let minPlumbDist = Number.POSITIVE_INFINITY
        for (const o of allExtPlumbingObstacles) {
          const ox = (o.box.minX + o.box.maxX) / 2
          const oz = (o.box.minZ + o.box.maxZ) / 2
          const d = Math.hypot(candOutX - ox, candOutZ - oz)
          if (d < minPlumbDist) minPlumbDist = d
        }
        const shiftedClear = evaluateCondenserClearance(candOutX, candOutZ, minPlumbDist)
        const shiftedElecClear = !allExtElecObstacles.some(
          (o) =>
            candOutX + 0.55 >= o.box.minX &&
            candOutX - 0.55 <= o.box.maxX &&
            candOutZ + 0.55 >= o.box.minZ &&
            candOutZ - 0.55 <= o.box.maxZ,
        )
        const shiftedFpClear = !footprintContains || !footprintContains(candOutX, candOutZ)
        if (
          shiftedClear.doorClear &&
          shiftedClear.plumbClear &&
          shiftedClear.sibClear &&
          shiftedClear.winClear &&
          shiftedElecClear &&
          shiftedFpClear
        ) {
          outdoorX = candOutX
          outdoorZ = candOutZ
        }
      }
    }

    const outdoorOnWest = outdoorSide === 'west'
    const outdoorOutDx = outdoorSide === 'west' ? -1 : outdoorSide === 'east' ? 1 : 0
    const outdoorOutDz = outdoorSide === 'north' ? -1 : outdoorSide === 'south' ? 1 : 0
    const outdoorRotation = placedCondenser
      ? placedCondenser.rotation
      : outdoorSide === 'east'
        ? 0
        : outdoorSide === 'west'
          ? round2(Math.PI)
          : outdoorSide === 'north'
            ? round2(Math.PI / 2)
            : round2(-Math.PI / 2)
    const outdoorPos: Vec3 = [outdoorX, gradeY, outdoorZ]

    const indoorKind: HvacEquipmentKind =
      zSys === 'split-gas-furnace'
        ? 'gas-furnace-96'
        : zSys === 'mini-split-multizone'
          ? 'mini-split-outdoor'
          : zSys === 'rooftop-package'
            ? 'rooftop-package-unit'
            : 'air-handler'

    const indoorId = nextEqId()
    let outdoorId = indoorId
    let rtuPos: Vec3 | null = null

    // Shared helper for header-free refrigerant lineset routing (both split systems and multi-zone mini-splits)
    const linesetMaxY = maxPlenumYFor(0.03)
    const linesetPlenumY = zUseTrueAtticPlenum
      ? round2(Math.min(levelH + ceilingJoistClearM + 0.06, linesetMaxY ?? levelH + ceilingJoistClearM + 0.06))
      : plenumLocation === 'attic' || plenumLocation === 'conditioned-soffit'
        ? round2(Math.min(levelH - 0.18, linesetMaxY ?? levelH - 0.18))
        : round2(Math.min(-0.18, linesetMaxY ?? -0.18))
    const wallEdgeX = outdoorOutDx !== 0 ? outdoorWallCoord : outdoorPos[0]
    const wallEdgeZ = outdoorOutDz !== 0 ? outdoorWallCoord : outdoorPos[2]
    const extPadRunY = isUpperStory ? round2(gradeY + 0.35) : round2(gradeY + 0.1)
    const linesetCondStubPt: Vec3 = [
      round2(outdoorPos[0] - outdoorOutDx * 0.35),
      extPadRunY,
      round2(outdoorPos[2] - outdoorOutDz * 0.35),
    ]
    const clampLinesetExitY = (wx: number, wz: number, desiredY: number): number => {
      const roofForLineset = atticRoof ?? overheadRoof
      let soffitExit = round2(Math.min(levelH - 0.18, desiredY))
      if (roofForLineset && !roofForLineset.isFlatRoof) {
        const overCap = minPenetrationRafterBottomY(roofForLineset, wx, wz, 0.036) - 0.075
        if (Number.isFinite(overCap)) {
          soffitExit = overCap >= 0.35 ? round2(Math.min(soffitExit, overCap)) : soffitExit
        }
      }
      if (!atticRoof) return soffitExit
      const cx = clampToSpan(wx, bounds.minX, bounds.maxX)
      const cz = clampToSpan(wz, bounds.minZ, bounds.maxZ)
      const wallCap = atticRoof.roofYAt(cx, cz) - 0.13
      const overCap = !atticRoof.isFlatRoof
        ? minPenetrationRafterBottomY(atticRoof, wx, wz, 0.036) - 0.075
        : wallCap
      const cap = Math.min(wallCap, overCap)
      if (cap <= levelH + 0.05) return soffitExit
      return snapExitOutsideJoistPlanes(wx, wz, round2(Math.min(desiredY, cap)), 0.036, cap)
    }
    const dedupPathPts = (pts: ReadonlyArray<Vec3>): Vec3[] => {
      const dedup: Vec3[] = []
      for (const p of pts) {
        const prev = dedup[dedup.length - 1]
        if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 0.01) {
          dedup.push(p)
        }
      }
      return dedup
    }
    const routeHeaderFreeLineset = (
      fromFaces: ReadonlyArray<Vec3>,
      reverseToOutdoorFirst = false,
    ): Vec3[] => {
      const roofForLinesetCheck = atticRoof ?? overheadRoof
      const buildCand = (fromFace: Vec3, exitAlong: number, rawExitY: number, wallStandoffM: number) => {
        const localWallCoord = resolveActualExteriorWallCoord(
          outdoorSide,
          exitAlong,
          outdoorOutDx !== 0 ? outdoorX : outdoorZ,
          outdoorWallCoord,
        )
        const localWallX = outdoorOutDx !== 0 ? localWallCoord : exitAlong
        const localWallZ = outdoorOutDz !== 0 ? localWallCoord : exitAlong
        const dropX = outdoorOutDx !== 0 ? round2(localWallX + outdoorOutDx * wallStandoffM) : round2(exitAlong)
        const dropZ = outdoorOutDz !== 0 ? round2(localWallZ + outdoorOutDz * wallStandoffM) : round2(exitAlong)
        const exitY = rawExitY <= 0.6 ? round2(rawExitY) : clampLinesetExitY(dropX, dropZ, rawExitY)
        const insidePt: Vec3 = [
          outdoorOutDx !== 0
            ? clampToSpan(localWallX - outdoorOutDx * 0.14, zIndoorBounds.minX, zIndoorBounds.maxX)
            : clampToSpan(exitAlong, zIndoorBounds.minX, zIndoorBounds.maxX),
          exitY,
          outdoorOutDz !== 0
            ? clampToSpan(localWallZ - outdoorOutDz * 0.14, zIndoorBounds.minZ, zIndoorBounds.maxZ)
            : clampToSpan(exitAlong, zIndoorBounds.minZ, zIndoorBounds.maxZ),
        ]
        const exitPt: Vec3 = [dropX, exitY, dropZ]
        const dropBottomPt: Vec3 = [dropX, extPadRunY, dropZ]
        const gradeCornerPt: Vec3 =
          outdoorOutDx !== 0
            ? [dropX, extPadRunY, outdoorPos[2]]
            : [outdoorPos[0], extPadRunY, dropZ]

        const innerRoute = routeHvacDuctRun({
          from: fromFace,
          to: insidePt,
          plenumY: linesetPlenumY,
          maxPlenumY: linesetMaxY,
          ductHalfSpanM: 0.036,
          allowDiagonalBranch: reverseToOutdoorFirst,
          obstacles: zObstacles,
          xzBounds: zIndoorBounds,
          roofEnvelope: atticRoof,
          footprintContains,
          interiorCorridorSpines: zSpines,
          cavityContext,
          plenumLocation,
        })
        const path = dedupPathPts([...innerRoute.path, exitPt, dropBottomPt, gradeCornerPt, linesetCondStubPt])
        const clashes = detectHvacClashes(path, zObstacles, 0.036)
        const roofOk =
          (!roofForLinesetCheck || pathClearOfRoof(path, roofForLinesetCheck, 0.036, 0.08, 0.036)) &&
          pathClearOfCeilingJoists(path, roofForLinesetCheck, 0.036, 0.036)
        const concealedOk =
          !zUseTrueAtticPlenum ||
          !atticRoof ||
          atticRoof.isFlatRoof ||
          pathClearOfOpenRoomHang(path, walls, levelH, { footprintContains })
        return { path, clashes, roofOk, concealedOk }
      }

      const baseAlong = outdoorOutDx !== 0 ? outdoorPos[2] : outdoorPos[0]
      const alongLo = outdoorOutDx !== 0 ? zWallMinZ : zWallMinX
      const alongHi = outdoorOutDx !== 0 ? zWallMaxZ : zWallMaxX
      const exitProbeX = outdoorOutDx !== 0 ? round2(wallEdgeX + outdoorOutDx * 0.16) : outdoorPos[0]
      const exitProbeZ = outdoorOutDz !== 0 ? round2(wallEdgeZ + outdoorOutDz * 0.16) : outdoorPos[2]
      const highExitY = clampLinesetExitY(exitProbeX, exitProbeZ, linesetPlenumY)
      const soffitExitY = clampLinesetExitY(exitProbeX, exitProbeZ, round2(Math.max(0.35, levelH - 0.18)))
      const exitElevations =
        isUpperStory || reverseToOutdoorFirst
          ? [highExitY, 0.1, soffitExitY]
          : [0.1, highExitY, soffitExitY]

      let best = buildCand(fromFaces[0]!, baseAlong, exitElevations[0]!, 0.16)
      const isBetter = (
        cand: { clashes: HvacObstacle[]; roofOk: boolean; concealedOk: boolean },
        cur: { clashes: HvacObstacle[]; roofOk: boolean; concealedOk: boolean },
      ) =>
        (!cur.roofOk && cand.roofOk) ||
        (cand.roofOk === cur.roofOk && cand.clashes.length < cur.clashes.length) ||
        (cand.roofOk === cur.roofOk &&
          cand.clashes.length === cur.clashes.length &&
          !cur.concealedOk &&
          cand.concealedOk)

      if (best.clashes.length > 0 || !best.roofOk || !best.concealedOk) {
        const alongCandidates: number[] = [baseAlong]
        const pushAlong = (v: number) => {
          const cv = clampToSpan(v, alongLo, alongHi)
          if (!alongCandidates.some((e) => Math.abs(e - cv) < 0.12)) alongCandidates.push(cv)
        }
        for (const obs of zObstacles) {
          if (
            obs.category !== 'structural' &&
            obs.category !== 'electrical-dedicated-space' &&
            obs.category !== 'electrical-working-space'
          ) {
            continue
          }
          const nearWall =
            outdoorOutDx !== 0
              ? obs.box.minX <= wallEdgeX + 0.45 && obs.box.maxX >= wallEdgeX - 0.45
              : obs.box.minZ <= wallEdgeZ + 0.45 && obs.box.maxZ >= wallEdgeZ - 0.45
          if (!nearWall) continue
          if (outdoorOutDx !== 0) {
            pushAlong(obs.box.minZ - 0.24)
            pushAlong(obs.box.maxZ + 0.24)
          } else {
            pushAlong(obs.box.minX - 0.24)
            pushAlong(obs.box.maxX + 0.24)
          }
        }
        for (const d of [0.85, -0.85, 1.65, -1.65, 2.6, -2.6, 3.8, -3.8]) {
          pushAlong(baseAlong + d)
        }

        const standoffs = best.clashes.length === 0 && best.roofOk ? [0.16] : [0.16, 0.28]
        const activeAlong = best.clashes.length === 0 && best.roofOk ? alongCandidates.slice(0, 4) : alongCandidates
        const maxFi = best.clashes.length === 0 && best.roofOk ? 1 : fromFaces.length
        outerLineset: for (const standoff of standoffs) {
          for (const along of activeAlong) {
            for (const ey of exitElevations) {
              for (let fi = 0; fi < maxFi; fi++) {
                if (standoff === 0.16 && along === baseAlong && ey === exitElevations[0] && fi === 0) continue
                const cand = buildCand(fromFaces[fi]!, along, ey, standoff)
                if (isBetter(cand, best)) {
                  best = cand
                  if (best.clashes.length === 0 && best.roofOk && best.concealedOk) break outerLineset
                }
                if (along !== baseAlong && fi >= 1) break
              }
            }
          }
        }
      }
      return reverseToOutdoorFirst ? [...best.path].reverse() : best.path
    }

    if (zSys === 'split-heat-pump' || zSys === 'split-gas-furnace') {
      const heatStripKw =
        zSys === 'split-heat-pump'
          ? zLoad.recommendedTons <= 2.5
            ? 5
            : zLoad.recommendedTons <= 3.5
              ? 10
              : zLoad.recommendedTons <= 5.0
                ? 15
                : 20
          : 0
      equipment.push({
        id: indoorId,
        name: `${zPrefix}${HVAC_EQUIPMENT_SPECS[indoorKind].label} (${zLoad.recommendedTons}-Ton)`,
        equipmentKind: indoorKind,
        position: indoorPos,
        rotation: indoorRotation,
        roomName: indoorRoomLabel,
        coolingTons: zLoad.recommendedTons,
        heatingBtuh: zEquipSpec.heatingOutputBtuh,
        gasBtuh: zEquipSpec.furnaceInputBtuh,
        airflowCfm: zLoad.designTotalCfm,
        seer2: zEquipSpec.minSeer2,
        hspf2: zSys === 'split-heat-pump' ? zEquipSpec.minHspf2 : 0,
        refrigerant,
        hasSecondaryDrainPan: true,
        hasFloatSwitch: true,
        hasDisconnectWithinSight: true,
        ...(isHorizontalAtticAhu ? { orientation: 'horizontal' as const, heightM: 0.52 } : {}),
        electricalDemand: getHvacEquipmentElectricalDemand({
          kind: indoorKind,
          coolingTons: zLoad.recommendedTons,
          heatStripKw,
          occupancy,
        }),
      })

      const outdoorKind: HvacEquipmentKind =
        zSys === 'split-gas-furnace' ? 'ac-condenser' : 'heat-pump-condenser'
      outdoorId = nextEqId()
      equipment.push({
        id: outdoorId,
        name: placedCondenser
          ? `${zPrefix}${placedCondenser.role.label}${placedCondenser.role.sku ? ` [${placedCondenser.role.sku}]` : ''} (${zLoad.recommendedTons}-Ton)`
          : `${zPrefix}${HVAC_EQUIPMENT_SPECS[outdoorKind].label} (${zLoad.recommendedTons}-Ton, ${zEquipSpec.minSeer2} SEER2)`,
        equipmentKind: outdoorKind,
        position: outdoorPos,
        rotation: outdoorRotation,
        roomName: 'Exterior Pad',
        coolingTons: zLoad.recommendedTons,
        heatingBtuh: zSys === 'split-heat-pump' ? zEquipSpec.heatingOutputBtuh : 0,
        gasBtuh: 0,
        airflowCfm: 0,
        seer2: zEquipSpec.minSeer2,
        hspf2: zSys === 'split-heat-pump' ? zEquipSpec.minHspf2 : 0,
        refrigerant,
        hasSecondaryDrainPan: false,
        hasFloatSwitch: false,
        hasDisconnectWithinSight: true,
        electricalDemand: getHvacEquipmentElectricalDemand({
          kind: outdoorKind,
          coolingTons: zLoad.recommendedTons,
          occupancy,
        }),
        ...(placedCondenser
          ? {
              furnishingSourceId: placedCondenser.sourceId,
              catalogSku: placedCondenser.role.sku,
              roughInOnly: true,
            }
          : {}),
      })
      placedOutdoorPositions.push([outdoorPos[0], outdoorPos[2]])

      // Insulated Copper Refrigerant Lineset (Indoor Coil -> Outdoor Condenser)
      const outDir =
        outdoorOutDx !== 0
          ? outdoorOutDx
          : Math.abs(indoorPos[0] - zBounds.minX) < Math.abs(zBounds.maxX - indoorPos[0])
            ? -1
            : 1
      const coilTakeoffY = isHorizontalAtticAhu ? round2(indoorPos[1] + 0.28) : round2(indoorPos[1] + 0.95)
      const coilHighY = isHorizontalAtticAhu ? round2(indoorPos[1] + 0.4) : round2(indoorPos[1] + 1.25)
      const linesetFaces: ReadonlyArray<Vec3> = [
        [round2(indoorPos[0] + outDir * 0.22), coilTakeoffY, indoorPos[2]],
        [indoorPos[0], coilTakeoffY, round2(indoorPos[2] + 0.24)],
        [indoorPos[0], coilTakeoffY, round2(indoorPos[2] - 0.24)],
        [round2(indoorPos[0] - outDir * 0.22), coilTakeoffY, indoorPos[2]],
        [round2(indoorPos[0] + outDir * 0.22), coilHighY, indoorPos[2]],
      ]
      const linesetPath = routeHeaderFreeLineset(linesetFaces, false)
      ductRuns.push({
        id: nextDuctId(),
        name: `${zPrefix}Refrigerant Lineset (${zEquipSpec.liquidLineIn} / ${zEquipSpec.suctionLineIn} ${refrigerant})`,
        system: 'refrigerant-lineset',
        shape: 'round',
        material: 'insulated-copper',
        width: 2,
        height: 2,
        diameter: 2,
        path: linesetPath,
        airflowCfm: 0,
        velocityFpm: 0,
        frictionRateInWgPer100Ft: 0,
        insulationR: 4,
        sourceNodeId: indoorId,
        targetNodeId: outdoorId,
        showFramingClearances: true,
      })

      // Sloped 3/4" PVC Condensate Drain (IMC 307.2)
      // Prioritize real exterior walls on this wing so condensate never crosses a courtyard or sibling wing.
      const condY = round2(
        isAtticMountedAhu
          ? hasExplicitJoistPlanes
            ? Math.max(indoorPos[1] + 0.08, maxExplicitJoistTopY + 0.16)
            : indoorPos[1] + 0.08
          : indoorPos[1] + 0.95,
      )
      const snapCondBayPt = (fx: number, fz: number): Vec3 => {
        if (isAtticMountedAhu && levelJoistGrid) {
          const snapped = snapRiserToJoistBay([fx, fz], 0.06, levelJoistGrid)
          if (snapped.fitsInBay) return [round2(snapped.positionXZ[0]), condY, round2(snapped.positionXZ[1])]
        }
        return [fx, condY, fz]
      }
      const condFaces: ReadonlyArray<Vec3> = [
        snapCondBayPt(round2(indoorPos[0] + outDir * 0.25), round2(indoorPos[2] + 0.1)),
        snapCondBayPt(indoorPos[0], round2(indoorPos[2] + 0.28)),
        snapCondBayPt(indoorPos[0], round2(indoorPos[2] - 0.28)),
        snapCondBayPt(round2(indoorPos[0] - outDir * 0.25), round2(indoorPos[2] + 0.1)),
      ]
      const primaryExtX = round2(outdoorOnWest ? zBounds.minX - 0.15 : zBounds.maxX + 0.15)
      const oppExtX = round2(outdoorOnWest ? zBounds.maxX + 0.15 : zBounds.minX - 0.15)
      const rawCondTargets: Vec3[] = []
      const pushCondTarget = (tx: number, tz: number) => {
        const pt: Vec3 = [round2(tx), 0.05, round2(tz)]
        if (!rawCondTargets.some((e) => Math.abs(e[0] - pt[0]) < 0.05 && Math.abs(e[2] - pt[2]) < 0.05)) {
          rawCondTargets.push(pt)
        }
      }
      if (zonePlans.length > 1 && walls.length > 0) {
        const wingWallSnaps = findNearestExteriorWallPoints({
          origin: [indoorPos[0], indoorPos[2]],
          walls,
          rooms: rawRooms,
          outwardOffsetM: 0.15,
          cornerInsetM: 0.35,
          extraOffsetsM: [1.2, -1.2],
        })
        for (const snap of wingWallSnaps.slice(0, 6)) {
          if (
            snap.point[0] >= zBounds.minX - 0.5 &&
            snap.point[0] <= zBounds.maxX + 0.5 &&
            snap.point[1] >= zBounds.minZ - 0.5 &&
            snap.point[1] <= zBounds.maxZ + 0.5
          ) {
            pushCondTarget(snap.point[0], snap.point[1])
          }
        }
      }
      const addSideWallCond = (wx: number) => {
        pushCondTarget(wx, clampToSpan(indoorPos[2] + 0.4, zWallMinZ, zWallMaxZ))
        for (const dz of [-1.2, 1.8, -2.6, 3.4]) {
          const cz = round2(indoorPos[2] + dz)
          if (cz >= zWallMinZ && cz <= zWallMaxZ) pushCondTarget(wx, cz)
        }
      }
      const addNorthSouthCond = () => {
        const clampedX = clampToSpan(indoorPos[0], zWallMinX, zWallMaxX)
        pushCondTarget(clampedX, round2(zBounds.minZ - 0.15))
        pushCondTarget(clampedX, round2(zBounds.maxZ + 0.15))
      }
      // Prioritize exiting through the SAME exterior wall as the outdoor condenser pad
      // (avoids routing condensate drains across attached garages or distant wings).
      if (!isAtticMountedAhu) {
        const nearCondX = clampToSpan(outdoorPos[0] - 0.35, zWallMinX, zWallMaxX)
        const nearCondZ = clampToSpan(outdoorPos[2] - 0.35, zWallMinZ, zWallMaxZ)
        if (outdoorPos[2] > zBounds.maxZ) {
          pushCondTarget(nearCondX, round2(zBounds.maxZ + 0.15))
          pushCondTarget(clampToSpan(indoorPos[0], zWallMinX, zWallMaxX), round2(zBounds.maxZ + 0.15))
        } else if (outdoorPos[2] < zBounds.minZ) {
          pushCondTarget(nearCondX, round2(zBounds.minZ - 0.15))
          pushCondTarget(clampToSpan(indoorPos[0], zWallMinX, zWallMaxX), round2(zBounds.minZ - 0.15))
        } else if (outdoorPos[0] < zBounds.minX) {
          pushCondTarget(round2(zBounds.minX - 0.15), nearCondZ)
        } else if (outdoorPos[0] > zBounds.maxX) {
          pushCondTarget(round2(zBounds.maxX + 0.15), nearCondZ)
        }
      }
      if (isAtticMountedAhu && atticRoof && !atticRoof.ridgeAlongX) {
        addNorthSouthCond()
        addSideWallCond(primaryExtX)
        pushCondTarget(oppExtX, clampToSpan(indoorPos[2] + 0.4, zWallMinZ, zWallMaxZ))
      } else {
        addSideWallCond(primaryExtX)
        addNorthSouthCond()
        pushCondTarget(oppExtX, clampToSpan(indoorPos[2] + 0.4, zWallMinZ, zWallMaxZ))
      }
      const condExitTargets: ReadonlyArray<Vec3> = rawCondTargets
      const condRoofCheck = atticRoof ?? overheadRoof
      const condPorchPolys = rawRooms.filter((r) => r.category === 'exterior').map((r) => r.polygon)
      const scoreCondRoute = (r: ReturnType<typeof routeCondensateDrain>): number => {
        const hitsGarage =
          garagePolygons.length > 0 && pathCrossesAnyPolygon2D(r.path, garagePolygons, 0.25, levelH + 0.05)
        const hitsJoists = !pathClearOfCeilingJoists(r.path, condRoofCheck, 0.02, 0.02)
        const hitsRoof = Boolean(condRoofCheck && !pathClearOfRoof(r.path, condRoofCheck, 0.02, 0.06, 0.02))
        const hitsOpenRoomHang = Boolean(
          walls.length > 0 && !pathClearOfOpenRoomHang(r.path, walls, levelH, { footprintContains }),
        )
        const lastPt = r.path[r.path.length - 1]
        const intoPorch = Boolean(
          lastPt && condPorchPolys.some((poly) => pointInPolygon2D(lastPt[0], lastPt[2], poly)),
        )
        let len = 0
        for (let i = 1; i < r.path.length; i++) {
          const a = r.path[i - 1]!
          const b = r.path[i]!
          len += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
        }
        return (
          (hitsGarage ? 10000 : 0) +
          (hitsRoof ? 3000 : 0) +
          (hitsJoists ? 3000 : 0) +
          (hitsOpenRoomHang ? 2200 : 0) +
          (intoPorch ? 350 : 0) +
          r.clashes.length * 500 +
          len
        )
      }
      let condRoute = routeCondensateDrain({
        from: condFaces[0]!,
        to: condExitTargets[0]!,
        obstacles: zObstacles,
        roofEnvelope: condRoofCheck,
        cavityContext,
      })
      let bestCondCost = scoreCondRoute(condRoute)
      if (bestCondCost >= 350) {
        outerCond: for (let cfi = 0; cfi < condFaces.length; cfi++) {
          for (let cti = 0; cti < condExitTargets.length; cti++) {
            if (cfi === 0 && cti === 0) continue
            const cand = routeCondensateDrain({
              from: condFaces[cfi]!,
              to: condExitTargets[cti]!,
              obstacles: zObstacles,
              roofEnvelope: condRoofCheck,
              cavityContext,
            })
            const candCost = scoreCondRoute(cand)
            if (candCost < bestCondCost) {
              condRoute = cand
              bestCondCost = candCost
              if (bestCondCost < 350) break outerCond
            }
          }
        }
      }
      ductRuns.push({
        id: nextDuctId(),
        name: `${zPrefix}3/4" PVC Condensate Drain (IMC 307.2)`,
        system: 'condensate-drain',
        shape: 'round',
        material: 'pvc-condensate',
        width: 0.75,
        height: 0.75,
        diameter: 0.75,
        path: condRoute.path,
        airflowCfm: 0,
        velocityFpm: 0,
        frictionRateInWgPer100Ft: 0,
        insulationR: 0,
        sourceNodeId: indoorId,
        showFramingClearances: true,
      })
    } else if (zSys === 'rooftop-package') {
      // Anchor RTU strictly on top of the flat roof deck (clearing any structural flat-roof joist band, VIS-V3-10)
      // and ensure concave L/U commercial buildings place the RTU over an actual roofed wing.
      const overheadRoofBeamTopY = zObstacles.reduce((maxY, o) => {
        if (o.category === 'structural' && o.box.minY >= levelH - 0.08 && o.box.maxY > levelH + 0.05 && o.box.maxY <= levelH + 0.7) {
          return Math.max(maxY, o.box.maxY)
        }
        return maxY
      }, 0)
      const hasRoofJoistDeck = framingCtx.framingPresent || overheadRoofBeamTopY > levelH + 0.05
      const rtuBaseY = hasRoofJoistDeck
        ? round2(
            Math.max(
              levelH + 0.3,
              overheadRoofBeamTopY > 0 ? overheadRoofBeamTopY + 0.02 : 0,
              framingCtx.framingPresent ? levelH + framingCtx.joistDepthIn * INCHES_TO_METERS + 0.02 : 0,
            ),
          )
        : round2(levelH + 0.03)

      let rtuSeedX = zBounds.cx
      let rtuSeedZ = zBounds.cz
      if (footprintContains && !footprintContains(rtuSeedX, rtuSeedZ)) {
        const largestRoom = zRooms
          .filter((r) => r.category !== 'exterior')
          .sort((a, b) => b.areaSqm - a.areaSqm)[0]
        if (largestRoom) {
          rtuSeedX = largestRoom.centroid[0]
          rtuSeedZ = largestRoom.centroid[1]
        }
      }
      const [rtuX, rtuZ] = findClearMechanicalSpot(rtuSeedX, rtuSeedZ, zObstacles, zBounds, 0.75)
      rtuPos = [
        clampToSpan(rtuX, zIndoorBounds.minX, zIndoorBounds.maxX),
        rtuBaseY,
        clampToSpan(rtuZ, zIndoorBounds.minZ, zIndoorBounds.maxZ),
      ]
      equipment.push({
        id: indoorId,
        name: `${zPrefix}Packaged RTU (${zLoad.recommendedTons}-Ton)`,
        equipmentKind: 'rooftop-package-unit',
        position: rtuPos,
        rotation: 0,
        roomName: 'Roof Curb',
        coolingTons: zLoad.recommendedTons,
        heatingBtuh: zEquipSpec.heatingOutputBtuh,
        gasBtuh: 0,
        airflowCfm: zLoad.designTotalCfm,
        seer2: zEquipSpec.minSeer2,
        hspf2: zEquipSpec.minHspf2,
        refrigerant,
        hasSecondaryDrainPan: true,
        hasFloatSwitch: true,
        hasDisconnectWithinSight: true,
        electricalDemand: getHvacEquipmentElectricalDemand({
          kind: 'rooftop-package-unit',
          coolingTons: zLoad.recommendedTons,
          occupancy,
        }),
      })

      // Sloped 3/4" PVC RTU Condensate Drain routed ON TOP of the flat roof deck (VIS-V3-10 / VIS-04)
      const rtuCondSlopeInPerFt = 0.15
      const rtuCondSlopeRatio = rtuCondSlopeInPerFt / 12
      const scupperInsetX = zBounds.maxX - zBounds.minX > 0.7 ? 0.25 : 0.15
      const scupperInsetZ = zBounds.maxZ - zBounds.minZ > 0.7 ? 0.25 : 0.15
      const rtuCondStartX = clampToSpan(rtuPos[0] + 0.45, zIndoorBounds.minX, zIndoorBounds.maxX)
      const rtuCondStartZ = rtuPos[2]

      const candidateScuppersXZ: Array<readonly [number, number]> = []
      const pushScupperXZ = (tx: number, tz: number) => {
        const cx = clampToSpan(tx, zBounds.minX + scupperInsetX, zBounds.maxX - scupperInsetX)
        const cz = clampToSpan(tz, zBounds.minZ + scupperInsetZ, zBounds.maxZ - scupperInsetZ)
        if (footprintContains && !footprintContains(cx, cz)) return
        if (!candidateScuppersXZ.some((e) => Math.abs(e[0] - cx) < 0.08 && Math.abs(e[1] - cz) < 0.08)) {
          candidateScuppersXZ.push([cx, cz])
        }
      }
      if (walls.length > 0) {
        const extSnaps = findNearestExteriorWallPoints({
          origin: [rtuCondStartX, rtuCondStartZ],
          walls,
          rooms: rawRooms,
          outwardOffsetM: 0.08,
          cornerInsetM: 0.35,
          extraOffsetsM: [],
        })
        for (const snap of extSnaps.slice(0, 4)) {
          pushScupperXZ(snap.interiorBack[0], snap.interiorBack[1])
        }
      }
      const aabbEdgeScuppers: Array<readonly [number, number]> = [
        [zBounds.maxX - scupperInsetX, rtuPos[2]],
        [zBounds.minX + scupperInsetX, rtuPos[2]],
        [rtuPos[0], zBounds.minZ + scupperInsetZ],
        [rtuPos[0], zBounds.maxZ - scupperInsetZ],
      ]
      aabbEdgeScuppers.sort(
        (a, b) =>
          Math.hypot(a[0] - rtuCondStartX, a[1] - rtuCondStartZ) -
          Math.hypot(b[0] - rtuCondStartX, b[1] - rtuCondStartZ),
      )
      for (const [ex, ez] of aabbEdgeScuppers) pushScupperXZ(ex, ez)
      if (wetCoreRoom) pushScupperXZ(wetCoreRoom.centroid[0], wetCoreRoom.centroid[1])
      if (candidateScuppersXZ.length === 0) {
        candidateScuppersXZ.push([
          clampToSpan(zBounds.maxX - scupperInsetX, zIndoorBounds.minX, zIndoorBounds.maxX),
          rtuPos[2],
        ])
      }

      const nearestTargetXZ = candidateScuppersXZ[0]!
      const nearestRunM = Math.abs(nearestTargetXZ[0] - rtuCondStartX) + Math.abs(nearestTargetXZ[1] - rtuCondStartZ)
      const desiredStartOffset = Math.max(0.04, Math.min(0.22, nearestRunM * rtuCondSlopeRatio + 0.015))
      const rtuCondStartY = round2(rtuBaseY + desiredStartOffset)
      const rtuCondFrom: Vec3 = [rtuCondStartX, rtuCondStartY, rtuCondStartZ]

      const rtuCondTargetList: Vec3[] = candidateScuppersXZ.map(([cx, cz]) => {
        const runM = Math.abs(cx - rtuCondFrom[0]) + Math.abs(cz - rtuCondFrom[2])
        const targetY = round2(Math.max(rtuBaseY + 0.01, rtuCondFrom[1] - Math.max(0.03, runM * rtuCondSlopeRatio)))
        return [cx, targetY, cz]
      })

      let rtuCondRoute = routeCondensateDrain({
        from: rtuCondFrom,
        to: rtuCondTargetList[0]!,
        obstacles: zObstacles,
        xzBounds: zIndoorBounds,
        slopeInPerFt: rtuCondSlopeInPerFt,
        footprintContains,
        cavityContext,
      })
      if (rtuCondRoute.clashes.length > 0) {
        for (let ti = 1; ti < rtuCondTargetList.length; ti++) {
          const cand = routeCondensateDrain({
            from: rtuCondFrom,
            to: rtuCondTargetList[ti]!,
            obstacles: zObstacles,
            xzBounds: zIndoorBounds,
            slopeInPerFt: rtuCondSlopeInPerFt,
            footprintContains,
            cavityContext,
          })
          if (cand.clashes.length < rtuCondRoute.clashes.length) {
            rtuCondRoute = cand
            if (cand.clashes.length === 0) break
          }
        }
      }
      ductRuns.push({
        id: nextDuctId(),
        name: `${zPrefix}3/4" PVC RTU Condensate Drain (IMC 307.2)`,
        system: 'condensate-drain',
        shape: 'round',
        material: 'pvc-condensate',
        width: 0.75,
        height: 0.75,
        diameter: 0.75,
        path: rtuCondRoute.path,
        airflowCfm: 0,
        velocityFpm: 0,
        frictionRateInWgPer100Ft: 0,
        insulationR: 0,
        sourceNodeId: indoorId,
        showFramingClearances: true,
      })
    } else {
      // Ductless multi-zone mini-split outdoor condenser (standalone, dual-wing, or hybrid secondary wing)
      equipment.push({
        id: indoorId,
        name: `${zPrefix}Multi-Zone Mini-Split Outdoor (${zLoad.recommendedTons}-Ton)`,
        equipmentKind: 'mini-split-outdoor',
        position: outdoorPos,
        rotation: outdoorRotation,
        roomName: 'Exterior Pad',
        coolingTons: zLoad.recommendedTons,
        heatingBtuh: zEquipSpec.heatingOutputBtuh,
        gasBtuh: 0,
        airflowCfm: 0,
        seer2: Math.max(18, zEquipSpec.minSeer2),
        hspf2: Math.max(9.5, zEquipSpec.minHspf2),
        refrigerant,
        hasSecondaryDrainPan: false,
        hasFloatSwitch: false,
        hasDisconnectWithinSight: true,
        electricalDemand: getHvacEquipmentElectricalDemand({
          kind: 'mini-split-outdoor',
          coolingTons: zLoad.recommendedTons,
          occupancy,
        }),
        ...(placedCondenser
          ? {
              furnishingSourceId: placedCondenser.sourceId,
              catalogSku: placedCondenser.role.sku,
              roughInOnly: true,
            }
          : {}),
      })
      placedOutdoorPositions.push([outdoorPos[0], outdoorPos[2]])
    }

    // 2. Ducted Supply/Return Plenums, Main Trunks, Branches, & Terminals (or Mini-Split Wall Heads)
    const conditionedRooms = zLoad.rooms
      .map((rr) => ({
        loadRow: rr,
        room: zRooms.find((r) => r.id === rr.roomId)!,
      }))
      .filter((entry) => Boolean(entry.room))

    if (zSys === 'mini-split-multizone') {
      const eligibleHeads = conditionedRooms.filter(
        ({ room }) =>
          room.category !== 'bathroom' &&
          room.category !== 'hallway' &&
          room.category !== 'utility' &&
          room.category !== 'closet',
      )
      const headEntries =
        eligibleHeads.length > 0
          ? eligibleHeads
          : conditionedRooms.length > 0
            ? [conditionedRooms[0]!]
            : []

      let primaryHeadForCondensate: { id: string; pos: Vec3; room: RoomPolygon2D; cfm: number } | null = null
      for (const { loadRow, room } of headEntries) {
        const headId = nextTermId()
        const headSpotRes = findClearSpotForRiser({
          baseX: room.centroid[0],
          baseZ: room.centroid[1],
          y0: round2(Math.min(levelH - 0.35, 2.15)),
          y1: linesetPlenumY,
          clashSpan: 0.08,
          obstacles: zObstacles,
          bounds: zBounds,
          minFloorClearanceM: 0.42,
          insidePolygon: room.polygon,
        })
        const [headX, headZ] = headSpotRes.spot
        const headPos: Vec3 = [
          clampToSpan(headX, zIndoorBounds.minX, zIndoorBounds.maxX),
          round2(Math.min(levelH - 0.35, 2.15)),
          clampToSpan(headZ, zIndoorBounds.minZ, zIndoorBounds.maxZ),
        ]
        terminals.push({
          id: headId,
          name: `${zPrefix}${room.name} Mini-Split Head (${loadRow.designCfm} CFM)`,
          terminalKind: 'mini-split-wall-head',
          position: headPos,
          rotation: 0,
          roomName: room.name,
          designCfm: loadRow.designCfm,
          neckSizeIn: 0,
          throwFt: 18,
        })
        if (!primaryHeadForCondensate || loadRow.designCfm > primaryHeadForCondensate.cfm) {
          primaryHeadForCondensate = { id: headId, pos: headPos, room, cfm: loadRow.designCfm }
        }
        const msLinePath = routeHeaderFreeLineset([headPos], true)
        ductRuns.push({
          id: nextDuctId(),
          name: `${zPrefix}Mini-Split Lineset (${room.name})`,
          system: 'refrigerant-lineset',
          shape: 'round',
          material: 'insulated-copper',
          width: 2,
          height: 2,
          diameter: 2,
          path: msLinePath,
          airflowCfm: 0,
          velocityFpm: 0,
          frictionRateInWgPer100Ft: 0,
          insulationR: 4,
          sourceNodeId: indoorId,
          targetNodeId: headId,
          showFramingClearances: true,
        })
      }

      // In hybrid or dual-wing mini-split zones, route a gravity-sloped 3/4" PVC condensate drain from the
      // primary indoor head to the wing's exterior wall (IMC 307.2) with verified clash-free downward pitch.
      if (zonePlans.length > 1 && primaryHeadForCondensate) {
        const mhFrom: Vec3 = [
          primaryHeadForCondensate.pos[0],
          round2(Math.max(0.6, primaryHeadForCondensate.pos[1] - 0.12)),
          primaryHeadForCondensate.pos[2],
        ]
        const mhTargets: Vec3[] = []
        const pushMhTarget = (tx: number, tz: number) => {
          const pt: Vec3 = [round2(tx), 0.05, round2(tz)]
          if (!mhTargets.some((e) => Math.abs(e[0] - pt[0]) < 0.08 && Math.abs(e[2] - pt[2]) < 0.08)) {
            mhTargets.push(pt)
          }
        }
        if (walls.length > 0) {
          const snaps = findNearestExteriorWallPoints({
            origin: [mhFrom[0], mhFrom[2]],
            walls,
            rooms: rawRooms,
            outwardOffsetM: 0.12,
            cornerInsetM: 0.35,
            extraOffsetsM: [1.0, -1.0],
          })
          for (const snap of snaps.slice(0, 6)) {
            if (
              snap.point[0] >= zBounds.minX - 0.5 &&
              snap.point[0] <= zBounds.maxX + 0.5 &&
              snap.point[1] >= zBounds.minZ - 0.5 &&
              snap.point[1] <= zBounds.maxZ + 0.5
            ) {
              pushMhTarget(snap.point[0], snap.point[1])
            }
          }
        }
        pushMhTarget(
          outdoorOutDx !== 0 ? round2(wallEdgeX + outdoorOutDx * 0.14) : mhFrom[0],
          outdoorOutDz !== 0 ? round2(wallEdgeZ + outdoorOutDz * 0.14) : mhFrom[2],
        )
        let bestMhCond = routeCondensateDrain({
          from: mhFrom,
          to: mhTargets[0]!,
          obstacles: zObstacles,
          roofEnvelope: atticRoof,
          footprintContains,
          cavityContext,
        })
        for (let mi = 1; mi < mhTargets.length && bestMhCond.clashes.length > 0; mi++) {
          const cand = routeCondensateDrain({
            from: mhFrom,
            to: mhTargets[mi]!,
            obstacles: zObstacles,
            roofEnvelope: atticRoof,
            footprintContains,
            cavityContext,
          })
          if (cand.clashes.length < bestMhCond.clashes.length) {
            bestMhCond = cand
          }
        }
        if (bestMhCond.clashes.length === 0) {
          ductRuns.push({
            id: nextDuctId(),
            name: `${zPrefix}3/4" PVC Mini-Split Condensate Drain (IMC 307.2)`,
            system: 'condensate-drain',
            shape: 'round',
            material: 'pvc-condensate',
            width: 0.75,
            height: 0.75,
            diameter: 0.75,
            path: bestMhCond.path,
            airflowCfm: 0,
            velocityFpm: 0,
            frictionRateInWgPer100Ft: 0,
            insulationR: 0,
            sourceNodeId: primaryHeadForCondensate.id,
            showFramingClearances: true,
          })
        }
      }
    } else {
      // Ducted Supply & Return Plenums + ACCA Manual D Trunks + Branches
      const supplyPlenumId = nextPlId()
      const supplyPlenumW = Math.max(0.2, supplyTrunkSize.widthIn * 0.0254)
      const retPlenumW = Math.max(0.2, returnTrunkSize.widthIn * 0.0254)
      const resolveHorizAtticPlenumY = (px: number, pz: number, plenumH: number, halfV: number, halfW: number): number => {
        const baseY = Math.round((indoorPos[1] + 0.05 + plenumH / 2) * 10000) / 10000
        if (!hasExplicitJoistPlanes) return baseY
        const joistTopY = Math.max(levelH + 0.175, maxExplicitJoistTopY)
        const safeAboveJoistsY = round2(joistTopY + Math.max(halfV, plenumH / 2) + 0.02)
        if (safeAboveJoistsY <= baseY) return baseY
        if (atticRoof) {
          const fpX = horizAlongX ? halfW : 0.32
          const fpZ = horizAlongX ? 0.32 : halfW
          const roofCap = minRoofYOverFootprint(atticRoof, px, pz, fpX, fpZ) - plenumH - 0.1
          if (roofCap < safeAboveJoistsY) return Math.max(baseY, round2(roofCap))
        }
        return safeAboveJoistsY
      }
      const supHorizX = horizAlongX
        ? clampToSpan(
            Math.round((indoorPos[0] + horizDischargeSign * (0.66 + supplyPlenumW / 2)) * 10000) / 10000,
            zIndoorBounds.minX,
            zIndoorBounds.maxX,
          )
        : indoorPos[0]
      const supHorizZ = horizAlongX
        ? indoorPos[2]
        : clampToSpan(
            Math.round((indoorPos[2] + horizDischargeSign * (0.66 + supplyPlenumW / 2)) * 10000) / 10000,
            zIndoorBounds.minZ,
            zIndoorBounds.maxZ,
          )
      const supplyPlenumPos: Vec3 =
        zSys === 'rooftop-package' && rtuPos
          ? [
              clampToSpan(rtuPos[0] + 0.32, zIndoorBounds.minX, zIndoorBounds.maxX),
              round2(levelH - Math.max(0.32, supplyPlenumH + 0.1)),
              rtuPos[2],
            ]
          : isHorizontalAtticAhu
            ? [
                supHorizX,
                resolveHorizAtticPlenumY(supHorizX, supHorizZ, supplyPlenumH, supplyHalfV, supplyPlenumW / 2),
                supHorizZ,
              ]
            : [indoorPos[0], Math.round((indoorPos[1] + 0.05 + 1.38 + supplyPlenumH / 2) * 10000) / 10000, indoorPos[2]]
      plenums.push({
        id: supplyPlenumId,
        name: `${zPrefix}Supply Plenum (${supplyTrunkSize.widthIn}"x${supplyTrunkSize.heightIn}")`,
        plenumKind: 'supply-plenum',
        position: supplyPlenumPos,
        rotation: isHorizontalAtticAhu ? indoorRotation : 0,
        widthIn: supplyTrunkSize.widthIn,
        heightIn: supplyTrunkSize.heightIn,
        depthIn: 24,
        airflowCfm: zLoad.designTotalCfm,
        staticPressureInWg: 0.25,
        insulationR: ductR,
        heightM: round2(supplyPlenumH),
      })

      const returnPlenumId = nextPlId()
      let returnPlenumPos: Vec3
      if (zSys === 'rooftop-package' && rtuPos) {
        returnPlenumPos = [
          clampToSpan(rtuPos[0] - 0.38, zIndoorBounds.minX, zIndoorBounds.maxX),
          round2(levelH - Math.max(0.34, retPlenumH + 0.1)),
          rtuPos[2],
        ]
      } else if (isHorizontalAtticAhu) {
        const retOff = 0.66 + retPlenumW / 2
        const rx = horizAlongX
          ? clampToSpan(indoorPos[0] - horizDischargeSign * retOff, zIndoorBounds.minX, zIndoorBounds.maxX)
          : indoorPos[0]
        const rz = horizAlongX
          ? indoorPos[2]
          : clampToSpan(indoorPos[2] - horizDischargeSign * retOff, zIndoorBounds.minZ, zIndoorBounds.maxZ)
        const retY = resolveHorizAtticPlenumY(rx, rz, retPlenumH, retHalfV, retPlenumW / 2)
        returnPlenumPos = [rx, retY, rz]
      } else {
        const cabScale = zLoad.recommendedTons >= 4 ? 1.12 : zLoad.recommendedTons <= 2 ? 0.92 : 1.0
        const cabHalfX = Math.max((0.54 * cabScale) / 2, (supplyTrunkSize.widthIn * 0.0254) / 2)
        const cabHalfZ = Math.max((indoorKind === 'air-handler' ? 0.56 : 0.72) / 2, (24 * 0.0254) / 2)
        const retHalfM = (returnTrunkSize.widthIn * 0.0254) / 2
        const lateralOffsetX = round2(cabHalfX + retHalfM + 0.08)
        const lateralOffsetZ = round2(cabHalfZ + retHalfM + 0.08)
        const sideCandidates: Array<readonly [number, number]> = [
          [round2(indoorPos[0] - lateralOffsetX), indoorPos[2]],
          [round2(indoorPos[0] + lateralOffsetX), indoorPos[2]],
          [indoorPos[0], round2(indoorPos[2] + lateralOffsetZ)],
          [indoorPos[0], round2(indoorPos[2] - lateralOffsetZ)],
          [round2(indoorPos[0] - lateralOffsetX), round2(indoorPos[2] + lateralOffsetZ)],
          [round2(indoorPos[0] + lateralOffsetX), round2(indoorPos[2] + lateralOffsetZ)],
          [round2(indoorPos[0] - lateralOffsetX), round2(indoorPos[2] - lateralOffsetZ)],
          [round2(indoorPos[0] + lateralOffsetX), round2(indoorPos[2] - lateralOffsetZ)],
          [round2(indoorPos[0] - lateralOffsetX - 0.45), indoorPos[2]],
          [round2(indoorPos[0] + lateralOffsetX + 0.45), indoorPos[2]],
          [indoorPos[0], round2(indoorPos[2] + lateralOffsetZ + 0.45)],
          [indoorPos[0], round2(indoorPos[2] - lateralOffsetZ - 0.45)],
        ]
        const retPlenumBaseY = isAtticMountedAhu
          ? round2(atticPlatformY + 0.25)
          : zUseTrueAtticPlenum
            ? 0.11
            : 0.25
        let bestDrop: readonly [number, number] | null = null
        let bestScore = -Infinity
        for (let si = 0; si < sideCandidates.length; si++) {
          const [cx, cz] = sideCandidates[si]!
          const inBounds =
            cx >= zIndoorBounds.minX && cx <= zIndoorBounds.maxX && cz >= zIndoorBounds.minZ && cz <= zIndoorBounds.maxZ
          if (!inBounds) continue
          if (isAtticMountedAhu && atticRoof) {
            const minRetRoofY = minRoofYOverFootprint(atticRoof, cx, cz, retPlenumW / 2, 0.32)
            if (retPlenumBaseY + Math.max(0.45, retPlenumH) > minRetRoofY - 0.14) continue
          }
          const overheadRafterOk =
            !zUseTrueAtticPlenum ||
            !atticRoof ||
            atticRoof.isFlatRoof ||
            minRafterBottomYOverFootprint(atticRoof, cx, cz, retPlenumW / 2, 0.32) >= retPlenumY + retHalfV + 0.03
          const inRoom = pointInPolygon2D(cx, cz, mechRoom.polygon)
          const inAnyIndoorRoom =
            rawRooms.length === 0 ||
            rooms.some((r) => r.category !== 'exterior' && pointInPolygon2D(cx, cz, r.polygon))
          const dropClashes = detectHvacClashes(
            [
              [cx, retPlenumY, cz],
              [cx, retPlenumBaseY, cz],
            ],
            zObstacles,
            retClashSpan,
          ).length
          const clear = Math.min(2.0, minClearanceToObstaclesXZ(cx, cz, isAtticMountedAhu ? atticLevelObstacles : floorLevelObstacles))
          const primaryBonus = si < 4 ? 12 : 0
          const score =
            (inAnyIndoorRoom ? 0 : -1500) +
            (dropClashes === 0 ? 200 : -dropClashes * 80) +
            (overheadRafterOk ? 110 : -140) +
            (inRoom ? 20 : 0) +
            primaryBonus +
            clear
          if (score > bestScore) {
            bestScore = score
            bestDrop = [cx, cz]
          }
        }
        if (!bestDrop) {
          const fbX = clampToSpan(
            indoorPos[0] + (indoorPos[0] <= zBounds.cx ? lateralOffsetX : -lateralOffsetX),
            zIndoorBounds.minX,
            zIndoorBounds.maxX,
          )
          const fbZ = clampToSpan(indoorPos[2], zIndoorBounds.minZ, zIndoorBounds.maxZ)
          bestDrop = [fbX, fbZ]
        }
        returnPlenumPos = [bestDrop[0], retPlenumBaseY, bestDrop[1]]
      }
      plenums.push({
        id: returnPlenumId,
        name: `${zPrefix}Return Plenum (${returnTrunkSize.widthIn}"x${returnTrunkSize.heightIn}")`,
        plenumKind: 'return-plenum',
        position: returnPlenumPos,
        rotation: isHorizontalAtticAhu ? indoorRotation : 0,
        widthIn: returnTrunkSize.widthIn,
        heightIn: returnTrunkSize.heightIn,
        depthIn: 24,
        airflowCfm: zLoad.designTotalCfm,
        staticPressureInWg: -0.2,
        insulationR: ductR,
        heightM: round2(retPlenumH),
      })

      // Main Supply Trunk Spine from Supply Plenum to furthest conditioned room in this wing
      const furthestRoom = conditionedRooms.reduce(
        (far, entry) => {
          const dFar = Math.hypot(far.room.centroid[0] - supplyPlenumPos[0], far.room.centroid[1] - supplyPlenumPos[2])
          const dCur = Math.hypot(entry.room.centroid[0] - supplyPlenumPos[0], entry.room.centroid[1] - supplyPlenumPos[2])
          return dCur > dFar ? entry : far
        },
        conditionedRooms[0] ?? { room: zRooms[0] ?? rooms[0]!, loadRow: { designCfm: zLoad.designTotalCfm } },
      )

      const supplyMaxY = maxPlenumYFor(supplyHalfV, zBestSupRoofY)
      const rawTrunkX = clampToSpan(furthestRoom.room.centroid[0], zIndoorBounds.minX, zIndoorBounds.maxX)
      const rawTrunkZ = clampToSpan(furthestRoom.room.centroid[1], zIndoorBounds.minZ, zIndoorBounds.maxZ)
      let trunkBaseX = rawTrunkX
      let trunkBaseZ = rawTrunkZ
      if (atticRoof && plenumY > levelH + 0.05) {
        const corrHalf = Math.min(atticRoof.halfSpan * 0.55, safeRoofCorridorHalfWidth(atticRoof, plenumY, supplyHalfV, 0.1))
        const corrLo = atticRoof.center - corrHalf
        const corrHi = atticRoof.center + corrHalf
        const candX = atticRoof.ridgeAlongX
          ? trunkBaseX
          : clampToSpan(trunkBaseX, Math.max(zIndoorBounds.minX, corrLo), Math.min(zIndoorBounds.maxX, corrHi))
        const candZ = atticRoof.ridgeAlongX
          ? clampToSpan(trunkBaseZ, Math.max(zIndoorBounds.minZ, corrLo), Math.min(zIndoorBounds.maxZ, corrHi))
          : trunkBaseZ
        // Only pull toward geometric ridge center if that point actually has attic headroom (avoids twin-gable center valleys!)
        if (
          (!footprintContains || footprintContains(candX, candZ)) &&
          minRoofYOverFootprint(atticRoof, candX, candZ, supplyHalfX, supplyHalfX) >= plenumY + supplyHalfV + 0.1
        ) {
          trunkBaseX = candX
          trunkBaseZ = candZ
        }
      }

      const trunkEndRes = findClearSpotForRiser({
        baseX: trunkBaseX,
        baseZ: trunkBaseZ,
        y0: plenumY,
        y1: plenumY,
        clashSpan: supplyClashSpan,
        obstacles: zObstacles,
        bounds: zBounds,
        minFloorClearanceM: Math.max(0.45, supplyHalfX + 0.12),
        insidePolygon:
          footprintContains && (!footprintContains(bounds.cx, bounds.cz) || !footprintContains(zBounds.cx, zBounds.cz))
            ? furthestRoom.room.polygon
            : undefined,
        floorObstacles: plenumLocation === 'attic' ? atticLevelObstacles : zObstacles,
        roofConstraint:
          atticRoof && plenumY > levelH + 0.05
            ? {
                roof: atticRoof,
                requiredTopY: plenumY + supplyHalfV + 0.1,
                preferRidgeWeight: 20,
                footprintHalfW: supplyHalfX,
                footprintHalfD: supplyHalfX,
              }
            : undefined,
      })
      const [trunkEndX, trunkEndZ] =
        footprintContains && !footprintContains(trunkEndRes.spot[0], trunkEndRes.spot[1])
          ? [rawTrunkX, rawTrunkZ]
          : trunkEndRes.spot
      const zAtticBounds = zUseTrueAtticPlenum ? indoorBounds : zIndoorBounds
      const zAtticSpines = zUseTrueAtticPlenum ? interiorCorridorSpines : zSpines
      let trunkRoute = routeHvacDuctRun({
        from: supplyPlenumPos,
        to: [trunkEndX, plenumY, trunkEndZ],
        plenumY,
        maxPlenumY: supplyMaxY,
        ductHalfSpanM: supplyClashSpan,
        allowDiagonalBranch: false,
        obstacles: zObstacles,
        xzBounds: zAtticBounds,
        roofEnvelope: atticRoof,
        footprintContains,
        interiorCorridorSpines: zAtticSpines,
        cavityContext,
        plenumLocation,
      })
      if (trunkRoute.clashes.length > 0 && plenumLocation === 'attic') {
        for (const [dy, dx, dz] of [
          [0.4, 0, 0],
          [0.75, 0, 0],
          [0, 0.55, 0],
          [0, -0.55, 0],
          [0, 0, 0.55],
          [0, 0, -0.55],
        ] as const) {
          const candY = supplyMaxY !== undefined ? Math.min(round2(plenumY + dy), supplyMaxY) : round2(plenumY + dy)
          const candX = clampToSpan(trunkEndX + dx, zIndoorBounds.minX, zIndoorBounds.maxX)
          const candZ = clampToSpan(trunkEndZ + dz, zIndoorBounds.minZ, zIndoorBounds.maxZ)
          if (footprintContains && !footprintContains(candX, candZ)) continue
          if (atticRoof && candY > levelH + 0.05 && candY + supplyHalfV > atticRoof.roofYAt(candX, candZ) - 0.1) {
            continue
          }
          const cand = routeHvacDuctRun({
            from: supplyPlenumPos,
            to: [candX, candY, candZ],
            plenumY: candY,
            maxPlenumY: supplyMaxY,
            ductHalfSpanM: supplyClashSpan,
            allowDiagonalBranch: false,
            obstacles: zObstacles,
            xzBounds: zIndoorBounds,
            roofEnvelope: atticRoof,
            footprintContains,
            interiorCorridorSpines: zSpines,
            cavityContext,
            plenumLocation,
          })
          const prevSupRoofOk =
            !atticRoof ||
            (pathClearOfRoof(trunkRoute.path, atticRoof, supplyHalfV, 0.14, supplyHalfX) &&
              pathClearOfCeilingJoists(trunkRoute.path, atticRoof, supplyHalfV, supplyHalfX))
          const candSupRoofOk =
            !atticRoof ||
            (pathClearOfRoof(cand.path, atticRoof, supplyHalfV, 0.14, supplyHalfX) &&
              pathClearOfCeilingJoists(cand.path, atticRoof, supplyHalfV, supplyHalfX))
          if (
            (candSupRoofOk || !prevSupRoofOk) &&
            (cand.clashes.length < trunkRoute.clashes.length || (candSupRoofOk && !prevSupRoofOk))
          ) {
            trunkRoute = cand
            if (candSupRoofOk && cand.clashes.length === 0) break
          }
        }
      }
      const supplyTrunkId = nextDuctId()
      const supplyTrunkIdx = ductRuns.length
      ductRuns.push({
        id: supplyTrunkId,
        name: `${zPrefix}${supplyTrunkSize.widthIn}"x${supplyTrunkSize.heightIn}" Main Supply Trunk (${zLoad.designTotalCfm} CFM)`,
        system: 'supply-trunk',
        shape: 'rectangular',
        material: 'galvanized-sheet',
        width: supplyTrunkSize.widthIn,
        height: supplyTrunkSize.heightIn,
        diameter: supplyTrunkSize.diameterIn,
        path: trunkRoute.path,
        airflowCfm: zLoad.designTotalCfm,
        velocityFpm: supplyTrunkSize.velocityFpm,
        frictionRateInWgPer100Ft: supplyTrunkSize.frictionRateInWgPer100Ft,
        insulationR: effectiveDuctR(trunkRoute.path),
        sourceNodeId: supplyPlenumId,
        showFramingClearances: true,
      })

      // Mid-building AHU T-trunk spine: when a building's long axis extends >= 10m and conditioned
      // rooms sit far (>= 4.5m) on the opposite side of the air handler from the primary trunk leg,
      // route an orthogonal secondary supply trunk leg directly from the supply plenum along the long
      // axis so both legs grade as Manual D main trunks and branches stay short and orthogonal.
      const supplyTrunks: Array<{ id: string; path: Vec3[] }> = [{ id: supplyTrunkId, path: trunkRoute.path }]
      let oppTrunkIdx = -1
      let oppTrunkId: string | null = null
      const zSpanX = zBounds.maxX - zBounds.minX
      const zSpanZ = zBounds.maxZ - zBounds.minZ
      if (Math.max(zSpanX, zSpanZ) >= 10 && conditionedRooms.length >= 3) {
        const longAxisIsZ = zSpanZ >= zSpanX
        const ahuLong = longAxisIsZ ? supplyPlenumPos[2] : supplyPlenumPos[0]
        const farLong = longAxisIsZ ? furthestRoom.room.centroid[1] : furthestRoom.room.centroid[0]
        const primaryDir = farLong - ahuLong
        let oppEntry: (typeof conditionedRooms)[number] | null = null
        let oppBestDist = 4.5
        let oppWingCfm = 0
        for (const entry of conditionedRooms) {
          if (entry.room.category === 'garage') continue
          const rLong = longAxisIsZ ? entry.room.centroid[1] : entry.room.centroid[0]
          const delta = rLong - ahuLong
          // Linear-meter opposite-wing check (avoids quadratic m^2 drift when |primaryDir| is large)
          const isOppositeSide =
            Math.abs(primaryDir) >= 1.0
              ? Math.sign(delta) !== Math.sign(primaryDir) && Math.abs(delta) >= 1.0
              : Math.abs(delta) >= 3.5
          if (!isOppositeSide) continue
          oppWingCfm += entry.loadRow.designCfm
          const snap = nearestPointOnSpine(trunkRoute.path, entry.room.centroid[0], entry.room.centroid[1], plenumY, footprintContains)
          const dSpine = Math.hypot(entry.room.centroid[0] - snap[0], entry.room.centroid[1] - snap[2])
          if (dSpine > oppBestDist) {
            oppBestDist = dSpine
            oppEntry = entry
          }
        }
        if (oppEntry) {
          const oppCfm = Math.max(250, Math.min(zLoad.designTotalCfm, Math.round(oppWingCfm)))
          const oppTrunkSize = sizeDuctForCfm({
            cfm: oppCfm,
            shape: 'rectangular',
            material: 'galvanized-sheet',
            isTrunk: true,
            isReturn: false,
            occupancy,
            maxHeightIn: occupancy === 'commercial' ? 12 : 8,
          })
          const oppHalfX = Math.max(0.1, (oppTrunkSize.widthIn * 0.0254) / 2 + zDuctPadM)
          const oppHalfV = Math.max(0.05, (oppTrunkSize.heightIn * 0.0254) / 2 + zDuctPadM)
          const oppClashSpan = { horizontal: oppHalfX, vertical: oppHalfV }
          const oppMaxY = maxPlenumYFor(oppHalfV, zBestSupRoofY)
          const oppRawX = clampToSpan(oppEntry.room.centroid[0], zIndoorBounds.minX, zIndoorBounds.maxX)
          const oppRawZ = clampToSpan(oppEntry.room.centroid[1], zIndoorBounds.minZ, zIndoorBounds.maxZ)
          const oppTrunkY = oppMaxY !== undefined ? Math.min(plenumY, oppMaxY) : plenumY
          const oppEndRes = findClearSpotForRiser({
            baseX: oppRawX,
            baseZ: oppRawZ,
            y0: oppTrunkY,
            y1: oppTrunkY,
            clashSpan: oppClashSpan,
            obstacles: zObstacles,
            bounds: zBounds,
            minFloorClearanceM: Math.max(0.45, oppHalfX + 0.12),
            floorObstacles: plenumLocation === 'attic' ? atticLevelObstacles : zObstacles,
            roofConstraint:
              atticRoof && oppTrunkY > levelH + 0.05
                ? {
                    roof: atticRoof,
                    requiredTopY: oppTrunkY + oppHalfV + 0.1,
                    preferRidgeWeight: 20,
                    footprintHalfW: oppHalfX,
                    footprintHalfD: oppHalfX,
                  }
                : undefined,
          })
          const [oppEndX, oppEndZ] =
            footprintContains && !footprintContains(oppEndRes.spot[0], oppEndRes.spot[1])
              ? [oppRawX, oppRawZ]
              : oppEndRes.spot
          const oppRoute = routeHvacDuctRun({
            from: supplyPlenumPos,
            to: [oppEndX, oppTrunkY, oppEndZ],
            plenumY: oppTrunkY,
            maxPlenumY: oppMaxY,
            ductHalfSpanM: oppClashSpan,
            allowDiagonalBranch: false,
            obstacles: zObstacles,
            xzBounds: zAtticBounds,
            roofEnvelope: atticRoof,
            footprintContains,
            interiorCorridorSpines: zAtticSpines,
            cavityContext,
            plenumLocation,
            skipLayer2Cavity: true,
          })
          const oppHasAtticCruise =
            !zUseTrueAtticPlenum ||
            !atticRoof ||
            atticRoof.isFlatRoof ||
            oppRoute.path.some((p, idx) => idx > 0 && idx < oppRoute.path.length - 1 && p[1] > levelH + 0.05) ||
            walls.length === 0 ||
            pathClearOfOpenRoomHang(oppRoute.path, walls, levelH, { footprintContains })
          if (oppRoute.clashes.length === 0 && oppRoute.path.length >= 2 && oppHasAtticCruise) {
            oppTrunkId = nextDuctId()
            oppTrunkIdx = ductRuns.length
            ductRuns.push({
              id: oppTrunkId,
              name: `${zPrefix}${oppTrunkSize.widthIn}"x${oppTrunkSize.heightIn}" Secondary Supply Trunk (${oppCfm} CFM)`,
              system: 'supply-trunk',
              shape: 'rectangular',
              material: 'galvanized-sheet',
              width: oppTrunkSize.widthIn,
              height: oppTrunkSize.heightIn,
              diameter: oppTrunkSize.diameterIn,
              path: oppRoute.path,
              airflowCfm: oppCfm,
              velocityFpm: oppTrunkSize.velocityFpm,
              frictionRateInWgPer100Ft: oppTrunkSize.frictionRateInWgPer100Ft,
              insulationR: effectiveDuctR(oppRoute.path),
              sourceNodeId: supplyPlenumId,
              showFramingClearances: true,
            })
            supplyTrunks.push({ id: oppTrunkId, path: oppRoute.path })
          }
        }
      }

      const supplyTermKind: HvacTerminalKind =
        plenumLocation === 'attic' || plenumLocation === 'conditioned-soffit'
          ? 'supply-ceiling-diffuser'
          : 'supply-floor-register'
      const termY =
        supplyTermKind === 'supply-ceiling-diffuser' ? round2(levelH - 0.04) : HVAC_TERMINAL_SPECS[supplyTermKind].defaultMountY

      // Place room supply registers (adopting any user-placed furnishing/catalog grates first!)
      // + tap Manual D round branches from nearest trunk spine point in this wing
      for (const { loadRow, room } of conditionedRooms) {
        if (room.category === 'garage') continue
        const placedSupplyGrates: DetectedFurnishingHvacItem[] = detectedFurnishingItems.filter(
          (it) =>
            !adoptedFurnishingIds.has(it.sourceId) &&
            it.role.role === 'terminal' &&
            (it.role.terminalKind === 'supply-floor-register' ||
              it.role.terminalKind === 'supply-wall-register' ||
              it.role.terminalKind === 'supply-ceiling-diffuser') &&
            !isInsideAnyGarage(it.position[0], it.position[2]) &&
            pointInPolygon2D(it.position[0], it.position[2], room.polygon),
        )
        const regCount = Math.max(loadRow.recommendedRegisters, placedSupplyGrates.length)
        const cfmEach = Math.max(40, Math.round(loadRow.designCfm / regCount))
        const branchSized = sizeDuctForCfm({
          cfm: cfmEach,
          shape: 'round',
          material: ductR >= 8 ? 'flex-r8' : 'flex-r6',
          isTrunk: false,
          isReturn: false,
          occupancy,
        })
        const branchHalfSpan = Math.max(0.08, (branchSized.diameterIn * 0.0254) / 2 + zDuctPadM)
        const branchMaxY = maxPlenumYFor(branchHalfSpan, zBestSupRoofY)

        const branchEndY =
          !zUseTrueAtticPlenum && supplyTermKind === 'supply-ceiling-diffuser'
            ? round2(Math.min(termY, levelH - branchHalfSpan - flatSoffitMarginM))
            : termY

        // Compute room XZ bounds so multi-diffuser rooms distribute along the longer axis (or 2x2 grid)
        // instead of always offsetting along X and stacking against narrow walls.
        let rMinX = Number.POSITIVE_INFINITY
        let rMaxX = Number.NEGATIVE_INFINITY
        let rMinZ = Number.POSITIVE_INFINITY
        let rMaxZ = Number.NEGATIVE_INFINITY
        for (const [px, pz] of room.polygon) {
          if (px < rMinX) rMinX = px
          if (px > rMaxX) rMaxX = px
          if (pz < rMinZ) rMinZ = pz
          if (pz > rMaxZ) rMaxZ = pz
        }
        const rSpanX = Number.isFinite(rMaxX - rMinX) ? Math.max(0.8, rMaxX - rMinX) : 3.0
        const rSpanZ = Number.isFinite(rMaxZ - rMinZ) ? Math.max(0.8, rMaxZ - rMinZ) : 3.0
        const placedInRoomObstacles: typeof zObstacles = []
        const roomVaultVol = vaultedObstacleBoxes.find(
          (vv) =>
            pointInPolygon2D(room.centroid[0], room.centroid[1], vv.polygon) ||
            room.polygon.some(([vx, vz]) =>
              pointInPolygon2D(
                vx + (room.centroid[0] - vx) * 0.2,
                vz + (room.centroid[1] - vz) * 0.2,
                vv.polygon,
              ),
            ),
        )
        const collarTieChaseBaseY = roomVaultVol ? round2(roomVaultVol.collarTieTopY + 0.04) : null
        const collarTieRafterY =
          roomVaultVol && atticRoof && typeof atticRoof.rafterBottomY === 'function'
            ? atticRoof.rafterBottomY(room.centroid[0], room.centroid[1])
            : 0
        const hasVerifiedCollarTieChase = Boolean(
          roomVaultVol &&
            atticRoof &&
            collarTieChaseBaseY !== null &&
            collarTieRafterY - roomVaultVol.collarTieTopY >= 0.35,
        )
        const snapTo16InOcBay = (coord: number, originCoord: number): number => {
          const spacingM = 16 * INCHES_TO_METERS
          const bayIdx = Math.round((coord - originCoord) / spacingM - 0.5)
          return round2(originCoord + (bayIdx + 0.5) * spacingM)
        }
        const pullDiffuserInboardFromEave = (tx: number, tz: number): [number, number] => {
          if (!zUseTrueAtticPlenum || !atticRoof || atticRoof.isFlatRoof || typeof atticRoof.rafterBottomY !== 'function') {
            return [tx, tz]
          }
          const evalRafter4Corner = (cx: number, cz: number): number =>
            minRafterBottomYOverFootprint(atticRoof, cx, cz, branchHalfSpan, branchHalfSpan)
          const minRafterNeed = levelH + ceilingJoistClearM + 2 * branchHalfSpan + 0.05
          const curRafterY = evalRafter4Corner(tx, tz)
          if (curRafterY >= minRafterNeed) return [tx, tz]
          if (!Number.isFinite(rMinX) || !Number.isFinite(rMaxX) || !Number.isFinite(rMinZ) || !Number.isFinite(rMaxZ)) {
            return [tx, tz]
          }
          let bestPt: [number, number] | null = null
          let bestDist = Number.POSITIVE_INFINITY
          let highestPt: [number, number] = [tx, tz]
          let highestRafterY = curRafterY
          const samples = 16
          // 1. Axial rays along Z and X inside room.polygon (handles both main ridge and perpendicular cross-gable wings!)
          for (let s = 1; s < samples; s++) {
            const cz = round2(rMinZ + ((rMaxZ - rMinZ) * s) / samples)
            if (pointInPolygon2D(tx, cz, room.polygon)) {
              const ry = evalRafter4Corner(tx, cz)
              if (ry > highestRafterY + 0.02) {
                highestRafterY = ry
                highestPt = [tx, cz]
              }
              if (ry >= minRafterNeed) {
                const d = Math.abs(cz - tz)
                if (d < bestDist) {
                  bestDist = d
                  bestPt = [tx, cz]
                }
              }
            }
            const cx = round2(rMinX + ((rMaxX - rMinX) * s) / samples)
            if (pointInPolygon2D(cx, tz, room.polygon)) {
              const ry = evalRafter4Corner(cx, tz)
              if (ry > highestRafterY + 0.02) {
                highestRafterY = ry
                highestPt = [cx, tz]
              }
              if (ry >= minRafterNeed) {
                const d = Math.abs(cx - tx)
                if (d < bestDist) {
                  bestDist = d
                  bestPt = [cx, tz]
                }
              }
            }
          }
          if (bestPt) return bestPt
          // 2. 2D room interior grid fallback for hip corners
          const gSteps = 8
          for (let ix = 1; ix < gSteps; ix++) {
            const cx = round2(rMinX + ((rMaxX - rMinX) * ix) / gSteps)
            for (let iz = 1; iz < gSteps; iz++) {
              const cz = round2(rMinZ + ((rMaxZ - rMinZ) * iz) / gSteps)
              if (!pointInPolygon2D(cx, cz, room.polygon)) continue
              const ry = evalRafter4Corner(cx, cz)
              if (ry > highestRafterY + 0.02) {
                highestRafterY = ry
                highestPt = [cx, cz]
              }
              if (ry >= minRafterNeed) {
                const d = Math.hypot(cx - tx, cz - tz)
                if (d < bestDist) {
                  bestDist = d
                  bestPt = [cx, cz]
                }
              }
            }
          }
          return bestPt ?? highestPt
        }

        for (let i = 0; i < regCount; i++) {
          const placed = placedSupplyGrates[i]
          let regPos: Vec3
          let regKind: HvacTerminalKind = supplyTermKind
          let regRot = 0
          let regName = `${room.name} Supply ${regCount > 1 ? `#${i + 1} ` : ''}(${cfmEach} CFM)`
          let branchToPos: Vec3
          let branchCustomPlenumY: number | null = null
          let isVaultPerimeterWallRegister = false
          if (placed && placed.role.role === 'terminal') {
            adoptedFurnishingIds.add(placed.sourceId)
            regPos = placed.position
            regKind = placed.role.terminalKind
            regRot = placed.rotation
            regName = `${placed.role.label}${placed.role.sku ? ` [${placed.role.sku}]` : ''} (${cfmEach} CFM)`
            const soffitBranchCapY = round2(levelH - branchHalfSpan - flatSoffitMarginM)
            branchToPos =
              !zUseTrueAtticPlenum && regPos[1] > soffitBranchCapY
                ? [regPos[0], soffitBranchCapY, regPos[2]]
                : regPos
          } else {
            let targetX = room.centroid[0]
            let targetZ = room.centroid[1]
            if (regCount >= 4 && rSpanX >= 3.2 && rSpanZ >= 3.2) {
              // 2xN balanced ceiling grid for large open rooms (orient N along the longer room axis)
              const cols = rSpanX >= rSpanZ ? Math.ceil(regCount / 2) : 2
              const rows = Math.ceil(regCount / cols)
              const col = i % cols
              const row = Math.floor(i / cols)
              const stepX = Math.min(2.4, Math.max(1.2, (rSpanX - 1.2) / cols))
              const stepZ = Math.min(2.6, Math.max(1.2, (rSpanZ - 1.2) / rows))
              targetX = room.centroid[0] + (col - (cols - 1) / 2) * stepX
              targetZ = room.centroid[1] + (row - (rows - 1) / 2) * stepZ
            } else if (regCount > 1) {
              if (rSpanZ > rSpanX) {
                const stepZ = Math.min(2.0, Math.max(1.0, (rSpanZ - 1.0) / regCount))
                targetZ = room.centroid[1] + (i - (regCount - 1) / 2) * stepZ
              } else {
                const stepX = Math.min(2.0, Math.max(1.0, (rSpanX - 1.0) / regCount))
                targetX = room.centroid[0] + (i - (regCount - 1) / 2) * stepX
              }
            }
            if (roomVaultVol && !hasVerifiedCollarTieChase) {
              regKind = 'supply-wall-register'
              isVaultPerimeterWallRegister = true
              const highWallY = round2(Math.min(levelH - 0.25, 2.25))
              const trunkSpines = supplyTrunks.map((st) => st.path)
              let bestWx = targetX
              let bestWz = targetZ
              let bestBackX = targetX
              let bestBackZ = targetZ
              let bestWRot = 0
              let bestWDist = Number.POSITIVE_INFINITY
              for (let vi = 0; vi < room.polygon.length; vi++) {
                const a = room.polygon[vi]!
                const b = room.polygon[(vi + 1) % room.polygon.length]!
                const edx = b[0] - a[0]
                const edz = b[1] - a[1]
                const eLen = Math.hypot(edx, edz)
                if (eLen < 0.4) continue
                const ux = edx / eLen
                const uz = edz / eLen
                const margin = Math.min(0.35, eLen * 0.25)
                const baseProj = (targetX - a[0]) * ux + (targetZ - a[1]) * uz
                // Slide along each edge so a door, sibling register, or wall gap never forces the register onto the
                // wrong (exterior / garage) wall while >6m of this wall is clear.
                for (const slide of [0, -0.9, 0.9, -1.8, 1.8, -2.7, 2.7]) {
                const proj = clampToSpan(baseProj + slide, margin, eLen - margin)
                if (slide !== 0 && Math.abs(proj - clampToSpan(baseProj, margin, eLen - margin)) < 0.05) continue
                const ex = a[0] + ux * proj
                const ez = a[1] + uz * proj
                let inUx = -uz
                let inUz = ux
                if (!pointInPolygon2D(ex + inUx * 0.06, ez + inUz * 0.06, room.polygon)) {
                  inUx = uz
                  inUz = -ux
                  if (!pointInPolygon2D(ex + inUx * 0.06, ez + inUz * 0.06, room.polygon)) continue
                }
                const mx = round2(ex + inUx * 0.06)
                const mz = round2(ez + inUz * 0.06)
                const outBx = round2(ex - inUx * 0.22)
                const outBz = round2(ez - inUz * 0.22)
                // The wall cavity behind the register must be conditioned interior space: never an attached garage
                // (fire-separation wall, IRC R302.5.2) and never an exterior wall.
                const garageBacked = isInsideAnyGarage(outBx, outBz)
                const outsideIsIndoor =
                  isPointStrictlyInsideBuilding(outBx, outBz, walls, rawRooms) &&
                  !garageBacked &&
                  !pointInPolygon2D(outBx, outBz, roomVaultVol.polygon)
                const tooClosePenalty = terminals.some(
                  (t) =>
                    Math.abs(t.position[1] - highWallY) < 0.4 &&
                    Math.hypot(t.position[0] - mx, t.position[2] - mz) < 0.75,
                )
                  ? 80.0
                  : 0
                // A register needs a real wall behind it: reject open arches / cased openings where the room polygon edge
                // runs through air (no stud bay or header to mount into).
                let wallGap = Number.POSITIVE_INFINITY
                for (const w of walls) {
                  const wdx = w.end[0] - w.start[0]
                  const wdz = w.end[1] - w.start[1]
                  const wLenSq = wdx * wdx + wdz * wdz
                  const wt = wLenSq > 1e-9 ? clampToSpan(((ex - w.start[0]) * wdx + (ez - w.start[1]) * wdz) / wLenSq, 0, 1) : 0
                  wallGap = Math.min(wallGap, Math.hypot(ex - (w.start[0] + wdx * wt), ez - (w.start[1] + wdz * wt)))
                }
                const wallBackedPenalty = walls.length > 0 && wallGap > 0.25 ? 300.0 : 0
                // The vertical drop behind the register must clear structural headers / transfer beams (cased arch
                // piers, door headers) and plumbing: penalize every clash so the register slides to a clear bay.
                const riserBx = outsideIsIndoor ? outBx : mx
                const riserBz = outsideIsIndoor ? outBz : mz
                const riserClashPenalty =
                  detectHvacClashes(
                    [
                      [riserBx, highWallY, riserBz],
                      [riserBx, plenumY, riserBz],
                    ],
                    zObstacles,
                    branchHalfSpan,
                  ).length * 300.0
                // Keep the register out of door/window opening spans (door heads sit above the 2.25m register height).
                const openingPenalty = Math.min(minDistToDoors(mx, mz), minDistToWindows(mx, mz)) < 0.7 ? 400.0 : 0
                // Distance to the nearest point on ANY supply trunk spine (not just the air handler end of trunk #1).
                let trunkDist = Number.POSITIVE_INFINITY
                for (const spine of trunkSpines) {
                  const np = nearestPointOnSpine(spine, mx, mz, plenumY)
                  trunkDist = Math.min(trunkDist, Math.hypot(mx - np[0], mz - np[2]))
                }
                if (!Number.isFinite(trunkDist)) {
                  const trunkRef = supplyTrunks[0]?.path[0] ?? [room.centroid[0], plenumY, room.centroid[1]]
                  trunkDist = Math.hypot(mx - trunkRef[0], mz - trunkRef[2])
                }
                const d =
                  trunkDist * 0.65 +
                  Math.hypot(mx - targetX, mz - targetZ) * 0.85 +
                  (outsideIsIndoor ? 0 : 40.0) +
                  (garageBacked ? 5000.0 : 0) +
                  openingPenalty +
                  wallBackedPenalty +
                  riserClashPenalty +
                  tooClosePenalty
                if (d < bestWDist) {
                  bestWDist = d
                  bestWx = mx
                  bestWz = mz
                  bestBackX = outsideIsIndoor ? outBx : mx
                  bestBackZ = outsideIsIndoor ? outBz : mz
                  bestWRot = round2(Math.atan2(inUx, inUz))
                }
                }
              }
              regPos = [bestWx, highWallY, bestWz]
              regRot = bestWRot
              branchToPos = [bestBackX, highWallY, bestBackZ]
            } else {
              const [inbX, inbZ] = pullDiffuserInboardFromEave(targetX, targetZ)
              targetX = inbX
              targetZ = inbZ
              if (roomVaultVol && hasVerifiedCollarTieChase && collarTieChaseBaseY !== null && atticRoof) {
                if (atticRoof.ridgeAlongX) {
                  targetX = snapTo16InOcBay(targetX, bounds.minX)
                } else {
                  targetZ = snapTo16InOcBay(targetZ, bounds.minZ)
                }
                branchCustomPlenumY = round2(collarTieChaseBaseY + branchHalfSpan + 0.02)
              }
              const activeDiffObs =
                placedInRoomObstacles.length > 0 ? [...zObstacles, ...placedInRoomObstacles] : zObstacles
              const regY0 = Math.min(termY, branchEndY)
              const regY1 = Math.max(termY, plenumY)
              const diffAtticReqRoofY = round2(
                Math.max(levelH + ceilingJoistClearM + branchHalfSpan * 2, plenumY + branchHalfSpan) + 0.165,
              )
              const regRes = findClearSpotForRiser({
                baseX: targetX,
                baseZ: targetZ,
                y0: regY0,
                y1: regY1,
                clashSpan: branchHalfSpan,
                obstacles: activeDiffObs,
                bounds: zBounds,
                minFloorClearanceM: Math.max(0.32, branchHalfSpan + 0.1),
                insidePolygon: room.polygon,
                excludePolygons: garagePolygons,
                roofConstraint:
                  zUseTrueAtticPlenum && !roomVaultVol && atticRoof && !atticRoof.isFlatRoof
                    ? {
                        roof: atticRoof,
                        requiredTopY: diffAtticReqRoofY,
                        preferRidgeWeight: 6,
                        footprintHalfW: branchHalfSpan,
                        footprintHalfD: branchHalfSpan,
                      }
                    : undefined,
              })
              const snappedDiff =
                zUseTrueAtticPlenum && !roomVaultVol
                  ? snapRiserToJoistBay(regRes.spot, branchHalfSpan * 2, levelJoistGrid, room.polygon)
                  : null
              const snappedDiffRafterOk =
                snappedDiff !== null &&
                (!zUseTrueAtticPlenum ||
                  roomVaultVol !== undefined ||
                  !atticRoof ||
                  atticRoof.isFlatRoof ||
                  minRafterBottomYOverFootprint(
                    atticRoof,
                    snappedDiff.positionXZ[0],
                    snappedDiff.positionXZ[1],
                    branchHalfSpan,
                    branchHalfSpan,
                  ) >=
                    diffAtticReqRoofY - 0.14)
              const snappedDiffClear =
                snappedDiff !== null &&
                snappedDiffRafterOk &&
                pointInPolygon2D(snappedDiff.positionXZ[0], snappedDiff.positionXZ[1], room.polygon) &&
                !garagePolygons.some((gp) => pointInPolygon2D(snappedDiff.positionXZ[0], snappedDiff.positionXZ[1], gp)) &&
                detectHvacClashes(
                  [
                    [snappedDiff.positionXZ[0], regY0, snappedDiff.positionXZ[1]],
                    [snappedDiff.positionXZ[0], regY1, snappedDiff.positionXZ[1]],
                  ],
                  activeDiffObs,
                  branchHalfSpan,
                ).length <= regRes.riserClashes
              const [regX, regZ] = snappedDiffClear ? snappedDiff!.positionXZ : regRes.spot
              const effTermY =
                roomVaultVol && hasVerifiedCollarTieChase
                  ? round2(roomVaultVol.collarTieTopY - 0.14)
                  : termY
              regPos = [regX, effTermY, regZ]
              branchToPos = [regPos[0], roomVaultVol && hasVerifiedCollarTieChase ? effTermY : branchEndY, regPos[2]]
            }
          }
          // Register placed diffuser as a spacing obstacle (1.1m min center-to-center) so sibling diffusers never stack
          placedInRoomObstacles.push({
            id: `hvac-diffuser-sep-${room.id}-${i}`,
            label: regName,
            category: 'plumbing',
            box: {
              minX: regPos[0] - 0.55,
              maxX: regPos[0] + 0.55,
              minY: Math.min(termY, branchEndY) - 0.1,
              maxY: Math.max(termY, plenumY) + 0.1,
              minZ: regPos[2] - 0.55,
              maxZ: regPos[2] + 0.55,
            },
          })
          const termId = nextTermId()
          terminals.push({
            id: termId,
            name: regName,
            terminalKind: regKind,
            position: regPos,
            rotation: regRot,
            roomName: room.name,
            designCfm: cfmEach,
            neckSizeIn: branchSized.diameterIn,
            throwFt: Math.min(16, Math.max(6, Math.round(cfmEach / 12))),
            ...(placed
              ? {
                  furnishingSourceId: placed.sourceId,
                  catalogSku: placed.role.sku,
                  roughInOnly: true,
                }
              : {}),
          })

          let tapPt = nearestPointOnSpine(supplyTrunks[0]!.path, regPos[0], regPos[2], plenumY, footprintContains)
          let tapTrunkId = supplyTrunks[0]!.id
          let bestTapDist = Math.hypot(regPos[0] - tapPt[0], regPos[2] - tapPt[2])
          for (let ti = 1; ti < supplyTrunks.length; ti++) {
            const candTap = nearestPointOnSpine(supplyTrunks[ti]!.path, regPos[0], regPos[2], plenumY, footprintContains)
            const candDist = Math.hypot(regPos[0] - candTap[0], regPos[2] - candTap[2])
            if (candDist < bestTapDist - 0.15) {
              tapPt = candTap
              tapTrunkId = supplyTrunks[ti]!.id
              bestTapDist = candDist
            }
          }
          const branchPlenumY =
            branchCustomPlenumY !== null
              ? branchCustomPlenumY
              : branchMaxY !== undefined
                ? Math.min(plenumY, branchMaxY)
                : plenumY
          const branchObstacles =
            roomVaultVol && hasVerifiedCollarTieChase
              ? zObstacles.filter((o) => o.id !== roomVaultVol.id)
              : zObstacles
          let branchRoute = routeHvacDuctRun({
            from: tapPt,
            to: branchToPos,
            plenumY: branchPlenumY,
            maxPlenumY: branchCustomPlenumY !== null ? Math.max(branchCustomPlenumY, branchMaxY ?? 0) : branchMaxY,
            ductHalfSpanM: branchHalfSpan,
            allowDiagonalBranch: false,
            obstacles: branchObstacles,
            xzBounds: zAtticBounds,
            roofEnvelope: atticRoof,
            footprintContains,
            interiorCorridorSpines: zAtticSpines,
            cavityContext,
            plenumLocation,
            skipLayer2Cavity: true,
          })
          if (branchRoute.clashes.length > 0) {
            branchRoute = routeHvacDuctRun({
              from: tapPt,
              to: branchToPos,
              plenumY: branchPlenumY,
              maxPlenumY: branchCustomPlenumY !== null ? Math.max(branchCustomPlenumY, branchMaxY ?? 0) : branchMaxY,
              ductHalfSpanM: branchHalfSpan,
              allowDiagonalBranch: false,
              obstacles: branchObstacles,
              xzBounds: zAtticBounds,
              roofEnvelope: atticRoof,
              footprintContains,
              interiorCorridorSpines: zAtticSpines,
              cavityContext,
              plenumLocation,
            })
          }
          const finalBranchPath: Vec3[] =
            isVaultPerimeterWallRegister &&
            Math.hypot(branchToPos[0] - regPos[0], branchToPos[2] - regPos[2]) > 0.02
              ? [...branchRoute.path, regPos]
              : branchRoute.path
          const branchPenetratesGarage =
            garagePolygons.length > 0 && pathCrossesAnyPolygon2D(finalBranchPath, garagePolygons, 0.25, levelH + 0.05)
          ductRuns.push({
            id: nextDuctId(),
            name: `${branchSized.diameterIn}" Supply Branch (${room.name}, ${cfmEach} CFM)`,
            system: 'supply-branch',
            shape: 'round',
            material: branchPenetratesGarage ? 'galvanized-sheet' : ductR >= 8 ? 'flex-r8' : 'flex-r6',
            width: branchSized.diameterIn,
            height: branchSized.diameterIn,
            diameter: branchSized.diameterIn,
            path: finalBranchPath,
            airflowCfm: cfmEach,
            velocityFpm: branchSized.velocityFpm,
            frictionRateInWgPer100Ft: branchSized.frictionRateInWgPer100Ft,
            insulationR: effectiveDuctR(finalBranchPath),
            sourceNodeId: tapTrunkId,
            targetNodeId: termId,
            showFramingClearances: true,
          })
        }

        // Bedroom transfer grille for closed-door pressure relief (Manual D) — snapped into interior partition wall
        if (room.category === 'bedroom') {
          const transferY = round2(Math.min(levelH - 0.3, 2.25))
          const strictTransferContains = hasFootprintGeometry
            ? (x: number, z: number) => isPointInsideBuildingFootprint(x, z, walls, rawRooms, 0.05)
            : undefined
          const transferConditionedPolys = rooms
            .filter((r) => r.category !== 'garage' && r.category !== 'exterior')
            .map((r) => r.polygon)
          const rayHitsConditionedRoom = (ox: number, oz: number, dx: number, dz: number): boolean => {
            for (let d = 0.25; d <= 12; d += 0.25) {
              const px = ox + dx * d
              const pz = oz + dz * d
              // Never tunnel through the exterior or an attached garage to reach a distant conditioned wing.
              if (strictTransferContains && !strictTransferContains(px, pz)) return false
              if (isInsideAnyGarage(px, pz)) return false
              if (transferConditionedPolys.some((poly) => pointInPolygon2D(px, pz, poly))) return true
            }
            return false
          }
          const transferOtherSideAllowed = (ox: number, oz: number): boolean => {
            if (strictTransferContains && !strictTransferContains(ox, oz)) return false
            if (isInsideAnyGarage(ox, oz)) return false
            for (const other of rooms) {
              if (other.id !== room.id && pointInPolygon2D(ox, oz, other.polygon)) {
                return (
                  other.category !== 'bathroom' &&
                  other.category !== 'laundry' &&
                  other.category !== 'garage' &&
                  other.category !== 'exterior'
                )
              }
            }
            // Unzoned pocket behind the wall (interior hallway vs. covered/screened porch): a transfer grille
            // must never vent a bedroom to open exterior space, so require conditioned rooms on all 4 sides.
            return (
              rayHitsConditionedRoom(ox, oz, 1, 0) &&
              rayHitsConditionedRoom(ox, oz, -1, 0) &&
              rayHitsConditionedRoom(ox, oz, 0, 1) &&
              rayHitsConditionedRoom(ox, oz, 0, -1)
            )
          }
          const transferSnap =
            walls.length > 0
              ? snapPointToRoomWall(room, walls, transferY, 0.05, strictTransferContains, transferOtherSideAllowed)
              : {
                  position: [
                    clampToSpan(room.centroid[0] - 0.6, zIndoorBounds.minX, zIndoorBounds.maxX),
                    transferY,
                    clampToSpan(room.centroid[1], zIndoorBounds.minZ, zIndoorBounds.maxZ),
                  ] as Vec3,
                  rotation: 0,
                  matchedWall: false,
                }
          terminals.push({
            id: nextTermId(),
            name: `${room.name} Return Transfer Grille`,
            terminalKind: 'transfer-grille',
            position: transferSnap.matchedWall
              ? transferSnap.position
              : [
                  clampToSpan(transferSnap.position[0], zIndoorBounds.minX, zIndoorBounds.maxX),
                  transferSnap.position[1],
                  clampToSpan(transferSnap.position[2], zIndoorBounds.minZ, zIndoorBounds.maxZ),
                ],
            rotation: transferSnap.rotation,
            roomName: room.name,
            designCfm: loadRow.designCfm,
            neckSizeIn: 8,
            throwFt: 0,
          })
        }
      }

      // Reconcile primary & secondary supply trunk CFM/dimensions to actual tapped branches (or prune if unused)
      if (oppTrunkId && oppTrunkIdx >= 0 && ductRuns[oppTrunkIdx]?.id === oppTrunkId) {
        const tappedBranches = ductRuns.slice(ductStartIdx).filter((d) => d.sourceNodeId === oppTrunkId)
        if (tappedBranches.length === 0) {
          ductRuns.splice(oppTrunkIdx, 1)
        } else {
          const actualOppCfm = Math.max(
            100,
            Math.round(tappedBranches.reduce((sum, b) => sum + b.airflowCfm, 0)),
          )
          const recSize = sizeDuctForCfm({
            cfm: actualOppCfm,
            shape: 'rectangular',
            material: 'galvanized-sheet',
            isTrunk: true,
            isReturn: false,
            occupancy,
            maxHeightIn: occupancy === 'commercial' ? 12 : 8,
          })
          const oppRun = ductRuns[oppTrunkIdx]!
          ductRuns[oppTrunkIdx] = {
            ...oppRun,
            name: `${zPrefix}${recSize.widthIn}"x${recSize.heightIn}" Secondary Supply Trunk (${actualOppCfm} CFM)`,
            width: recSize.widthIn,
            height: recSize.heightIn,
            diameter: recSize.diameterIn,
            airflowCfm: actualOppCfm,
            velocityFpm: recSize.velocityFpm,
            frictionRateInWgPer100Ft: recSize.frictionRateInWgPer100Ft,
          }

          if (supplyTrunkIdx >= 0 && ductRuns[supplyTrunkIdx]?.id === supplyTrunkId) {
            const primaryBranches = ductRuns.slice(ductStartIdx).filter((d) => d.sourceNodeId === supplyTrunkId)
            const rawPrimarySum =
              primaryBranches.length > 0
                ? primaryBranches.reduce((sum, b) => sum + b.airflowCfm, 0)
                : zLoad.designTotalCfm - actualOppCfm
            const actualPrimaryCfm = Math.max(100, Math.round(rawPrimarySum))
            const priSize = sizeDuctForCfm({
              cfm: actualPrimaryCfm,
              shape: 'rectangular',
              material: 'galvanized-sheet',
              isTrunk: true,
              isReturn: false,
              occupancy,
              maxHeightIn: occupancy === 'commercial' ? 12 : 8,
            })
            const priRun = ductRuns[supplyTrunkIdx]!
            ductRuns[supplyTrunkIdx] = {
              ...priRun,
              name: `${zPrefix}${priSize.widthIn}"x${priSize.heightIn}" Main Supply Trunk (${actualPrimaryCfm} CFM)`,
              width: priSize.widthIn,
              height: priSize.heightIn,
              diameter: priSize.diameterIn,
              airflowCfm: actualPrimaryCfm,
              velocityFpm: priSize.velocityFpm,
              frictionRateInWgPer100Ft: priSize.frictionRateInWgPer100Ft,
            }
          }
        }
      }

      // Reserve this zone's supply trunks & branches on occupancy and append them as return-routing
      // obstacles so tight soffit return trunks never collide with same-zone supply runs (`HVC-B4`/`HVC-C1`).
      const zoneSupplyDucts = ductRuns
        .slice(ductStartIdx)
        .filter((d) => d.system === 'supply-trunk' || d.system === 'supply-branch')
      if (zoneSupplyDucts.length > 0) {
        reservePlannedSpecsOnOccupancy(levelOccupancy, [], [], zoneSupplyDucts)
      }
      const retRoutingObstacles: HvacObstacle[] =
        !zUseTrueAtticPlenum && zoneSupplyDucts.length > 0
          ? [...zObstacles, ...plannedSpecsToObstacles([], [], zoneSupplyDucts)]
          : zObstacles

      // Central Return Grille + Return Trunk back to Return Plenum (IMC 601 / IMC 601.5 / IRC M1602.2)
      const vaultedPolygons = vaultedObstacleBoxes.map((vv) => vv.polygon)
      const isRoomVaulted = (r: (typeof zRooms)[number]): boolean =>
        vaultedPolygons.some(
          (vp) =>
            pointInPolygon2D(r.centroid[0], r.centroid[1], vp) ||
            r.polygon.some(([vx, vz]) =>
              pointInPolygon2D(
                vx + (r.centroid[0] - vx) * 0.2,
                vz + (r.centroid[1] - vz) * 0.2,
                vp,
              ),
            ),
        )
      const baseEligibleReturnRooms = zRooms
        .filter(
          (r) =>
            isOpenConceptLivingKitchenRoom(r.name, r.category) ||
            evaluatePlacementCandidate(
              [IMC_PROHIBITED_RETURN_ZONES_RULE],
              {
                kind: 'return-grille',
                pos: [r.centroid[0], Math.min(levelH - 0.04, 2.2), r.centroid[1]],
                roomCategory: r.category,
                ceilingHeightM: levelH,
              },
              'placement',
            ).legal,
        )
        .sort((a, b) => {
          const rank = (r: (typeof zRooms)[number]) =>
            r.category === 'hallway'
              ? 3
              : r.category === 'living'
                ? 2
                : r.category === 'bedroom'
                  ? 0.2
                  : /laundry|utility|mud|pantry|closet/i.test(r.name)
                    ? 0.35
                    : isOpenConceptLivingKitchenRoom(r.name, r.category)
                      ? 1.4
                      : 1.5
          return rank(b) - rank(a)
        })
      const nonVaultedReturnRooms = baseEligibleReturnRooms.filter((r) => !isRoomVaulted(r))
      const eligibleReturnRooms =
        nonVaultedReturnRooms.length > 0 ? nonVaultedReturnRooms : baseEligibleReturnRooms
      const placedReturnGrille = detectedFurnishingItems.find(
        (it) =>
          !adoptedFurnishingIds.has(it.sourceId) &&
          it.role.role === 'terminal' &&
          it.role.terminalKind === 'return-grille' &&
          eligibleReturnRooms.some((er) => pointInPolygon2D(it.position[0], it.position[2], er.polygon)),
      )
      const isSynthesizedCorridor = eligibleReturnRooms.length === 0
      const returnCandidates: Array<{
        name: string
        polygon: ReadonlyArray<readonly [number, number]>
        centroid: readonly [number, number]
      }> =
        eligibleReturnRooms.length > 0
          ? eligibleReturnRooms
          : [
              {
                name: 'Common Corridor',
                polygon: [
                  [zIndoorBounds.minX, zIndoorBounds.minZ],
                  [zIndoorBounds.maxX, zIndoorBounds.minZ],
                  [zIndoorBounds.maxX, zIndoorBounds.maxZ],
                  [zIndoorBounds.minX, zIndoorBounds.maxZ],
                ] as const,
                centroid: [
                  round2((zIndoorBounds.minX + zIndoorBounds.maxX) / 2),
                  round2((zIndoorBounds.minZ + zIndoorBounds.maxZ) / 2),
                ] as const,
              },
            ]

      const retGrilleY =
        plenumLocation === 'attic' || zSys === 'rooftop-package'
          ? round2(levelH - 0.04)
          : round2(Math.min(levelH - 0.35, 2.2))
      const retMinClear = Math.max(0.42, retClashSpan.horizontal + 0.08)
      const retMaxY = maxPlenumYFor(retHalfV, zBestRetRoofY)
      const retCeilingObstacles =
        plenumLocation === 'attic'
          ? zObstacles.filter((o) => o.box.maxY >= retGrilleY - retClashSpan.vertical - 0.05)
          : zObstacles
      const isInsideProhibitedOverlap = (px: number, pz: number): boolean =>
        prohibitedReturnRooms.some((pr) => pointInPolygon2D(px, pz, pr.polygon))
      const isClearOfProhibitedCorridorMargin = (px: number, pz: number): boolean => {
        if (isInsideProhibitedOverlap(px, pz)) return false
        const m = 0.08
        return (
          !isInsideProhibitedOverlap(px + m, pz) &&
          !isInsideProhibitedOverlap(px - m, pz) &&
          !isInsideProhibitedOverlap(px, pz + m) &&
          !isInsideProhibitedOverlap(px, pz - m)
        )
      }

      let chosenRetRoom = returnCandidates[0]!
      let chosenRetPos: Vec3 = [
        clampToSpan(chosenRetRoom.centroid[0], zIndoorBounds.minX, zIndoorBounds.maxX),
        retGrilleY,
        clampToSpan(chosenRetRoom.centroid[1], zIndoorBounds.minZ, zIndoorBounds.maxZ),
      ]
      let chosenRetRoute: ReturnType<typeof routeHvacDuctRun> | null = null
      let chosenInProhibited = true
      let hasValidReturnSpot = !isSynthesizedCorridor

      if (placedReturnGrille && placedReturnGrille.role.role === 'terminal') {
        adoptedFurnishingIds.add(placedReturnGrille.sourceId)
        const prRoom =
          eligibleReturnRooms.find((er) =>
            pointInPolygon2D(placedReturnGrille.position[0], placedReturnGrille.position[2], er.polygon),
          ) ?? chosenRetRoom
        chosenRetRoom = prRoom
        chosenRetPos = placedReturnGrille.position
        const retDuctStartY = !zUseTrueAtticPlenum
          ? round2(Math.min(chosenRetPos[1], levelH - retHalfV - flatSoffitMarginM))
          : chosenRetPos[1]
        const effRetMaxY = !zUseTrueAtticPlenum
          ? round2(Math.min(retMaxY ?? Number.POSITIVE_INFINITY, levelH - retHalfV - flatSoffitMarginM))
          : retMaxY
        chosenRetRoute = routeHvacDuctRun({
          from: [chosenRetPos[0], retDuctStartY, chosenRetPos[2]],
          to: returnPlenumPos,
          plenumY: effRetMaxY !== undefined ? Math.min(retPlenumY, effRetMaxY) : retPlenumY,
          maxPlenumY: effRetMaxY,
          ductHalfSpanM: retClashSpan,
          allowDiagonalBranch: false,
          obstacles: retRoutingObstacles,
          xzBounds: zAtticBounds,
          roofEnvelope: atticRoof,
          footprintContains,
          interiorCorridorSpines: zAtticSpines,
          cavityContext,
          plenumLocation,
        })
        chosenInProhibited = false
        hasValidReturnSpot = true
      }

      const cookingAppliancesXZ: Array<readonly [number, number]> = detectedFurnishingItems
        .filter((it) => it.role.role === 'kitchen-range' || (it.role.role === 'equipment' && it.role.equipmentKind === 'range-hood'))
        .map((it) => [it.position[0], it.position[2]] as const)
      const retIndoorInGarage = mechRoom?.category === 'garage'
      let retRoomChecks = 0
      for (const candRoom of placedReturnGrille ? [] : returnCandidates) {
        let retBaseX = candRoom.centroid[0]
        let retBaseZ = pointInPolygon2D(retBaseX, candRoom.centroid[1] + 0.35, candRoom.polygon)
          ? candRoom.centroid[1] + 0.35
          : candRoom.centroid[1]
        // IMC 601.5 Exception 5: keep open-concept living/kitchen return >= 10 ft (3.05m) from cooking appliances when room permits
        if (cookingAppliancesXZ.length > 0 && isOpenConceptLivingKitchenRoom(candRoom.name, 'kitchen')) {
          const nearCook = cookingAppliancesXZ.find(([kx, kz]) => Math.hypot(retBaseX - kx, retBaseZ - kz) < 3.05)
          if (nearCook) {
            let bestPt: [number, number] | null = null
            let bestDist = 0
            for (const [vx, vz] of candRoom.polygon) {
              const tx = round2(candRoom.centroid[0] + (vx - candRoom.centroid[0]) * 0.65)
              const tz = round2(candRoom.centroid[1] + (vz - candRoom.centroid[1]) * 0.65)
              if (!pointInPolygon2D(tx, tz, candRoom.polygon)) continue
              const minD = Math.min(...cookingAppliancesXZ.map(([kx, kz]) => Math.hypot(tx - kx, tz - kz)))
              if (minD > bestDist) {
                bestDist = minD
                bestPt = [tx, tz]
              }
            }
            if (bestPt && bestDist > Math.hypot(retBaseX - nearCook[0], retBaseZ - nearCook[1])) {
              retBaseX = bestPt[0]
              retBaseZ = bestPt[1]
            }
          }
        }
        const retAtticReqRoofY = round2(retPlenumY + retHalfV + 0.165)
        const retRoofConstraint =
          zUseTrueAtticPlenum && atticRoof && !atticRoof.isFlatRoof
            ? {
                roof: atticRoof,
                requiredTopY: retAtticReqRoofY,
                preferRidgeWeight: 8,
                footprintHalfW: retClashSpan.horizontal,
                footprintHalfD: retClashSpan.horizontal,
              }
            : undefined
        let spotRes = findClearSpotForRiser({
          baseX: retBaseX,
          baseZ: retBaseZ,
          y0: retGrilleY,
          y1: retPlenumY,
          clashSpan: retClashSpan,
          obstacles: retRoutingObstacles,
          bounds: zBounds,
          minFloorClearanceM: retMinClear,
          insidePolygon: candRoom.polygon,
          excludePolygons:
            nonVaultedReturnRooms.length > 0
              ? [...prohibitedReturnPolygons, ...vaultedPolygons]
              : prohibitedReturnPolygons,
          floorObstacles: retCeilingObstacles,
          roofConstraint: retRoofConstraint,
        })

        if (isSynthesizedCorridor && (!spotRes.foundValid || !isClearOfProhibitedCorridorMargin(spotRes.spot[0], spotRes.spot[1]))) {
          const spanX = zIndoorBounds.maxX - zIndoorBounds.minX
          const spanZ = zIndoorBounds.maxZ - zIndoorBounds.minZ
          if (spanX > 0.25 && spanZ > 0.25) {
            let seedSpot: [number, number] | null = null
            let bestSeedDist = Infinity
            const steps = 9
            for (let ix = 1; ix <= steps; ix++) {
              for (let iz = 1; iz <= steps; iz++) {
                const gx = round2(zIndoorBounds.minX + (spanX * ix) / (steps + 1))
                const gz = round2(zIndoorBounds.minZ + (spanZ * iz) / (steps + 1))
                if (!isClearOfProhibitedCorridorMargin(gx, gz)) continue
                const dist = Math.hypot(gx - candRoom.centroid[0], gz - candRoom.centroid[1])
                if (dist < bestSeedDist) {
                  bestSeedDist = dist
                  seedSpot = [gx, gz]
                }
              }
            }
            if (seedSpot) {
              retBaseX = seedSpot[0]
              retBaseZ = seedSpot[1]
              spotRes = findClearSpotForRiser({
                baseX: retBaseX,
                baseZ: retBaseZ,
                y0: retGrilleY,
                y1: retPlenumY,
                clashSpan: retClashSpan,
                obstacles: retRoutingObstacles,
                bounds: zBounds,
                minFloorClearanceM: retMinClear,
                insidePolygon: candRoom.polygon,
                excludePolygons:
                  nonVaultedReturnRooms.length > 0
                    ? [...prohibitedReturnPolygons, ...vaultedPolygons]
                    : prohibitedReturnPolygons,
                floorObstacles: retCeilingObstacles,
                roofConstraint: retRoofConstraint,
              })
            }
          }
        }

        const snappedRet = zUseTrueAtticPlenum
          ? snapRiserToJoistBay(spotRes.spot, retClashSpan.horizontal * 2, levelJoistGrid, candRoom.polygon)
          : null
        const snappedRetRafterOk =
          snappedRet !== null &&
          (!retRoofConstraint ||
            minRafterBottomYOverFootprint(
              retRoofConstraint.roof,
              snappedRet.positionXZ[0],
              snappedRet.positionXZ[1],
              retClashSpan.horizontal,
              retClashSpan.horizontal,
            ) >=
              retAtticReqRoofY - 0.14)
        const snappedRetClear =
          snappedRet !== null &&
          snappedRetRafterOk &&
          pointInPolygon2D(snappedRet.positionXZ[0], snappedRet.positionXZ[1], candRoom.polygon) &&
          !isInsideProhibitedOverlap(snappedRet.positionXZ[0], snappedRet.positionXZ[1]) &&
          !(
            nonVaultedReturnRooms.length > 0 &&
            vaultedPolygons.some((vp) => pointInPolygon2D(snappedRet.positionXZ[0], snappedRet.positionXZ[1], vp))
          ) &&
          detectHvacClashes(
            [
              [snappedRet.positionXZ[0], retGrilleY, snappedRet.positionXZ[1]],
              [snappedRet.positionXZ[0], retPlenumY, snappedRet.positionXZ[1]],
            ],
            retRoutingObstacles,
            retClashSpan,
          ).length <= spotRes.riserClashes &&
          minClearanceToObstaclesXZ(snappedRet.positionXZ[0], snappedRet.positionXZ[1], retCeilingObstacles) >=
            Math.min(retMinClear, spotRes.floorClear - 1e-3)
        const finalRetXZ = snappedRetClear ? snappedRet!.positionXZ : spotRes.spot
        const candPos: Vec3 = [finalRetXZ[0], retGrilleY, finalRetXZ[1]]
        const inProhibited = isSynthesizedCorridor
          ? !spotRes.foundValid || !isClearOfProhibitedCorridorMargin(candPos[0], candPos[2])
          : isInsideProhibitedOverlap(candPos[0], candPos[2])
        if (isSynthesizedCorridor && inProhibited) continue

        // Under flat roofs or lower stories (!zUseTrueAtticPlenum), start the return-trunk duct
        // below the ceiling/flat-roof joist band (topY <= levelH - 0.19) so wide rectangular elbows
        // never poke upward into flat-roof steps or floor joists.
        const retDuctStartY = !zUseTrueAtticPlenum
          ? round2(Math.min(retGrilleY, levelH - retHalfV - flatSoffitMarginM))
          : retGrilleY
        const effRetMaxY = !zUseTrueAtticPlenum
          ? round2(Math.min(retMaxY ?? Number.POSITIVE_INFINITY, levelH - retHalfV - flatSoffitMarginM))
          : retMaxY
        const candRoute = routeHvacDuctRun({
          from: [candPos[0], retDuctStartY, candPos[2]],
          to: returnPlenumPos,
          plenumY: effRetMaxY !== undefined ? Math.min(retPlenumY, effRetMaxY) : retPlenumY,
          maxPlenumY: effRetMaxY,
          ductHalfSpanM: retClashSpan,
          allowDiagonalBranch: false,
          obstacles: retRoutingObstacles,
          xzBounds: zAtticBounds,
          roofEnvelope: atticRoof,
          footprintContains,
          interiorCorridorSpines: zAtticSpines,
          cavityContext,
          plenumLocation,
          skipLayer2Cavity: true,
        })
        const candRoofSafe =
          !atticRoof ||
          (pathClearOfRoof(candRoute.path, atticRoof, retHalfV, 0.14, retHalfX) &&
            pathClearOfCeilingJoists(candRoute.path, atticRoof, retHalfV, retHalfX))
        const prevRoofSafe = chosenRetRoute
          ? !atticRoof ||
            (pathClearOfRoof(chosenRetRoute.path, atticRoof, retHalfV, 0.14, retHalfX) &&
              pathClearOfCeilingJoists(chosenRetRoute.path, atticRoof, retHalfV, retHalfX))
          : false
        const candConcealedOk =
          !zUseTrueAtticPlenum ||
          !atticRoof ||
          atticRoof.isFlatRoof ||
          walls.length === 0 ||
          pathClearOfOpenRoomHang(candRoute.path, walls, levelH, { footprintContains })
        const prevConcealedOk = chosenRetRoute
          ? !zUseTrueAtticPlenum ||
            !atticRoof ||
            atticRoof.isFlatRoof ||
            walls.length === 0 ||
            pathClearOfOpenRoomHang(chosenRetRoute.path, walls, levelH, { footprintContains })
          : false
        const candCrossesGarage = !retIndoorInGarage && pathCrossesPolygons2D(candRoute.path, garagePolygons)
        const prevCrossesGarage =
          chosenRetRoute ? !retIndoorInGarage && pathCrossesPolygons2D(chosenRetRoute.path, garagePolygons) : true
        const better =
          !chosenRetRoute ||
          (chosenInProhibited && !inProhibited) ||
          (chosenInProhibited === inProhibited &&
            ((!prevRoofSafe && candRoofSafe) ||
              (prevRoofSafe === candRoofSafe &&
                ((prevCrossesGarage && !candCrossesGarage) ||
                  (prevCrossesGarage === candCrossesGarage &&
                    (candRoute.clashes.length < chosenRetRoute.clashes.length ||
                      (candRoute.clashes.length === chosenRetRoute.clashes.length &&
                        !prevConcealedOk &&
                        candConcealedOk)))))))
        if (better) {
          chosenRetRoom = candRoom
          chosenRetPos = candPos
          chosenRetRoute = candRoute
          chosenInProhibited = inProhibited
          hasValidReturnSpot = true
        }
        if (!inProhibited && candRoofSafe && !candCrossesGarage && candRoute.clashes.length === 0 && candConcealedOk) break
      }
      void retRoomChecks
      if (chosenRetRoute && chosenRetRoute.clashes.length > 0 && !placedReturnGrille) {
        const retDuctStartY = !zUseTrueAtticPlenum
          ? round2(Math.min(retGrilleY, levelH - retHalfV - flatSoffitMarginM))
          : retGrilleY
        const effRetMaxY = !zUseTrueAtticPlenum
          ? round2(Math.min(retMaxY ?? Number.POSITIVE_INFINITY, levelH - retHalfV - flatSoffitMarginM))
          : retMaxY
        const l2Ret = routeHvacDuctRun({
          from: [chosenRetPos[0], retDuctStartY, chosenRetPos[2]],
          to: returnPlenumPos,
          plenumY: effRetMaxY !== undefined ? Math.min(retPlenumY, effRetMaxY) : retPlenumY,
          maxPlenumY: effRetMaxY,
          ductHalfSpanM: retClashSpan,
          allowDiagonalBranch: false,
          obstacles: retRoutingObstacles,
          xzBounds: zAtticBounds,
          roofEnvelope: atticRoof,
          footprintContains,
          interiorCorridorSpines: zAtticSpines,
          cavityContext,
          plenumLocation,
        })
        const prevRoofOk =
          !atticRoof ||
          (pathClearOfRoof(chosenRetRoute.path, atticRoof, retHalfV, 0.14, retHalfX) &&
            pathClearOfCeilingJoists(chosenRetRoute.path, atticRoof, retHalfV, retHalfX))
        const l2RoofOk =
          !atticRoof ||
          (pathClearOfRoof(l2Ret.path, atticRoof, retHalfV, 0.14, retHalfX) &&
            pathClearOfCeilingJoists(l2Ret.path, atticRoof, retHalfV, retHalfX))
        const prevGarage = !retIndoorInGarage && pathCrossesPolygons2D(chosenRetRoute.path, garagePolygons)
        const l2Garage = !retIndoorInGarage && pathCrossesPolygons2D(l2Ret.path, garagePolygons)
        if (
          (l2RoofOk || !prevRoofOk) &&
          (!l2Garage || prevGarage) &&
          l2Ret.clashes.length < chosenRetRoute.clashes.length
        ) {
          chosenRetRoute = l2Ret
        }
      }

      // Closed-loop ACCA Manual D low-profile attic return trunk adaptation:
      // When a 10" return trunk cannot clear a shallow cross-gable throat above ceiling joists without
      // dropping into an exposed room soffit hang, flatten the return aspect ratio to `maxHeightIn: 8`
      // (matching residential supply trunk height) while preserving <= 0.08 in. w.g./100ft & <= 700 FPM.
      let activeRetTrunkSize = returnTrunkSize
      let activeRetClashSpan = retClashSpan
      if (
        zUseTrueAtticPlenum &&
        occupancy !== 'commercial' &&
        returnTrunkSize.heightIn > 8 &&
        chosenRetRoute &&
        atticRoof &&
        !atticRoof.isFlatRoof &&
        walls.length > 0 &&
        (!pathClearOfOpenRoomHang(chosenRetRoute.path, walls, levelH, { footprintContains }) ||
          chosenRetRoute.clashes.length > 0 ||
          !pathClearOfRoof(chosenRetRoute.path, atticRoof, retHalfV, 0.14, retHalfX) ||
          !pathClearOfCeilingJoists(chosenRetRoute.path, atticRoof, retHalfV, retHalfX))
      ) {
        const lpBaseJoistTopY =
          atticRoof.joistPlanes && atticRoof.joistPlanes.length > 0
            ? Math.min(...atticRoof.joistPlanes.map((jp) => jp.joistTopY))
            : levelH + ceilingJoistClearM
        const curRetCrossesGarage = !retIndoorInGarage && pathCrossesPolygons2D(chosenRetRoute.path, garagePolygons)
        for (const candMaxH of [8, 6] as const) {
          if (returnTrunkSize.heightIn <= candMaxH) continue
          const lowProfSize = sizeDuctForCfm({
            cfm: zLoad.designTotalCfm,
            shape: 'rectangular',
            material: 'galvanized-sheet',
            isTrunk: true,
            isReturn: true,
            occupancy,
            maxHeightIn: candMaxH,
          })
          const lpHalfX = Math.max(0.12, (lowProfSize.widthIn * 0.0254) / 2 + zDuctPadM)
          const lpHalfV = Math.max(0.05, (lowProfSize.heightIn * 0.0254) / 2 + zDuctPadM)
          const lpSpan = { horizontal: lpHalfX, vertical: lpHalfV }
          const lpPlenumY = round2(lpBaseJoistTopY + lpHalfV + 0.012)
          const lpMaxY = maxPlenumYFor(lpHalfV, zBestRetRoofY)
          const lpRoute = routeHvacDuctRun({
            from: [chosenRetPos[0], retGrilleY, chosenRetPos[2]],
            to: returnPlenumPos,
            plenumY: lpMaxY !== undefined ? Math.min(lpPlenumY, lpMaxY) : lpPlenumY,
            maxPlenumY: lpMaxY,
            ductHalfSpanM: lpSpan,
            allowDiagonalBranch: false,
            obstacles: retRoutingObstacles,
            xzBounds: zAtticBounds,
            roofEnvelope: atticRoof,
            footprintContains,
            interiorCorridorSpines: zAtticSpines,
            cavityContext,
            plenumLocation,
            skipLayer2Cavity: true,
          })
          const lpRoofSafe =
            pathClearOfRoof(lpRoute.path, atticRoof, lpHalfV, 0.14, lpHalfX) &&
            pathClearOfCeilingJoists(lpRoute.path, atticRoof, lpHalfV, lpHalfX)
          const lpConcealedOk = pathClearOfOpenRoomHang(lpRoute.path, walls, levelH, { footprintContains })
          const lpCrossesGarage = !retIndoorInGarage && pathCrossesPolygons2D(lpRoute.path, garagePolygons)
          if (lpRoofSafe && (!lpCrossesGarage || curRetCrossesGarage) && lpRoute.clashes.length === 0 && lpConcealedOk) {
            chosenRetRoute = lpRoute
            activeRetTrunkSize = lowProfSize
            activeRetClashSpan = lpSpan
            const plIdx = plenums.findIndex((p) => p.id === returnPlenumId)
            if (plIdx !== -1) {
              plenums[plIdx] = {
                ...plenums[plIdx]!,
                name: `${zPrefix}Return Plenum (${lowProfSize.widthIn}"x${lowProfSize.heightIn}")`,
                widthIn: lowProfSize.widthIn,
                heightIn: lowProfSize.heightIn,
              }
            }
            break
          }
        }
      }

      const appendReturnBootEntry = (
        rawPath: ReadonlyArray<Vec3>,
        obsList: ReadonlyArray<HvacObstacle>,
        span: { horizontal: number; vertical: number },
      ): Vec3[] => {
        const out: Vec3[] = [...rawPath]
        if (zSys !== 'rooftop-package') {
          const bootEntry: Vec3 = [indoorPos[0], returnPlenumPos[1], indoorPos[2]]
          const lastPt = out[out.length - 1]
          if (lastPt && Math.hypot(bootEntry[0] - lastPt[0], bootEntry[2] - lastPt[2]) > 0.05) {
            const dx = Math.abs(bootEntry[0] - lastPt[0])
            const dz = Math.abs(bootEntry[2] - lastPt[2])
            if (dx > 0.02 && dz > 0.02) {
              const cornerX: Vec3 = [bootEntry[0], lastPt[1], lastPt[2]]
              const cornerZ: Vec3 = [lastPt[0], lastPt[1], bootEntry[2]]
              if (detectHvacClashes([lastPt, cornerX, bootEntry], obsList, span).length === 0) {
                out.push(cornerX, bootEntry)
              } else if (detectHvacClashes([lastPt, cornerZ, bootEntry], obsList, span).length === 0) {
                out.push(cornerZ, bootEntry)
              }
            } else if (detectHvacClashes([lastPt, bootEntry], obsList, span).length === 0) {
              out.push(bootEntry)
            }
          }
        }
        return out
      }

      // Closed-loop ACCA Manual D Dual-Parallel Half-CFM Return Trunk Split:
      // When a high-CFM zone (>= 700 CFM) cannot fit a single wide rectangular return trunk (e.g., 32"x8" capped
      // by Manual D's 4:1 aspect ratio) beneath a shallow intersecting cross-gable throat without clashing with
      // rafters or dropping below the ceiling plane, split the return airflow across two parallel half-CFM Manual D
      // return trunks (e.g., 2 x 600 CFM -> 16"x8" or 22"x6") feeding the shared return plenum.
      let dualParallelReturns:
        | {
            g1: { room: (typeof returnCandidates)[number]; pos: Vec3; cfm: number; size: ReturnType<typeof sizeDuctForCfm>; path: Vec3[] }
            g2: { room: (typeof returnCandidates)[number]; pos: Vec3; cfm: number; size: ReturnType<typeof sizeDuctForCfm>; path: Vec3[] }
          }
        | null = null
      const singleRetStillFails =
        Boolean(chosenRetRoute) &&
        Boolean(atticRoof) &&
        !atticRoof!.isFlatRoof &&
        walls.length > 0 &&
        (!pathClearOfOpenRoomHang(chosenRetRoute!.path, walls, levelH, { footprintContains }) ||
          chosenRetRoute!.clashes.length > 0 ||
          !pathClearOfRoof(
            chosenRetRoute!.path,
            atticRoof!,
            activeRetClashSpan.vertical,
            0.14,
            activeRetClashSpan.horizontal,
          ) ||
          !pathClearOfCeilingJoists(
            chosenRetRoute!.path,
            atticRoof!,
            activeRetClashSpan.vertical,
            activeRetClashSpan.horizontal,
          ))
      if (
        hasValidReturnSpot &&
        !placedReturnGrille &&
        zUseTrueAtticPlenum &&
        occupancy !== 'commercial' &&
        zLoad.designTotalCfm >= 700 &&
        singleRetStillFails &&
        atticRoof &&
        Boolean(atticRoof.hasCrossGables)
      ) {
        const cfm1 = Math.ceil(zLoad.designTotalCfm / 2)
        const cfm2 = zLoad.designTotalCfm - cfm1
        const lpBaseJoistTopY =
          atticRoof.joistPlanes && atticRoof.joistPlanes.length > 0
            ? Math.min(...atticRoof.joistPlanes.map((jp) => jp.joistTopY))
            : levelH + ceilingJoistClearM
        const curRetCrossesGarage =
          chosenRetRoute ? !retIndoorInGarage && pathCrossesPolygons2D(chosenRetRoute.path, garagePolygons) : false
        const primaryRooms = [
          chosenRetRoom,
          ...returnCandidates.filter((r) => r.name !== chosenRetRoom.name),
        ].slice(0, 2)

        for (const candMaxH of [8, 6] as const) {
          if (dualParallelReturns) break
          const size1 = sizeDuctForCfm({
            cfm: cfm1,
            shape: 'rectangular',
            material: 'galvanized-sheet',
            isTrunk: true,
            isReturn: true,
            occupancy,
            maxHeightIn: candMaxH,
          })
          const size2 = sizeDuctForCfm({
            cfm: cfm2,
            shape: 'rectangular',
            material: 'galvanized-sheet',
            isTrunk: true,
            isReturn: true,
            occupancy,
            maxHeightIn: candMaxH,
          })
          const sp1 = {
            horizontal: Math.max(0.12, (size1.widthIn * 0.0254) / 2 + zDuctPadM),
            vertical: Math.max(0.05, (size1.heightIn * 0.0254) / 2 + zDuctPadM),
          }
          const sp2 = {
            horizontal: Math.max(0.12, (size2.widthIn * 0.0254) / 2 + zDuctPadM),
            vertical: Math.max(0.05, (size2.heightIn * 0.0254) / 2 + zDuctPadM),
          }
          const py1 = round2(lpBaseJoistTopY + sp1.vertical + 0.012)
          const py2 = round2(lpBaseJoistTopY + sp2.vertical + 0.012)
          const my1 = maxPlenumYFor(sp1.vertical, zBestRetRoofY)
          const my2 = maxPlenumYFor(sp2.vertical, zBestRetRoofY)

          for (const room1 of primaryRooms) {
            if (dualParallelReturns) break
            let pos1: Vec3
            if (room1.name === chosenRetRoom.name) {
              pos1 = chosenRetPos
            } else {
              const reqY1 = round2(py1 + sp1.vertical + 0.165)
              const spot1 = findClearSpotForRiser({
                baseX: room1.centroid[0],
                baseZ: room1.centroid[1],
                y0: retGrilleY,
                y1: py1,
                clashSpan: sp1,
                obstacles: retRoutingObstacles,
                bounds: zBounds,
                minFloorClearanceM: Math.max(0.36, sp1.horizontal + 0.08),
                insidePolygon: room1.polygon,
                excludePolygons:
                  nonVaultedReturnRooms.length > 0
                    ? [...prohibitedReturnPolygons, ...vaultedPolygons]
                    : prohibitedReturnPolygons,
                floorObstacles: retCeilingObstacles,
                roofConstraint: {
                  roof: atticRoof,
                  requiredTopY: reqY1,
                  preferRidgeWeight: 8,
                  footprintHalfW: sp1.horizontal,
                  footprintHalfD: sp1.horizontal,
                },
              })
              if (isSynthesizedCorridor && (!spot1.foundValid || !isClearOfProhibitedCorridorMargin(spot1.spot[0], spot1.spot[1]))) {
                continue
              }
              if (!isSynthesizedCorridor && isInsideProhibitedOverlap(spot1.spot[0], spot1.spot[1])) continue
              if (
                cookingAppliancesXZ.length > 0 &&
                isOpenConceptLivingKitchenRoom(room1.name, 'kitchen') &&
                cookingAppliancesXZ.some(([kx, kz]) => Math.hypot(spot1.spot[0] - kx, spot1.spot[1] - kz) < 3.05)
              ) {
                continue
              }
              const snap1 = snapRiserToJoistBay(spot1.spot, sp1.horizontal * 2, levelJoistGrid, room1.polygon)
              const xz1 =
                snap1 &&
                pointInPolygon2D(snap1.positionXZ[0], snap1.positionXZ[1], room1.polygon) &&
                !isInsideProhibitedOverlap(snap1.positionXZ[0], snap1.positionXZ[1]) &&
                !(isSynthesizedCorridor && !isClearOfProhibitedCorridorMargin(snap1.positionXZ[0], snap1.positionXZ[1])) &&
                !(
                  cookingAppliancesXZ.length > 0 &&
                  isOpenConceptLivingKitchenRoom(room1.name, 'kitchen') &&
                  cookingAppliancesXZ.some(([kx, kz]) => Math.hypot(snap1.positionXZ[0] - kx, snap1.positionXZ[1] - kz) < 3.05)
                ) &&
                minRafterBottomYOverFootprint(atticRoof, snap1.positionXZ[0], snap1.positionXZ[1], sp1.horizontal, sp1.horizontal) >=
                  reqY1 - 0.14 &&
                detectHvacClashes(
                  [
                    [snap1.positionXZ[0], retGrilleY, snap1.positionXZ[1]],
                    [snap1.positionXZ[0], py1, snap1.positionXZ[1]],
                  ],
                  retRoutingObstacles,
                  sp1,
                ).length <= spot1.riserClashes
                  ? snap1.positionXZ
                  : spot1.spot
              pos1 = [xz1[0], retGrilleY, xz1[1]]
            }

            const r1 = routeHvacDuctRun({
              from: [pos1[0], retGrilleY, pos1[2]],
              to: returnPlenumPos,
              plenumY: my1 !== undefined ? Math.min(py1, my1) : py1,
              maxPlenumY: my1,
              ductHalfSpanM: sp1,
              allowDiagonalBranch: false,
              obstacles: retRoutingObstacles,
              xzBounds: zAtticBounds,
              roofEnvelope: atticRoof,
              footprintContains,
              interiorCorridorSpines: zAtticSpines,
              cavityContext,
              plenumLocation,
              skipLayer2Cavity: true,
            })
            const r1RoofOk =
              pathClearOfRoof(r1.path, atticRoof, sp1.vertical, 0.14, sp1.horizontal) &&
              pathClearOfCeilingJoists(r1.path, atticRoof, sp1.vertical, sp1.horizontal)
            const r1ConcOk = pathClearOfOpenRoomHang(r1.path, walls, levelH, { footprintContains })
            const r1Garage = !retIndoorInGarage && pathCrossesPolygons2D(r1.path, garagePolygons)
            if (!r1RoofOk || (r1Garage && !curRetCrossesGarage) || r1.clashes.length > 0 || !r1ConcOk) continue

            // Reserve Trunk #1 away from the shared return plenum collar (`> 0.65m` XZ) + `0.95m` grille separation
            const rawT1Obs = plannedSpecsToObstacles(
              [],
              [],
              [
                {
                  id: '__ret_split_1__',
                  name: 'Return Split 1',
                  system: 'return-trunk',
                  shape: 'rectangular',
                  material: 'galvanized-sheet',
                  width: size1.widthIn,
                  height: size1.heightIn,
                  diameter: size1.diameterIn,
                  path: r1.path,
                  airflowCfm: cfm1,
                  velocityFpm: size1.velocityFpm,
                  frictionRateInWgPer100Ft: size1.frictionRateInWgPer100Ft,
                  insulationR: 8,
                  showFramingClearances: true,
                },
              ],
            ).filter((o) => {
              const cx = (o.box.minX + o.box.maxX) / 2
              const cz = (o.box.minZ + o.box.maxZ) / 2
              return Math.hypot(cx - returnPlenumPos[0], cz - returnPlenumPos[2]) > 0.65
            })
            const grille1SepObs: HvacObstacle = {
              id: '__ret_grille_1_sep__',
              category: 'structural',
              label: 'Return Grille #1 Separation',
              box: {
                minX: pos1[0] - 0.95,
                maxX: pos1[0] + 0.95,
                minY: retGrilleY - 0.35,
                maxY: retGrilleY + 0.35,
                minZ: pos1[2] - 0.95,
                maxZ: pos1[2] + 0.95,
              },
            }
            const ret2Obstacles = [...retRoutingObstacles, ...rawT1Obs, grille1SepObs]
            const ret2CeilingObs = [...retCeilingObstacles, grille1SepObs]
            const secondaryRooms = [
              ...returnCandidates.filter((r) => r.name !== room1.name),
              room1,
            ].slice(0, 3)

            for (const room2 of secondaryRooms) {
              const seedX2 =
                room2.name === room1.name
                  ? round2(room2.centroid[0] + (pos1[0] <= room2.centroid[0] ? 1.35 : -1.35))
                  : room2.centroid[0]
              const seedZ2 =
                room2.name === room1.name
                  ? round2(room2.centroid[1] + (pos1[2] <= room2.centroid[1] ? 1.35 : -1.35))
                  : room2.centroid[1]
              const base2X = pointInPolygon2D(seedX2, seedZ2, room2.polygon) ? seedX2 : room2.centroid[0]
              const base2Z = pointInPolygon2D(seedX2, seedZ2, room2.polygon) ? seedZ2 : room2.centroid[1]
              const reqY2 = round2(py2 + sp2.vertical + 0.165)
              const spot2 = findClearSpotForRiser({
                baseX: base2X,
                baseZ: base2Z,
                y0: retGrilleY,
                y1: py2,
                clashSpan: sp2,
                obstacles: ret2Obstacles,
                bounds: zBounds,
                minFloorClearanceM: Math.max(0.36, sp2.horizontal + 0.08),
                insidePolygon: room2.polygon,
                excludePolygons:
                  nonVaultedReturnRooms.length > 0
                    ? [...prohibitedReturnPolygons, ...vaultedPolygons]
                    : prohibitedReturnPolygons,
                floorObstacles: ret2CeilingObs,
                roofConstraint: {
                  roof: atticRoof,
                  requiredTopY: reqY2,
                  preferRidgeWeight: 8,
                  footprintHalfW: sp2.horizontal,
                  footprintHalfD: sp2.horizontal,
                },
              })
              if (isSynthesizedCorridor && (!spot2.foundValid || !isClearOfProhibitedCorridorMargin(spot2.spot[0], spot2.spot[1]))) {
                continue
              }
              if (!isSynthesizedCorridor && isInsideProhibitedOverlap(spot2.spot[0], spot2.spot[1])) continue
              if (Math.hypot(spot2.spot[0] - pos1[0], spot2.spot[1] - pos1[2]) < 0.9) continue
              if (
                cookingAppliancesXZ.length > 0 &&
                isOpenConceptLivingKitchenRoom(room2.name, 'kitchen') &&
                cookingAppliancesXZ.some(([kx, kz]) => Math.hypot(spot2.spot[0] - kx, spot2.spot[1] - kz) < 3.05)
              ) {
                continue
              }
              const snap2 = snapRiserToJoistBay(spot2.spot, sp2.horizontal * 2, levelJoistGrid, room2.polygon)
              const xz2 =
                snap2 &&
                pointInPolygon2D(snap2.positionXZ[0], snap2.positionXZ[1], room2.polygon) &&
                !isInsideProhibitedOverlap(snap2.positionXZ[0], snap2.positionXZ[1]) &&
                !(isSynthesizedCorridor && !isClearOfProhibitedCorridorMargin(snap2.positionXZ[0], snap2.positionXZ[1])) &&
                !(
                  cookingAppliancesXZ.length > 0 &&
                  isOpenConceptLivingKitchenRoom(room2.name, 'kitchen') &&
                  cookingAppliancesXZ.some(([kx, kz]) => Math.hypot(snap2.positionXZ[0] - kx, snap2.positionXZ[1] - kz) < 3.05)
                ) &&
                Math.hypot(snap2.positionXZ[0] - pos1[0], snap2.positionXZ[1] - pos1[2]) >= 0.9 &&
                minRafterBottomYOverFootprint(atticRoof, snap2.positionXZ[0], snap2.positionXZ[1], sp2.horizontal, sp2.horizontal) >=
                  reqY2 - 0.14 &&
                detectHvacClashes(
                  [
                    [snap2.positionXZ[0], retGrilleY, snap2.positionXZ[1]],
                    [snap2.positionXZ[0], py2, snap2.positionXZ[1]],
                  ],
                  ret2Obstacles,
                  sp2,
                ).length <= spot2.riserClashes
                  ? snap2.positionXZ
                  : spot2.spot
              const pos2: Vec3 = [xz2[0], retGrilleY, xz2[1]]
              const r2 = routeHvacDuctRun({
                from: [pos2[0], retGrilleY, pos2[2]],
                to: returnPlenumPos,
                plenumY: my2 !== undefined ? Math.min(py2, my2) : py2,
                maxPlenumY: my2,
                ductHalfSpanM: sp2,
                allowDiagonalBranch: false,
                obstacles: ret2Obstacles,
                xzBounds: zAtticBounds,
                roofEnvelope: atticRoof,
                footprintContains,
                interiorCorridorSpines: zAtticSpines,
                cavityContext,
                plenumLocation,
                skipLayer2Cavity: true,
              })
              const r2RoofOk =
                pathClearOfRoof(r2.path, atticRoof, sp2.vertical, 0.14, sp2.horizontal) &&
                pathClearOfCeilingJoists(r2.path, atticRoof, sp2.vertical, sp2.horizontal)
              const r2ConcOk = pathClearOfOpenRoomHang(r2.path, walls, levelH, { footprintContains })
              const r2Garage = !retIndoorInGarage && pathCrossesPolygons2D(r2.path, garagePolygons)
              if (r2RoofOk && (!r2Garage || curRetCrossesGarage) && r2.clashes.length === 0 && r2ConcOk) {
                dualParallelReturns = {
                  g1: {
                    room: room1,
                    pos: pos1,
                    cfm: cfm1,
                    size: size1,
                    path: appendReturnBootEntry(r1.path, retRoutingObstacles, sp1),
                  },
                  g2: {
                    room: room2,
                    pos: pos2,
                    cfm: cfm2,
                    size: size2,
                    path: appendReturnBootEntry(r2.path, ret2Obstacles, sp2),
                  },
                }
                break
              }
            }
          }
        }
      }

      if (dualParallelReturns) {
        for (const [idx, leg] of [
          [1, dualParallelReturns.g1],
          [2, dualParallelReturns.g2],
        ] as const) {
          const gId = nextTermId()
          terminals.push({
            id: gId,
            name: `${zPrefix}Return Air Grille #${idx} (${leg.cfm} CFM)`,
            terminalKind: 'return-grille',
            position: leg.pos,
            rotation: 0,
            roomName: leg.room.name,
            designCfm: leg.cfm,
            neckSizeIn: leg.size.diameterIn,
            throwFt: 0,
          })
          ductRuns.push({
            id: nextDuctId(),
            name: `${zPrefix}${leg.size.widthIn}"x${leg.size.heightIn}" Parallel Return Air Trunk #${idx} (${leg.cfm} CFM)`,
            system: 'return-trunk',
            shape: 'rectangular',
            material: 'galvanized-sheet',
            width: leg.size.widthIn,
            height: leg.size.heightIn,
            diameter: leg.size.diameterIn,
            path: leg.path,
            airflowCfm: leg.cfm,
            velocityFpm: leg.size.velocityFpm,
            frictionRateInWgPer100Ft: leg.size.frictionRateInWgPer100Ft,
            insulationR: effectiveDuctR(leg.path),
            sourceNodeId: gId,
            targetNodeId: returnPlenumId,
            showFramingClearances: true,
          })
        }
      } else if (hasValidReturnSpot) {
        const retGrilleId = nextTermId()
        terminals.push({
          id: retGrilleId,
          name: placedReturnGrille
            ? `${zPrefix}${placedReturnGrille.role.label}${placedReturnGrille.role.sku ? ` [${placedReturnGrille.role.sku}]` : ''} (${zLoad.designTotalCfm} CFM)`
            : `${zPrefix}Central Return Air Grille (${zLoad.designTotalCfm} CFM)`,
          terminalKind: 'return-grille',
          position: chosenRetPos,
          rotation: placedReturnGrille ? placedReturnGrille.rotation : 0,
          roomName: chosenRetRoom.name,
          designCfm: zLoad.designTotalCfm,
          neckSizeIn: activeRetTrunkSize.diameterIn,
          throwFt: 0,
          ...(placedReturnGrille
            ? {
                furnishingSourceId: placedReturnGrille.sourceId,
                catalogSku: placedReturnGrille.role.sku,
                roughInOnly: true,
              }
            : {}),
        })
        const retPath = appendReturnBootEntry(
          chosenRetRoute?.path ?? [chosenRetPos, returnPlenumPos],
          retRoutingObstacles,
          activeRetClashSpan,
        )
        ductRuns.push({
          id: nextDuctId(),
          name: `${zPrefix}${activeRetTrunkSize.widthIn}"x${activeRetTrunkSize.heightIn}" Return Air Trunk (${zLoad.designTotalCfm} CFM)`,
          system: 'return-trunk',
          shape: 'rectangular',
          material: 'galvanized-sheet',
          width: activeRetTrunkSize.widthIn,
          height: activeRetTrunkSize.heightIn,
          diameter: activeRetTrunkSize.diameterIn,
          path: retPath,
          airflowCfm: zLoad.designTotalCfm,
          velocityFpm: activeRetTrunkSize.velocityFpm,
          frictionRateInWgPer100Ft: activeRetTrunkSize.frictionRateInWgPer100Ft,
          insulationR: effectiveDuctR(retPath),
          sourceNodeId: retGrilleId,
          targetNodeId: returnPlenumId,
          showFramingClearances: true,
        })
      } else {
        omittedReturnNote = ' Warning: no habitable room available for IMC 601.5 return air grille.'
      }
    }

    // 3. Smart Thermostat in Hallway / Living / Primary Bedroom of this zone (adopting placed thermostat if present)
    const placedThermostat = detectedFurnishingItems.find(
      (it) =>
        !adoptedFurnishingIds.has(it.sourceId) &&
        it.role.role === 'terminal' &&
        it.role.terminalKind === 'smart-thermostat' &&
        !isInsideAnyGarage(it.position[0], it.position[2]) &&
        zRooms.some((zr) => pointInPolygon2D(it.position[0], it.position[2], zr.polygon)),
    )
    if (placedThermostat) {
      adoptedFurnishingIds.add(placedThermostat.sourceId)
      const statContaining = zRooms.find((zr) =>
        pointInPolygon2D(placedThermostat.position[0], placedThermostat.position[2], zr.polygon),
      )
      terminals.push({
        id: nextTermId(),
        name: `${zPrefix}${placedThermostat.role.label}${placedThermostat.role.sku ? ` [${placedThermostat.role.sku}]` : ''} (${zEquipSpec.thermostatCable})`,
        terminalKind: 'smart-thermostat',
        position: placedThermostat.position,
        rotation: placedThermostat.rotation,
        roomName: statContaining?.name ?? placedThermostat.roomName ?? 'Living Room',
        designCfm: 0,
        neckSizeIn: 0,
        throwFt: 0,
        furnishingSourceId: placedThermostat.sourceId,
        catalogSku: placedThermostat.role.sku,
        roughInOnly: true,
      })
    } else {
      const statRoom =
        zRooms.find((r) => r.category === 'hallway') ??
        zRooms.find((r) => r.category === 'living') ??
        zRooms.find((r) => r.category === 'bedroom') ??
        zRooms.find((r) => r.category === 'office') ??
        zRooms[0] ??
        rooms[0]!
      const strictBuildingContains = hasFootprintGeometry
        ? (x: number, z: number) => isPointInsideBuildingFootprint(x, z, walls, rawRooms, 0.05)
        : undefined
      const statSnap = snapPointToRoomWall(statRoom, walls, 1.52, 0.05, strictBuildingContains)
      terminals.push({
        id: nextTermId(),
        name: `${zPrefix}Smart Thermostat (${zEquipSpec.thermostatCable})`,
        terminalKind: 'smart-thermostat',
        position: [
          clampToSpan(statSnap.position[0], zIndoorBounds.minX, zIndoorBounds.maxX),
          statSnap.position[1],
          clampToSpan(statSnap.position[2], zIndoorBounds.minZ, zIndoorBounds.maxZ),
        ],
        rotation: statSnap.rotation,
        roomName: statRoom.name,
        designCfm: 0,
        neckSizeIn: 0,
        throwFt: 0,
      })
    }

    if (!primaryErvContext || (zSys !== 'mini-split-multizone' && zonePlans[0]!.zoneSystemType === 'mini-split-multizone')) {
      primaryErvContext = {
        indoorId,
        indoorPos,
        isAtticMountedAhu,
        isHorizontalAtticAhu,
        mechRoom,
        plenumY,
      }
    }

    // Feed this zone's generated equipment, plenums, and ducts into obstacles AND Layer 2
    // TradeOccupancyGrid reservations so sibling wings, ERVs, and exhausts never collide (`INV-MEP-07`)
    if (zonePlans.length > 1 || includeErv || includeExhaustFans) {
      const zoneEq = equipment.slice(eqStartIdx)
      const zonePl = plenums.slice(plStartIdx)
      const zoneDucts = ductRuns.slice(ductStartIdx)
      priorZoneObstacles.push(...plannedSpecsToObstacles(zoneEq, zonePl, zoneDucts))
      reservePlannedSpecsOnOccupancy(levelOccupancy, zoneEq, zonePl, zoneDucts)
    }
  }

  const indoorId = primaryErvContext!.indoorId
  const indoorPos = primaryErvContext!.indoorPos
  const isAtticMountedAhu = primaryErvContext!.isAtticMountedAhu
  const isHorizontalAtticAhu = primaryErvContext!.isHorizontalAtticAhu
  const mechRoom = primaryErvContext!.mechRoom
  const plenumY = primaryErvContext!.plenumY
  const atticLevelObstacles = obstacles.filter((o) => o.box.maxY >= atticPlatformY - 0.05)
  const auxObstacles: HvacObstacle[] = [
    ...obstacles,
    ...priorZoneObstacles,
    ...vaultKeepoutObstacles,
    ...steppedJoistObstacles,
  ]

  // 4. Optional ASHRAE 62.2 ERV Fresh-Air Ventilator & Duct
  if (includeErv) {
    const ervId = nextEqId()
    // Size ERV duct BEFORE clash-routing & riser placement so margins match audited diameter (HVA-CON-01)
    const ervDuct = sizeDuctForCfm({
      cfm: ventilation.continuousFreshAirCfm,
      shape: 'round',
      material: 'galvanized-sheet',
      occupancy,
    })
    const ervCappedBelowSlab =
      plenumLocation === 'conditioned-soffit' || !roofEnvelope.hasRoofAbove || systemType === 'rooftop-package'
    const ervHalfSpan = Math.max(
      0.08,
      (ervDuct.diameterIn * 0.0254) / 2 + (ervCappedBelowSlab ? resolveInsulPadM(ductR) : atticDuctInsulPadM),
    )
    const ervMaxY = maxPlenumYFor(ervHalfSpan)
    const ervObstacles: HvacObstacle[] = [
      ...auxObstacles,
      {
        id: indoorId,
        nodeId: indoorId,
        category: 'structural',
        label: 'Primary Air Handler / Furnace Cabinet',
        box: {
          minX: indoorPos[0] - (isHorizontalAtticAhu && roofEnvelope.ridgeAlongX ? 0.72 : 0.34),
          maxX: indoorPos[0] + (isHorizontalAtticAhu && roofEnvelope.ridgeAlongX ? 0.72 : 0.34),
          minY: indoorPos[1],
          maxY: indoorPos[1] + (isHorizontalAtticAhu ? 0.56 : 1.85),
          minZ: indoorPos[2] - (isHorizontalAtticAhu && !roofEnvelope.ridgeAlongX ? 0.72 : 0.38),
          maxZ: indoorPos[2] + (isHorizontalAtticAhu && !roofEnvelope.ridgeAlongX ? 0.72 : 0.38),
        },
      },
    ]
    const ervBaseOffsets: ReadonlyArray<readonly [number, number]> = isAtticMountedAhu
      ? roofEnvelope.ridgeAlongX
        ? [
            [1.6, 0],
            [-1.6, 0],
            [1.1, 0],
            [-1.1, 0],
            [0.85, 0.45],
            [-0.85, 0.45],
            [0.85, -0.45],
            [-0.85, -0.45],
          ]
        : [
            [0, 1.6],
            [0, -1.6],
            [0, 1.1],
            [0, -1.1],
            [0.45, 0.85],
            [-0.45, 0.85],
            [0.45, -0.85],
            [-0.45, -0.85],
          ]
      : [
          [0.85, 0.45],
          [-0.85, 0.45],
          [0.85, -0.45],
          [-0.85, -0.45],
          [0, 0.85],
          [0, -0.85],
          [0.85, 0],
          [-0.85, 0],
        ]

    let ervInAttic = isAtticMountedAhu
    const atticErvMountY = round2(atticPlatformY + 0.04)
    const indoorErvMountY = round2(Math.min(levelH - 0.55, 1.85))
    const ervAtticReqRoofY = atticErvMountY + 0.6 + 0.14

    let ervBaseX = indoorPos[0]
    let ervBaseZ = indoorPos[2]
    let ervMountedOnExteriorWall = false
    if (!ervInAttic && useTrueAtticPlenum && walls.length > 0) {
      const mechExtSnaps = findNearestExteriorWallPoints({
        origin: [indoorPos[0], indoorPos[2]],
        walls,
        rooms: rawRooms,
        outwardOffsetM: 0.08,
        cornerInsetM: 0.55,
        extraOffsetsM: [1.1, -1.1, 2.2, -2.2],
      })
      const ervPorchCheck = rawRooms.filter((r) => r.category === 'exterior').map((r) => r.polygon)
      for (const s of mechExtSnaps) {
        const bx = round2(s.interiorBack[0])
        const bz = round2(s.interiorBack[1])
        if (!isInsideWithMargin(bx, bz, mechRoom.polygon, 0.14)) continue
        if (ervPorchCheck.some((poly) => pointInPolygon2D(s.point[0], s.point[1], poly))) continue
        const wallMountY = indoorErvMountY
        if (
          detectHvacClashes(
            [
              [bx, wallMountY, bz],
              [bx, wallMountY + 0.55, bz],
            ],
            ervObstacles,
            0.28,
          ).length === 0
        ) {
          ervBaseX = bx
          ervBaseZ = bz
          ervMountedOnExteriorWall = true
          break
        }
      }
    }
    if (!ervMountedOnExteriorWall) {
      for (const [ox, oz] of ervBaseOffsets) {
        const tx = round2(indoorPos[0] + ox)
        const tz = round2(indoorPos[2] + oz)
        if (ervInAttic || isInsideWithMargin(tx, tz, mechRoom.polygon, 0.22)) {
          if (tx >= bounds.minX + 0.4 && tx <= bounds.maxX - 0.4 && tz >= bounds.minZ + 0.4 && tz <= bounds.maxZ - 0.4) {
            if (!ervInAttic || !atticRoof || minRoofYOverFootprint(atticRoof, tx, tz, 0.34, 0.24) >= ervAtticReqRoofY) {
              ervBaseX = tx
              ervBaseZ = tz
              break
            }
          }
        }
      }
    }

    let ervMountY = ervInAttic ? atticErvMountY : indoorErvMountY
    let ervPlenumY = round2(plenumY + 0.14)
    if (ervMaxY !== undefined) ervPlenumY = Math.min(ervPlenumY, ervMaxY)

    let ervSpotRes = ervMountedOnExteriorWall
      ? { spot: [ervBaseX, ervBaseZ] as [number, number], riserClashes: 0, floorClear: 0.65, foundValid: true }
      : findClearSpotForRiser({
          baseX: ervBaseX,
          baseZ: ervBaseZ,
          y0: ervMountY,
          y1: ervPlenumY,
          clashSpan: ervHalfSpan,
          obstacles: ervObstacles,
          bounds,
          minFloorClearanceM: 0.65,
          insidePolygon: ervInAttic ? undefined : mechRoom.polygon,
          floorObstacles: ervInAttic ? [...atticLevelObstacles, ervObstacles[ervObstacles.length - 1]!] : ervObstacles,
          roofConstraint:
            ervInAttic && atticRoof
              ? {
                  roof: atticRoof,
                  requiredTopY: ervAtticReqRoofY,
                  preferRidgeWeight: 28,
                  footprintHalfW: 0.34,
                  footprintHalfD: 0.24,
                }
              : useTrueAtticPlenum && atticRoof && !atticRoof.isFlatRoof
                ? {
                    roof: atticRoof,
                    requiredTopY: round2(ervPlenumY + ervHalfSpan + 0.165),
                    preferRidgeWeight: 8,
                    footprintHalfW: ervHalfSpan,
                    footprintHalfD: ervHalfSpan,
                  }
                : undefined,
        })
    if (
      ervInAttic &&
      atticRoof &&
      (!ervSpotRes.foundValid || minRoofYOverFootprint(atticRoof, ervSpotRes.spot[0], ervSpotRes.spot[1], 0.34, 0.24) < ervAtticReqRoofY)
    ) {
      ervInAttic = false
      ervMountY = indoorErvMountY
      ervSpotRes = findClearSpotForRiser({
        baseX: mechRoom.centroid[0],
        baseZ: mechRoom.centroid[1],
        y0: ervMountY,
        y1: ervPlenumY,
        clashSpan: ervHalfSpan,
        obstacles: ervObstacles,
        bounds,
        minFloorClearanceM: 0.65,
        insidePolygon: mechRoom.polygon,
        floorObstacles: ervObstacles,
      })
    }
    const [ervX, ervZ] = ervSpotRes.spot
    const ervPos: Vec3 = [
      clampToSpan(ervX, indoorBounds.minX, indoorBounds.maxX),
      ervMountY,
      clampToSpan(ervZ, indoorBounds.minZ, indoorBounds.maxZ),
    ]
    equipment.push({
      id: ervId,
      name: `ASHRAE 62.2 ERV (${ventilation.recommendedErvCfm} CFM)`,
      equipmentKind: 'erv-ventilator',
      position: ervPos,
      rotation: 0,
      roomName: ervInAttic ? 'Attic Mechanical Platform' : mechRoom.name,
      coolingTons: 0,
      heatingBtuh: 0,
      gasBtuh: 0,
      airflowCfm: ventilation.recommendedErvCfm,
      seer2: 0,
      hspf2: 0,
      refrigerant,
      hasSecondaryDrainPan: false,
      hasFloatSwitch: false,
      hasDisconnectWithinSight: true,
      heightM: 0.52,
      electricalDemand: getHvacEquipmentElectricalDemand({ kind: 'erv-ventilator', occupancy }),
    })

    const intakeId = nextTermId()
    const intakeOnWest = Math.abs(ervPos[0] - bounds.minX) <= Math.abs(bounds.maxX - ervPos[0])
    const primaryIntakeX = round2(intakeOnWest ? bounds.minX - 0.08 : bounds.maxX + 0.08)
    const oppIntakeX = round2(intakeOnWest ? bounds.maxX + 0.08 : bounds.minX - 0.08)
    // Gate high/upper attic intake elevations strictly on useTrueAtticPlenum (HVA-BUG-03)
    const baseIntakeY =
      useTrueAtticPlenum && ervInAttic
        ? round2(levelH + ceilingJoistClearM + 0.06)
        : round2(Math.min(levelH - 0.35, 2.1))
    const highIntakeY = useTrueAtticPlenum
      ? round2(Math.max(baseIntakeY, levelH + ceilingJoistClearM + 0.14))
      : round2(Math.min(levelH - 0.25, 2.25))
    const upperIntakeY = useTrueAtticPlenum
      ? round2(levelH + ceilingJoistClearM + 0.42)
      : round2(Math.min(levelH - 0.55, 1.85))

    const minDistToActualWall = (x: number, z: number): number => {
      if (walls.length === 0) return 0
      let best = Infinity
      for (const w of walls) {
        const { dist } = distancePointToSegment2D(x, z, w.start[0], w.start[1], w.end[0], w.end[1])
        if (dist < best) best = dist
      }
      return best
    }

    type IntakeCandidate = {
      intakePos: Vec3
      interiorBack: Vec3
      outwardNormal: readonly [number, number]
    }
    // Snap fresh-air intake hood FIRST onto verified real exterior walls (VIS-V3-04 Part A)
    // so L/U-shaped footprints never float an intake hood out in an open yard; discard any synthetic
    // AABB candidate that isn't within 0.25m of an actual wall segment!
    const intakeCandidates: IntakeCandidate[] = []
    const pushIntake = (
      ix: number,
      rawY: number,
      iz: number,
      backX: number,
      backZ: number,
      outNormal: readonly [number, number],
      isSyntheticAabb = false,
    ) => {
      if (isSyntheticAabb && walls.length > 0 && minDistToActualWall(ix, iz) > 0.25) return
      const iy = clampExteriorExitY(ix, iz, rawY, ervHalfSpan)
      const pt: Vec3 = [round2(ix), iy, round2(iz)]
      if (
        !intakeCandidates.some(
          (e) =>
            Math.abs(e.intakePos[0] - pt[0]) < 0.05 &&
            Math.abs(e.intakePos[1] - pt[1]) < 0.05 &&
            Math.abs(e.intakePos[2] - pt[2]) < 0.05,
        )
      ) {
        intakeCandidates.push({
          intakePos: pt,
          interiorBack: [
            clampToSpan(backX, indoorBounds.minX, indoorBounds.maxX),
            iy,
            clampToSpan(backZ, indoorBounds.minZ, indoorBounds.maxZ),
          ],
          outwardNormal: outNormal,
        })
      }
    }

    const realWallIntakes = findNearestExteriorWallPoints({
      origin: [ervPos[0], ervPos[2]],
      walls,
      rooms: rawRooms,
      outwardOffsetM: 0.08,
      cornerInsetM: 0.45,
      extraOffsetsM: [1.4, -1.4, 2.8, -2.8],
    })
    for (const rw of realWallIntakes) {
      pushIntake(rw.point[0], baseIntakeY, rw.point[1], rw.interiorBack[0], rw.interiorBack[1], rw.outwardNormal, false)
      pushIntake(rw.point[0], highIntakeY, rw.point[1], rw.interiorBack[0], rw.interiorBack[1], rw.outwardNormal, false)
      pushIntake(rw.point[0], upperIntakeY, rw.point[1], rw.interiorBack[0], rw.interiorBack[1], rw.outwardNormal, false)
    }

    const clampedErvZ = clampToSpan(ervPos[2], wallMinZ, wallMaxZ)
    const clampedErvX = clampToSpan(ervPos[0], wallMinX, wallMaxX)
    const addSideWallIntakes = () => {
      const pSign = intakeOnWest ? -1 : 1
      const pBackX = intakeOnWest ? bounds.minX + 0.18 : bounds.maxX - 0.18
      const oBackX = intakeOnWest ? bounds.maxX - 0.18 : bounds.minX + 0.18
      pushIntake(primaryIntakeX, baseIntakeY, clampedErvZ, pBackX, clampedErvZ, [pSign, 0], true)
      pushIntake(primaryIntakeX, highIntakeY, clampedErvZ, pBackX, clampedErvZ, [pSign, 0], true)
      pushIntake(primaryIntakeX, upperIntakeY, clampedErvZ, pBackX, clampedErvZ, [pSign, 0], true)
      for (const dz of [1.4, -1.4, 2.8, -2.8]) {
        const cz = round2(ervPos[2] + dz)
        if (cz >= wallMinZ && cz <= wallMaxZ) {
          pushIntake(primaryIntakeX, highIntakeY, cz, pBackX, cz, [pSign, 0], true)
        }
      }
      pushIntake(oppIntakeX, highIntakeY, clampedErvZ, oBackX, clampedErvZ, [-pSign, 0], true)
      pushIntake(oppIntakeX, upperIntakeY, clampedErvZ, oBackX, clampedErvZ, [-pSign, 0], true)
    }
    const addNorthSouthIntakes = () => {
      pushIntake(clampedErvX, highIntakeY, round2(bounds.minZ - 0.08), clampedErvX, bounds.minZ + 0.18, [0, -1], true)
      pushIntake(clampedErvX, highIntakeY, round2(bounds.maxZ + 0.08), clampedErvX, bounds.maxZ - 0.18, [0, 1], true)
      pushIntake(clampedErvX, upperIntakeY, round2(bounds.minZ - 0.08), clampedErvX, bounds.minZ + 0.18, [0, -1], true)
      pushIntake(clampedErvX, upperIntakeY, round2(bounds.maxZ + 0.08), clampedErvX, bounds.maxZ - 0.18, [0, 1], true)
    }
    if (atticRoof && !atticRoof.ridgeAlongX) {
      addNorthSouthIntakes()
      addSideWallIntakes()
    } else {
      addSideWallIntakes()
      addNorthSouthIntakes()
    }
    if (intakeCandidates.length === 0) {
      // Degenerate single/collinear-wall fallback
      const pSign = intakeOnWest ? -1 : 1
      const pBackX = intakeOnWest ? bounds.minX + 0.18 : bounds.maxX - 0.18
      pushIntake(primaryIntakeX, baseIntakeY, clampedErvZ, pBackX, clampedErvZ, [pSign, 0], false)
    }

    const ervPorchPolys = rawRooms.filter((r) => r.category === 'exterior').map((r) => r.polygon)
    const isErvIntakeInPorch = (pt: Vec3): boolean =>
      pt[1] < levelH - 0.03 && ervPorchPolys.some((poly) => pointInPolygon2D(pt[0], pt[2], poly))
    if (useTrueAtticPlenum && hasPitchedAtticAbove) {
      intakeCandidates.sort((a, b) => {
        const aAbove = a.intakePos[1] >= levelH + 0.05 ? 0 : 1
        const bAbove = b.intakePos[1] >= levelH + 0.05 ? 0 : 1
        if (aAbove !== bAbove) return aAbove - bAbove
        const aPorch = isErvIntakeInPorch(a.intakePos) ? 1 : 0
        const bPorch = isErvIntakeInPorch(b.intakePos) ? 1 : 0
        if (aPorch !== bPorch) return aPorch - bPorch
        return 0
      })
    }

    const isErvStubRoofOk = (cand: IntakeCandidate): boolean => {
      if (!atticRoof) return true
      const stub: Vec3[] = [cand.intakePos, cand.interiorBack]
      return (
        pathClearOfRoof(stub, atticRoof, ervHalfSpan, 0.14, ervHalfSpan) &&
        pathClearOfCeilingJoists(stub, atticRoof, ervHalfSpan, ervHalfSpan)
      )
    }

    const routeErvCandidate = (cand: IntakeCandidate, fastLayer1Only = false) => {
      if (fastLayer1Only && !isErvStubRoofOk(cand) && intakeCandidates.length > 1) {
        const fallbackStub: Vec3[] = [cand.intakePos, cand.interiorBack, ervPos]
        return {
          path: fallbackStub,
          clashes: detectHvacClashes(fallbackStub, ervObstacles, ervHalfSpan),
          roofOk: false,
          concealedOk: false,
          skipped: true,
        }
      }
      // Route strictly inside the building envelope between the interior back of the intake wall
      // and the ERV cabinet, then prepend the perpendicular wall-penetration stub to intakePos.
      const inner = routeHvacDuctRun({
        from: cand.interiorBack,
        to: ervPos,
        plenumY: ervPlenumY,
        maxPlenumY: ervMaxY,
        ductHalfSpanM: ervHalfSpan,
        allowDiagonalBranch: false,
        obstacles: ervObstacles,
        xzBounds: indoorBounds,
        roofEnvelope: atticRoof,
        footprintContains,
        interiorCorridorSpines,
        cavityContext,
        plenumLocation,
        skipLayer2Cavity: fastLayer1Only,
      })
      const fullPath: Vec3[] = [cand.intakePos]
      for (const p of inner.path) {
        const prev = fullPath[fullPath.length - 1]!
        if (Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 0.01) {
          fullPath.push(p)
        }
      }
      const roofOk =
        (!atticRoof || pathClearOfRoof(fullPath, atticRoof, ervHalfSpan, 0.14, ervHalfSpan)) &&
        pathClearOfCeilingJoists(fullPath, atticRoof, ervHalfSpan, ervHalfSpan)
      const concealedOk =
        !useTrueAtticPlenum ||
        !hasPitchedAtticAbove ||
        walls.length === 0 ||
        pathClearOfOpenRoomHang(fullPath, walls, levelH, { footprintContains })
      const notPorch = !useTrueAtticPlenum || !hasPitchedAtticAbove || !isErvIntakeInPorch(cand.intakePos)
      return {
        path: fullPath,
        clashes: detectHvacClashes(fullPath, ervObstacles, ervHalfSpan),
        roofOk,
        concealedOk: concealedOk && notPorch,
        skipped: false,
      }
    }

    const isBetterErv = (
      cand: ReturnType<typeof routeErvCandidate>,
      cur: ReturnType<typeof routeErvCandidate>,
    ): boolean => {
      if (cand.skipped !== cur.skipped) return !cand.skipped
      if (cand.roofOk !== cur.roofOk) return cand.roofOk
      if (cand.clashes.length !== cur.clashes.length) return cand.clashes.length < cur.clashes.length
      if (cand.concealedOk !== cur.concealedOk) return cand.concealedOk
      return false
    }

    // 2-pass ERV intake routing (`HVA-OPT-01`):
    // Pass 1 sweeps all exterior wall candidates using fast geometric Layer-1 routing (`skipLayer2Cavity: true`),
    // avoiding 3D A* on obstructed eave candidates when a clean gable/wall bay exists; Pass 2 invokes full
    // Layer-2 legal-cavity rescue only if no zero-defect Layer-1 intake was found.
    let chosenIntake = intakeCandidates[0]!
    let ervRoute = routeErvCandidate(chosenIntake, true)
    const pass1ErvRanked: Array<{ cand: IntakeCandidate; route: ReturnType<typeof routeErvCandidate> }> = [
      { cand: chosenIntake, route: ervRoute },
    ]
    if (!ervRoute.roofOk || ervRoute.clashes.length > 0 || !ervRoute.concealedOk) {
      for (let ii = 1; ii < intakeCandidates.length; ii++) {
        const candIn = intakeCandidates[ii]!
        const candRoute = routeErvCandidate(candIn, true)
        pass1ErvRanked.push({ cand: candIn, route: candRoute })
        if (isBetterErv(candRoute, ervRoute)) {
          chosenIntake = candIn
          ervRoute = candRoute
          if (candRoute.roofOk && candRoute.clashes.length === 0 && candRoute.concealedOk) break
        }
      }
    }
    const ervHasHardDefect = !ervRoute.roofOk || ervRoute.clashes.length > 0
    if (ervHasHardDefect || (!ervRoute.concealedOk && walls.length > 4)) {
      pass1ErvRanked.sort((a, b) => (isBetterErv(a.route, b.route) ? -1 : isBetterErv(b.route, a.route) ? 1 : 0))
      const stubCleanL2 = pass1ErvRanked.filter((x) => isErvStubRoofOk(x.cand))
      const l2Pool = stubCleanL2.length > 0 ? stubCleanL2 : pass1ErvRanked
      const maxL2 = Math.min(l2Pool.length, 1)
      for (let ii = 0; ii < maxL2; ii++) {
        const candIn = l2Pool[ii]!.cand
        const candRoute = routeErvCandidate(candIn, false)
        if (isBetterErv(candRoute, ervRoute)) {
          chosenIntake = candIn
          ervRoute = candRoute
          if (candRoute.roofOk && candRoute.clashes.length === 0 && candRoute.concealedOk) break
        }
      }
    }
    const intakePos = chosenIntake.intakePos
    const intakeRotation = round2(Math.atan2(chosenIntake.outwardNormal[0], chosenIntake.outwardNormal[1]))
    terminals.push({
      id: intakeId,
      name: `Fresh Air Intake Hood (${ventilation.continuousFreshAirCfm} CFM)`,
      terminalKind: 'fresh-air-intake',
      position: intakePos,
      rotation: intakeRotation,
      roomName: 'Exterior',
      designCfm: ventilation.continuousFreshAirCfm,
      neckSizeIn: 6,
      throwFt: 0,
    })
    const ervEqSpec = equipment[equipment.length - 1]!
    const ervDuctSpec: PlannedHvacDuctRunSpec = {
      id: nextDuctId(),
      name: `${ervDuct.diameterIn}" ERV Fresh-Air Duct (${ventilation.continuousFreshAirCfm} CFM)`,
      system: 'fresh-air-erv',
      shape: 'round',
      material: 'galvanized-sheet',
      width: ervDuct.diameterIn,
      height: ervDuct.diameterIn,
      diameter: ervDuct.diameterIn,
      path: ervRoute.path,
      airflowCfm: ventilation.continuousFreshAirCfm,
      velocityFpm: ervDuct.velocityFpm,
      frictionRateInWgPer100Ft: ervDuct.frictionRateInWgPer100Ft,
      insulationR: effectiveDuctR(ervRoute.path),
      sourceNodeId: intakeId,
      targetNodeId: ervId,
      showFramingClearances: true,
    }
    ductRuns.push(ervDuctSpec)
    auxObstacles.push(...plannedSpecsToObstacles([ervEqSpec], [], [ervDuctSpec]))
    reservePlannedSpecsOnOccupancy(levelOccupancy, [ervEqSpec], [], [ervDuctSpec])
  }

  // 5. Optional Bath & Kitchen Spot Exhaust Fans + Rigid Exterior Ducts (IMC 403.3 / 501.3)
  if (includeExhaustFans) {
    for (const room of rooms) {
      if (room.category === 'bathroom') {
        const fanId = nextEqId()
        // Size bath exhaust duct BEFORE clash-routing & riser placement so margins match audited diameter (HVA-CON-01)
        const exSized = sizeDuctForCfm({ cfm: 80, shape: 'round', material: 'galvanized-sheet', occupancy })
        const exCappedBelowSlab =
          plenumLocation === 'conditioned-soffit' || !roofEnvelope.hasRoofAbove || systemType === 'rooftop-package'
        const exHalfSpan = Math.max(
          0.06,
          (exSized.diameterIn * 0.0254) / 2 + (exCappedBelowSlab ? resolveInsulPadM(ductR) : atticDuctInsulPadM),
        )
        const exMaxY = maxPlenumYFor(exHalfSpan)
        const exSoffitCapY = round2(levelH - Math.max(0.16, exHalfSpan + 0.06))
        const exOverheadMaxY = overheadRoof ? round2(Math.max(exSoffitCapY, ridgePeakY - exHalfSpan - 0.1)) : undefined
        const fanY = systemType === 'rooftop-package' ? round2(levelH - 0.18) : round2(levelH - 0.05)
        const rawExPlenumY = exCappedBelowSlab ? exSoffitCapY : round2(levelH + ceilingJoistClearM + exHalfSpan + 0.04)
        const exUpperCapY =
          exMaxY !== undefined && exMaxY > 0
            ? exOverheadMaxY !== undefined
              ? Math.min(exMaxY, exOverheadMaxY)
              : exMaxY
            : exOverheadMaxY
        const exPlenumY = exCappedBelowSlab
          ? rawExPlenumY
          : exUpperCapY !== undefined
            ? Math.min(rawExPlenumY, exUpperCapY) <= levelH + 0.05
              ? exSoffitCapY
              : Math.min(rawExPlenumY, exUpperCapY)
            : rawExPlenumY
        const fanRes = findClearSpotForRiser({
          baseX: room.centroid[0],
          baseZ: room.centroid[1],
          y0: fanY,
          y1: exPlenumY,
          clashSpan: exHalfSpan,
          obstacles: auxObstacles,
          bounds,
          minFloorClearanceM: 0.35,
          insidePolygon: room.polygon,
          roofConstraint: overheadRoof
            ? {
                roof: overheadRoof,
                requiredTopY: round2(
                  Math.max(fanY + 0.18, exCappedBelowSlab ? fanY + 0.18 : exPlenumY + exHalfSpan) + 0.12,
                ),
                preferRidgeWeight: 0,
                footprintHalfW: exHalfSpan,
                footprintHalfD: exHalfSpan,
              }
            : undefined,
        })
        const [fanX, fanZ] = fanRes.spot
        const fanPos: Vec3 = [fanX, fanY, fanZ]
        const bathFanSpec: PlannedHvacEquipmentSpec = {
          id: fanId,
          name: `${room.name} Exhaust Fan (80 CFM)`,
          equipmentKind: 'bath-exhaust-fan',
          position: fanPos,
          rotation: 0,
          roomName: room.name,
          coolingTons: 0,
          heatingBtuh: 0,
          gasBtuh: 0,
          airflowCfm: 80,
          seer2: 0,
          hspf2: 0,
          refrigerant,
          hasSecondaryDrainPan: false,
          hasFloatSwitch: false,
          hasDisconnectWithinSight: true,
          heightM: 0.18,
          electricalDemand: getHvacEquipmentElectricalDemand({ kind: 'bath-exhaust-fan', occupancy }),
        }
        equipment.push(bathFanSpec)
        const bathTargets = buildHeaderSafeExteriorExhaustTargets({
          origin: [fanX, fanZ],
          desiredExitY: exPlenumY,
          ductHalfSpan: exHalfSpan,
          walls,
          rawRooms,
          obstacles: auxObstacles,
          openingPrisms: levelOpeningPrisms,
          bounds,
          indoorBounds,
          wallMinX,
          wallMaxX,
          wallMinZ,
          wallMaxZ,
          clampExteriorExitY,
          footprintContains,
        })
        const exRouteMaxY = exCappedBelowSlab ? exSoffitCapY : exUpperCapY
        const exRoute = routeHeaderSafeExhaustRun({
          from: fanPos,
          targets: bathTargets,
          plenumY: exPlenumY,
          maxPlenumY: exRouteMaxY,
          ductHalfSpan: exHalfSpan,
          obstacles: auxObstacles,
          openingPrisms: levelOpeningPrisms,
          indoorBounds,
          roofEnvelope: overheadRoof,
          footprintContains,
          interiorCorridorSpines,
          cavityContext,
          plenumLocation,
        })
        const bathDuctSpec: PlannedHvacDuctRunSpec = {
          id: nextDuctId(),
          name: `${exSized.diameterIn}" Bath Exhaust Duct (${room.name})`,
          system: 'exhaust-duct',
          shape: 'round',
          material: 'galvanized-sheet',
          width: exSized.diameterIn,
          height: exSized.diameterIn,
          diameter: exSized.diameterIn,
          path: exRoute.path,
          airflowCfm: 80,
          velocityFpm: exSized.velocityFpm,
          frictionRateInWgPer100Ft: exSized.frictionRateInWgPer100Ft,
          insulationR: effectiveDuctR(exRoute.path),
          sourceNodeId: fanId,
          showFramingClearances: true,
        }
        ductRuns.push(bathDuctSpec)
        auxObstacles.push(...plannedSpecsToObstacles([bathFanSpec], [], [bathDuctSpec]))
        reservePlannedSpecsOnOccupancy(levelOccupancy, [bathFanSpec], [], [bathDuctSpec])
      } else if (roomHasKitchenZone(room)) {
        const hoodId = nextEqId()
        const hoodCfm = Math.max(250, ventilation.kitchenExhaustCfm)
        const hoodMaterial = IMC_RULE_THRESHOLDS.rangeHoodRequiredMaterial
        const hoodSized = sizeDuctForCfm({
          cfm: hoodCfm,
          shape: 'round',
          material: hoodMaterial,
          occupancy,
        })
        const hoodDiam = Math.max(6, hoodSized.diameterIn)
        const hoodCappedBelowSlab =
          plenumLocation === 'conditioned-soffit' || !roofEnvelope.hasRoofAbove || systemType === 'rooftop-package'
        const hoodHalfSpan = Math.max(
          0.08,
          (hoodDiam * 0.0254) / 2 + (hoodCappedBelowSlab ? resolveInsulPadM(ductR) : atticDuctInsulPadM),
        )
        const hoodMaxY = maxPlenumYFor(hoodHalfSpan)
        const hoodSoffitCapY = round2(levelH - Math.max(0.16, hoodHalfSpan + 0.06))
        const hoodOverheadMaxY = overheadRoof ? round2(Math.max(hoodSoffitCapY, ridgePeakY - hoodHalfSpan - 0.1)) : undefined
        const hoodY = round2(Math.min(levelH - 0.5, 1.78))
        const rawHoodPlenumY = hoodCappedBelowSlab
          ? hoodSoffitCapY
          : round2(levelH + ceilingJoistClearM + hoodHalfSpan + 0.04)
        const hoodUpperCapY =
          hoodMaxY !== undefined && hoodMaxY > 0
            ? hoodOverheadMaxY !== undefined
              ? Math.min(hoodMaxY, hoodOverheadMaxY)
              : hoodMaxY
            : hoodOverheadMaxY
        const hoodPlenumY = hoodCappedBelowSlab
          ? rawHoodPlenumY
          : hoodUpperCapY !== undefined
            ? Math.min(rawHoodPlenumY, hoodUpperCapY) <= levelH + 0.05
              ? hoodSoffitCapY
              : Math.min(rawHoodPlenumY, hoodUpperCapY)
            : rawHoodPlenumY

        // Snap over placed kitchen range SKU (GE/LG/Samsung/stove) or adopt placed range-hood item
        const placedHood = detectedFurnishingItems.find(
          (it) =>
            !adoptedFurnishingIds.has(it.sourceId) &&
            it.role.role === 'equipment' &&
            it.role.equipmentKind === 'range-hood' &&
            pointInPolygon2D(it.position[0], it.position[2], room.polygon),
        )
        const placedRange = !placedHood
          ? detectedFurnishingItems.find(
              (it) =>
                !adoptedFurnishingIds.has(it.sourceId) &&
                it.role.role === 'kitchen-range' &&
                pointInPolygon2D(it.position[0], it.position[2], room.polygon),
            )
          : undefined
        if (placedHood) adoptedFurnishingIds.add(placedHood.sourceId)
        if (placedRange) adoptedFurnishingIds.add(placedRange.sourceId)

        let hoodX: number
        let hoodZ: number
        let hoodRot = 0
        if (placedHood) {
          hoodX = placedHood.position[0]
          hoodZ = placedHood.position[2]
          hoodRot = placedHood.rotation
        } else if (placedRange) {
          hoodX = placedRange.position[0]
          hoodZ = placedRange.position[2]
          hoodRot = placedRange.rotation
        } else {
          let seedHoodX = room.centroid[0]
          let seedHoodZ = room.centroid[1]
          const roomReturns = terminals.filter(
            (t) => t.terminalKind === 'return-grille' && pointInPolygon2D(t.position[0], t.position[2], room.polygon),
          )
          if (roomReturns.length > 0) {
            // IMC 601.5 Exception 5: seed range hood on the kitchen end furthest from any open-plan return grille (>= 10 ft / 3.05m)
            let bestDist = 0
            for (const [vx, vz] of room.polygon) {
              const cx = round2(room.centroid[0] + (vx - room.centroid[0]) * 0.72)
              const cz = round2(room.centroid[1] + (vz - room.centroid[1]) * 0.72)
              if (!pointInPolygon2D(cx, cz, room.polygon)) continue
              const minD = Math.min(...roomReturns.map((rt) => Math.hypot(cx - rt.position[0], cz - rt.position[2])))
              if (minD > bestDist) {
                bestDist = minD
                seedHoodX = cx
                seedHoodZ = cz
              }
            }
          }
          const returnKeepoutPolys = roomReturns.map((rt) => {
            const pts: Array<[number, number]> = []
            const r = 3.14
            for (let k = 0; k < 16; k++) {
              const ang = (k * Math.PI * 2) / 16
              pts.push([round2(rt.position[0] + Math.cos(ang) * r), round2(rt.position[2] + Math.sin(ang) * r)])
            }
            return pts
          })
          const hoodRes = findClearSpotForRiser({
            baseX: seedHoodX,
            baseZ: seedHoodZ,
            y0: round2(hoodY + 0.25),
            y1: hoodPlenumY,
            clashSpan: hoodHalfSpan,
            obstacles: auxObstacles,
            bounds,
            minFloorClearanceM: 0.35,
            insidePolygon: room.polygon,
            excludePolygons: returnKeepoutPolys.length > 0 ? returnKeepoutPolys : undefined,
            roofConstraint:
              overheadRoof && !hoodCappedBelowSlab
                ? {
                    roof: overheadRoof,
                    requiredTopY: round2(hoodPlenumY + hoodHalfSpan + 0.12),
                    preferRidgeWeight: 0,
                    footprintHalfW: hoodHalfSpan,
                    footprintHalfD: hoodHalfSpan,
                  }
                : undefined,
          })
          ;[hoodX, hoodZ] = hoodRes.spot
        }
        const hoodPos: Vec3 = [hoodX, placedHood ? placedHood.position[1] : hoodY, hoodZ]
        const hoodEqSpec: PlannedHvacEquipmentSpec = {
          id: hoodId,
          name: placedHood
            ? `${placedHood.role.label}${placedHood.role.sku ? ` [${placedHood.role.sku}]` : ''} (${hoodCfm} CFM)`
            : placedRange
              ? `${room.name} Range Exhaust Hood over ${placedRange.role.sku ?? placedRange.role.label} (${hoodCfm} CFM)`
              : `${room.name} Range Exhaust Hood (${hoodCfm} CFM)`,
          equipmentKind: 'range-hood',
          position: hoodPos,
          rotation: hoodRot,
          roomName: room.name,
          coolingTons: 0,
          heatingBtuh: 0,
          gasBtuh: 0,
          airflowCfm: hoodCfm,
          seer2: 0,
          hspf2: 0,
          refrigerant,
          hasSecondaryDrainPan: false,
          hasFloatSwitch: false,
          hasDisconnectWithinSight: true,
          electricalDemand: getHvacEquipmentElectricalDemand({ kind: 'range-hood', occupancy }),
          ...(placedHood
            ? {
                furnishingSourceId: placedHood.sourceId,
                catalogSku: placedHood.role.sku,
                roughInOnly: true,
              }
            : placedRange
              ? {
                  furnishingSourceId: placedRange.sourceId,
                  catalogSku: placedRange.role.sku,
                }
              : {}),
        }
        equipment.push(hoodEqSpec)
        const hoodFrom: Vec3 = [hoodPos[0], round2(hoodPos[1] + 0.25), hoodPos[2]]
        const hoodTargets = buildHeaderSafeExteriorExhaustTargets({
          origin: [hoodX, hoodZ],
          desiredExitY: hoodPlenumY,
          ductHalfSpan: hoodHalfSpan,
          walls,
          rawRooms,
          obstacles: auxObstacles,
          openingPrisms: levelOpeningPrisms,
          bounds,
          indoorBounds,
          wallMinX,
          wallMaxX,
          wallMinZ,
          wallMaxZ,
          clampExteriorExitY,
          footprintContains,
        })
        const hoodRouteMaxY = hoodCappedBelowSlab ? hoodSoffitCapY : hoodUpperCapY
        const hoodRoute = routeHeaderSafeExhaustRun({
          from: hoodFrom,
          targets: hoodTargets,
          plenumY: hoodPlenumY,
          maxPlenumY: hoodRouteMaxY,
          ductHalfSpan: hoodHalfSpan,
          obstacles: auxObstacles,
          openingPrisms: levelOpeningPrisms,
          indoorBounds,
          roofEnvelope: overheadRoof,
          footprintContains,
          interiorCorridorSpines,
          cavityContext,
          plenumLocation,
        })
        const hoodDuctSpec: PlannedHvacDuctRunSpec = {
          id: nextDuctId(),
          name: `${hoodDiam}" Rigid Kitchen Range Hood Exhaust (IMC 505.4)`,
          system: 'exhaust-duct',
          shape: 'round',
          material: hoodMaterial,
          width: hoodDiam,
          height: hoodDiam,
          diameter: hoodDiam,
          path: hoodRoute.path,
          airflowCfm: hoodCfm,
          velocityFpm: hoodSized.velocityFpm,
          frictionRateInWgPer100Ft: hoodSized.frictionRateInWgPer100Ft,
          insulationR: effectiveDuctR(hoodRoute.path),
          sourceNodeId: hoodId,
          showFramingClearances: true,
        }
        ductRuns.push(hoodDuctSpec)
        auxObstacles.push(...plannedSpecsToObstacles([hoodEqSpec], [], [hoodDuctSpec]))
        reservePlannedSpecsOnOccupancy(levelOccupancy, [hoodEqSpec], [], [hoodDuctSpec])
      }
    }
  }

  const summaryText =
    zonePlans.length > 1
      ? `Auto-populated Dual-Zone ${systemType} (${zonePlans.map((z) => `${z.label} ${z.zoneLoad.recommendedTons}-Ton ${z.zoneSystemType}`).join(' + ')}, ${load.designTotalCfm} CFM, Climate Zone ${climateZone}): ${equipment.length} equipment, ${plenums.length} plenums, ${terminals.length} terminals, ${ductRuns.length} duct/lineset runs.${omittedReturnNote}`
      : `Auto-populated ${load.recommendedTons}-Ton ${systemType} (${load.designTotalCfm} CFM, Climate Zone ${climateZone}): ${equipment.length} equipment, ${plenums.length} plenums, ${terminals.length} terminals, ${ductRuns.length} duct/lineset runs.${omittedReturnNote}`

  return {
    levelId,
    codeEdition,
    climateZone,
    systemType,
    plenumLocation,
    load,
    equipmentSpec,
    ventilation,
    equipment,
    plenums,
    terminals,
    ductRuns,
    summary: summaryText,
  }
}
