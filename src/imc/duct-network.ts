/**
 * Deterministic ACCA Manual D Fan-Static (ASP / TEL) Friction-Rate Solver,
 * Connected Duct Network CFM Propagation, Port-Coincidence Graph Builder,
 * and Existing-Section Grader (`src/imc/duct-network.ts`).
 *
 * Inspired by MIT-licensed patterns from `@openmep/hvac-domain` and extended with
 * `@kruschdev/pascal-plugin-hvac` material roughness multipliers (galvanized, ductboard,
 * R-6/R-8 flex), residential/commercial occupancy velocity caps, live Pascal scene
 * network extraction (`hvac:*` + native `duct-*`), and idempotent resize patch batching.
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import { type SceneNodeLike, resolveNodeLevelId } from './framing-interop'
import { flatOvalEquivalentDiameterIn } from './sizing'
import { type DuctMaterial, HVAC_EQUIPMENT_SPECS, INCHES_TO_METERS, METERS_TO_FEET, type OccupancyType } from './tables'

/** Default low-velocity equal-friction target, in. w.g. per 100 ft. */
export const DEFAULT_EQUAL_FRICTION_RATE_PER_100FT = 0.08

/** ACCA Manual D acceptable design friction-rate wedge, in. w.g. per 100 ft. */
export const MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT = { min: 0.06, max: 0.18 } as const

/** Default 3D port-coincidence tolerance in metres (5 cm). */
export const DEFAULT_PORT_COINCIDENCE_TOLERANCE_M = 0.05

/** Default scene extraction endpoint/tap snap tolerance in metres (15 cm, strictly below 16" joist spacing). */
export const DEFAULT_SCENE_EXTRACT_TOLERANCE_M = 0.15

/** Shared default terminal equivalent lengths (feet) per airflow type (Manual D boot/grille losses). */
export const DEFAULT_TERMINAL_EQUIVALENT_LENGTH_FT: Readonly<Record<SizedNetworkAirflowType, number>> = {
  supply: 30,
  return: 15,
  exhaust: 15,
  'outside-air': 15,
}

/** Standard galvanized spiral/round duct diameters in inches (3" to 60"). */
export const STANDARD_ROUND_DUCT_SIZES_IN = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 26, 28, 30,
  32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58, 60,
] as const

const ASHRAE_FRICTION_COEFF = 0.109136
const ASHRAE_FLOW_EXP = 1.9
const ASHRAE_DIAMETER_EXP = 5.02

export type DuctNetworkRole = 'main' | 'branch' | 'runout'
export type NetworkAirflowType = 'supply' | 'return' | 'exhaust' | 'outside-air' | 'unknown'
export type SizedNetworkAirflowType = Exclude<NetworkAirflowType, 'unknown'>
export type DuctAirMaterial = Extract<DuctMaterial, 'galvanized-sheet' | 'ductboard' | 'flex-r8' | 'flex-r6'>

export const SIZED_NETWORK_AIRFLOW_TYPES: readonly SizedNetworkAirflowType[] = [
  'supply',
  'return',
  'exhaust',
  'outside-air',
]

export type DuctNetworkErrorCode =
  | 'invalid-airflow'
  | 'invalid-diameter'
  | 'invalid-friction-rate'
  | 'invalid-velocity'
  | 'invalid-fan'
  | 'non-positive-available-static'
  | 'duplicate-element-ref'
  | 'invalid-terminal-airflow'
  | 'missing-length'
  | 'invalid-section'
  | 'diameter-exceeds-standard-range'
  | 'invalid-tolerance'
  | 'invalid-port'
  | 'duct-sizing-failed'

export class DuctNetworkSizingError extends Error {
  readonly code: DuctNetworkErrorCode
  readonly subject: string | number

  constructor(code: DuctNetworkErrorCode, subject: string | number, message: string) {
    super(message)
    this.name = 'DuctNetworkSizingError'
    this.code = code
    this.subject = subject
  }
}

export type ExistingDuctSection =
  | { shape: 'round'; diameterIn: number }
  | { shape: 'rectangular' | 'oval'; widthIn: number; heightIn: number }

export type ExactRoundDuctRecommendation = {
  cfm: number
  material: DuctAirMaterial
  roughnessMultiplier: number
  exactDiameterIn: number
  standardDiameterIn: number
  velocityFpm: number
  /** Maximum velocity cap applied in FPM, or `null` when unbounded. */
  maxVelocityFpm: number | null
  frictionRateInWgPer100Ft: number
  targetFrictionRateInWgPer100Ft: number
  governingConstraint: 'friction' | 'velocity'
}

export type DuctSizeGradeStatus = 'ok' | 'undersized' | 'oversized'

export type DuctSectionGrade = {
  status: DuctSizeGradeStatus
  /** Circular friction-equivalent diameter (inches). */
  actualDiameterIn: number
  recommendedDiameterIn: number
  /** True cross-sectional air velocity (FPM) computed from actual duct area, not Huebscher De. */
  actualVelocityFpm: number
  actualFrictionRateInWgPer100Ft: number
  velocityExceeded: boolean
}

export type ManualDFanStaticInput = {
  /** Blower external static pressure at design airflow, in. w.g. */
  externalStaticInWg: number
  /** Pressure drops outside the duct runs (coil, filter, supply-register, return-grille, damper), in. w.g. */
  componentLossesInWg?: Readonly<Record<string, number>>
}

export type EffectivePathSummary = {
  airflowType: SizedNetworkAirflowType
  terminalItemId: string
  itemRefs: readonly string[]
  measuredLengthFt: number
  equivalentLengthFt: number
  effectiveLengthFt: number
}

export type ManualDDesignFrictionRate = {
  externalStaticInWg: number
  componentLossesInWg: number
  availableStaticInWg: number
  totalEffectiveLengthFt: number
  frictionRateInWgPer100Ft: number
  withinManualDWedge: boolean
  paths: readonly EffectivePathSummary[]
}

export type ManualDNetworkItemBase = {
  id: string
  elementRef: string
  airflowType?: NetworkAirflowType
  connectedItemRefs?: readonly string[]
}

export type ManualDNetworkSegment = ManualDNetworkItemBase & {
  kind: 'segment'
  /** Measured physical duct length in feet (required on traversed supply/return segments when fan static is supplied). */
  lengthFt?: number
  /** Duct material roughness (defaults to options.defaultMaterial or 'galvanized-sheet'). */
  material?: DuctAirMaterial
  /** Optional drawn section to grade against the deterministic recommendation. */
  existing?: ExistingDuctSection
  /** True when the scene duct node is explicitly authored as a supply-trunk or return-trunk. */
  isTrunk?: boolean
}

export type ManualDNetworkNode = ManualDNetworkItemBase & {
  kind: 'fitting' | 'terminal' | 'equipment'
  /** Terminals only: engineer-supplied design airflow in CFM. */
  requiredCfm?: number | null
  /** Fittings & terminals: Manual D equivalent length of straight duct for fitting loss, feet. */
  equivalentLengthFt?: number
}

export type ManualDNetworkItem = ManualDNetworkSegment | ManualDNetworkNode

export type ManualDNetworkFindingCode =
  | 'dangling-reference'
  | 'missing-required-cfm'
  | 'no-equipment-path'
  | 'mixed-system-segment'
  | 'missing-equivalent-length'
  | 'friction-rate-out-of-range'
  | 'undersized'
  | 'oversized'

export type ManualDNetworkFinding = {
  code: ManualDNetworkFindingCode
  severity: 'error' | 'warning' | 'info'
  itemId: string
  elementRef: string
  message: string
}

export type ManualDSegmentSizingResult = {
  itemId: string
  elementRef: string
  airflowType: SizedNetworkAirflowType
  cfm: number
  role: DuctNetworkRole
  terminalItemIds: readonly string[]
  recommended: ExactRoundDuctRecommendation
  grade: DuctSectionGrade | null
}

export type ManualDNetworkSizingOptions = {
  airflowTypes?: readonly SizedNetworkAirflowType[]
  fan?: ManualDFanStaticInput | null
  frictionRateInWgPer100Ft?: number
  occupancy?: OccupancyType
  defaultMaterial?: DuctAirMaterial
}

export type ManualDNetworkSizingResult = {
  design: ManualDDesignFrictionRate | null
  frictionRateInWgPer100Ft: number
  occupancy: OccupancyType
  defaultMaterial: DuctAirMaterial
  segments: readonly ManualDSegmentSizingResult[]
  findings: readonly ManualDNetworkFinding[]
  summary: {
    sizedSegments: number
    errorCount: number
    warningCount: number
    infoCount: number
    undersizedCount: number
    oversizedCount: number
  }
}

export type DuctPortRef = {
  itemRef: string
  position: readonly [number, number, number]
  airflowType?: NetworkAirflowType
}

/**
 * Role-based maximum air velocities (FPM).
 * Residential caps align with `MAX_DUCT_VELOCITY_FPM` in `src/imc/tables.ts` (ACCA Manual D).
 * Commercial caps follow ASHRAE Fundamentals low-velocity role limits (main / branch / runout).
 */
const VELOCITY_CAPS_BY_OCCUPANCY: Readonly<
  Record<OccupancyType, Readonly<Record<SizedNetworkAirflowType, Readonly<Record<DuctNetworkRole, number>>>>>
> = {
  residential: {
    supply: { main: 900, branch: 700, runout: 600 },
    return: { main: 700, branch: 600, runout: 500 },
    exhaust: { main: 800, branch: 700, runout: 600 },
    'outside-air': { main: 700, branch: 600, runout: 500 },
  },
  commercial: {
    supply: { main: 1300, branch: 900, runout: 700 },
    return: { main: 1200, branch: 800, runout: 600 },
    exhaust: { main: 1500, branch: 1000, runout: 800 },
    'outside-air': { main: 1000, branch: 800, runout: 600 },
  },
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000
const round3 = (n: number): number => Math.round(n * 1000) / 1000

/** Material roughness multiplier aligned with ACCA Manual D and `src/imc/sizing.ts`. */
export function ductRoughnessMultiplier(material: DuctAirMaterial = 'galvanized-sheet'): number {
  if (material === 'flex-r8' || material === 'flex-r6') return 1.65
  if (material === 'ductboard') return 1.35
  return 1.0
}

/** Recommended maximum air velocity (FPM) by occupancy, airflow system, and duct role. */
export function recommendedNetworkMaxVelocityFpm(
  airflowType: SizedNetworkAirflowType,
  role: DuctNetworkRole,
  occupancy: OccupancyType = 'residential',
): number {
  return VELOCITY_CAPS_BY_OCCUPANCY[occupancy][airflowType][role]
}

function assertPositiveFinite(value: number, code: DuctNetworkErrorCode, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new DuctNetworkSizingError(code, value, `${label} must be a positive finite number, got ${value}.`)
  }
}

/** Round duct air velocity (FPM) at a given CFM and internal diameter (inches). */
export function roundDuctVelocityFpmExact(cfm: number, diameterIn: number): number {
  assertPositiveFinite(cfm, 'invalid-airflow', 'cfm')
  assertPositiveFinite(diameterIn, 'invalid-diameter', 'diameterIn')
  return cfm / ((Math.PI / 4) * Math.pow(diameterIn / 12, 2))
}

/** True cross-sectional area (sq ft) of a round, rectangular, or flat-oval duct section. */
export function ductSectionAreaSqFt(section: ExistingDuctSection): number {
  if (section.shape === 'round') {
    assertPositiveFinite(section.diameterIn, 'invalid-section', 'existing.diameterIn')
    return (Math.PI / 4) * Math.pow(section.diameterIn / 12, 2)
  }
  assertPositiveFinite(section.widthIn, 'invalid-section', 'existing.widthIn')
  assertPositiveFinite(section.heightIn, 'invalid-section', 'existing.heightIn')
  if (section.shape === 'oval') {
    const a = Math.max(section.widthIn, section.heightIn)
    const b = Math.min(section.widthIn, section.heightIn)
    return ((Math.PI * b * b) / 4 + b * (a - b)) / 144
  }
  return (section.widthIn * section.heightIn) / 144
}

/** Round duct friction loss rate (in. w.g. per 100 ft) including material roughness factor. */
export function roundDuctFrictionRateExact(
  cfm: number,
  diameterIn: number,
  material: DuctAirMaterial = 'galvanized-sheet',
): number {
  assertPositiveFinite(cfm, 'invalid-airflow', 'cfm')
  assertPositiveFinite(diameterIn, 'invalid-diameter', 'diameterIn')
  const roughMult = ductRoughnessMultiplier(material)
  return (ASHRAE_FRICTION_COEFF * roughMult * Math.pow(cfm, ASHRAE_FLOW_EXP)) / Math.pow(diameterIn, ASHRAE_DIAMETER_EXP)
}

/**
 * Deterministic equal-friction + velocity-capped round duct sizing.
 * Selects the smallest standard round diameter >= max(d_friction, d_velocity).
 */
export function sizeRoundDuctExact(input: {
  cfm: number
  role?: DuctNetworkRole
  airflowType?: SizedNetworkAirflowType
  frictionRateInWgPer100Ft?: number
  maxVelocityFpm?: number | null
  occupancy?: OccupancyType
  material?: DuctAirMaterial
}): ExactRoundDuctRecommendation {
  const airflowType = input.airflowType ?? 'supply'
  const role = input.role ?? 'main'
  const occupancy = input.occupancy ?? 'residential'
  const material = input.material ?? 'galvanized-sheet'
  const targetFrictionRate = input.frictionRateInWgPer100Ft ?? DEFAULT_EQUAL_FRICTION_RATE_PER_100FT

  assertPositiveFinite(input.cfm, 'invalid-airflow', 'cfm')
  assertPositiveFinite(targetFrictionRate, 'invalid-friction-rate', 'frictionRateInWgPer100Ft')

  const roughMult = ductRoughnessMultiplier(material)
  let exactDiameterIn = Math.pow(
    (ASHRAE_FRICTION_COEFF * roughMult * Math.pow(input.cfm, ASHRAE_FLOW_EXP)) / targetFrictionRate,
    1 / ASHRAE_DIAMETER_EXP,
  )
  let governingConstraint: 'friction' | 'velocity' = 'friction'

  const maxVelocityFpm: number | null =
    input.maxVelocityFpm === null
      ? null
      : (input.maxVelocityFpm ?? recommendedNetworkMaxVelocityFpm(airflowType, role, occupancy))

  if (maxVelocityFpm !== null) {
    assertPositiveFinite(maxVelocityFpm, 'invalid-velocity', 'maxVelocityFpm')
    const velocityDiameter = 12 * Math.sqrt((4 * (input.cfm / maxVelocityFpm)) / Math.PI)
    if (velocityDiameter > exactDiameterIn) {
      exactDiameterIn = velocityDiameter
      governingConstraint = 'velocity'
    }
  }

  const standardDiameterIn = STANDARD_ROUND_DUCT_SIZES_IN.find((d) => d >= exactDiameterIn)
  if (standardDiameterIn === undefined) {
    throw new DuctNetworkSizingError(
      'diameter-exceeds-standard-range',
      round3(exactDiameterIn),
      `Required diameter ${round3(exactDiameterIn)} in exceeds largest standard round duct (${STANDARD_ROUND_DUCT_SIZES_IN[STANDARD_ROUND_DUCT_SIZES_IN.length - 1]} in).`,
    )
  }

  return {
    cfm: input.cfm,
    material,
    roughnessMultiplier: roughMult,
    exactDiameterIn: round3(exactDiameterIn),
    standardDiameterIn,
    velocityFpm: round3(roundDuctVelocityFpmExact(input.cfm, standardDiameterIn)),
    maxVelocityFpm,
    frictionRateInWgPer100Ft: round4(roundDuctFrictionRateExact(input.cfm, standardDiameterIn, material)),
    targetFrictionRateInWgPer100Ft: round4(targetFrictionRate),
    governingConstraint,
  }
}

/**
 * Resolve an existing round, rectangular, or flat-oval duct section to its unclamped ASHRAE
 * circular friction-equivalent diameter (inches).
 */
export function resolveExistingSectionEquivalentDiameterIn(section: ExistingDuctSection): number {
  if (section.shape === 'round') {
    assertPositiveFinite(section.diameterIn, 'invalid-section', 'existing.diameterIn')
    return section.diameterIn
  }
  assertPositiveFinite(section.widthIn, 'invalid-section', 'existing.widthIn')
  assertPositiveFinite(section.heightIn, 'invalid-section', 'existing.heightIn')
  if (section.shape === 'oval') {
    return flatOvalEquivalentDiameterIn(section.widthIn, section.heightIn)
  }
  // Unclamped Huebscher De matching flat-oval validation semantics
  return (1.3 * Math.pow(section.widthIn * section.heightIn, 0.625)) / Math.pow(section.widthIn + section.heightIn, 0.25)
}

function nextStandardDiameterStepIn(standardDiameterIn: number): number {
  const idx = STANDARD_ROUND_DUCT_SIZES_IN.indexOf(standardDiameterIn as (typeof STANDARD_ROUND_DUCT_SIZES_IN)[number])
  if (idx >= 0 && idx + 1 < STANDARD_ROUND_DUCT_SIZES_IN.length) {
    return STANDARD_ROUND_DUCT_SIZES_IN[idx + 1]! - standardDiameterIn
  }
  return standardDiameterIn >= 16 ? 2 : 1
}

/**
 * Grade an existing round, rectangular, or flat-oval duct section against the deterministic
 * recommendation. Uses true cross-sectional area for velocity (never Huebscher De) and
 * circular friction-equivalent diameter strictly for friction-rate & size comparison.
 */
export function gradeExistingDuctSection(input: {
  existing: ExistingDuctSection
  recommended: ExactRoundDuctRecommendation
  toleranceIn?: number
}): DuctSectionGrade {
  const tolerance = input.toleranceIn ?? 0.25
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new DuctNetworkSizingError('invalid-tolerance', tolerance, `toleranceIn must be finite and >= 0, got ${tolerance}.`)
  }
  const actualDiameterIn = resolveExistingSectionEquivalentDiameterIn(input.existing)
  const areaSqFt = ductSectionAreaSqFt(input.existing)
  const actualVelocityFpm = round3(input.recommended.cfm / areaSqFt)
  const actualFrictionRateInWgPer100Ft = round4(
    roundDuctFrictionRateExact(input.recommended.cfm, actualDiameterIn, input.recommended.material),
  )
  const velocityExceeded =
    input.recommended.maxVelocityFpm !== null && actualVelocityFpm > input.recommended.maxVelocityFpm + 0.5

  // Round ducts must meet standardDiameterIn; non-round ducts are compared against exactDiameterIn
  // so wide rect/oval ducts (> 16" where round trade sizes jump by 2") are not falsely flagged undersized.
  const minRequiredDiameterIn =
    input.existing.shape === 'round' ? input.recommended.standardDiameterIn : input.recommended.exactDiameterIn
  const step = nextStandardDiameterStepIn(input.recommended.standardDiameterIn)

  let status: DuctSizeGradeStatus = 'ok'
  if (actualDiameterIn < minRequiredDiameterIn - tolerance || velocityExceeded) {
    status = 'undersized'
  } else if (actualDiameterIn > input.recommended.standardDiameterIn + step + tolerance) {
    status = 'oversized'
  }

  return {
    status,
    actualDiameterIn: round3(actualDiameterIn),
    recommendedDiameterIn: input.recommended.standardDiameterIn,
    actualVelocityFpm,
    actualFrictionRateInWgPer100Ft,
    velocityExceeded,
  }
}

const isSystemCompatible = (airflowType: NetworkAirflowType | undefined, system: SizedNetworkAirflowType): boolean =>
  airflowType === undefined || airflowType === 'unknown' || airflowType === system

/**
 * Connect duct network items whose 3D ports coincide within `toleranceM` (default 5 cm),
 * using a 3D spatial hash grid (O(P) expected) while keeping incompatible airflow systems
 * separated and allowing unclassified equipment/plenums to join any system.
 */
export function connectCoincidentDuctPorts(
  ports: readonly DuctPortRef[],
  options: { toleranceM?: number } = {},
): Map<string, string[]> {
  const toleranceM = options.toleranceM ?? DEFAULT_PORT_COINCIDENCE_TOLERANCE_M
  if (!Number.isFinite(toleranceM) || toleranceM < 0) {
    throw new DuctNetworkSizingError('invalid-tolerance', toleranceM, `toleranceM must be finite and >= 0, got ${toleranceM}.`)
  }
  const tolSq = toleranceM * toleranceM
  const adj = new Map<string, Set<string>>()

  for (const p of ports) {
    if (!p.itemRef || !p.position.every(Number.isFinite)) {
      throw new DuctNetworkSizingError('invalid-port', p.itemRef || '(empty)', `Port for ${p.itemRef} has invalid coordinates.`)
    }
    if (!adj.has(p.itemRef)) adj.set(p.itemRef, new Set())
  }

  const cellSize = Math.max(toleranceM, 1e-6)
  const cellKey = (cx: number, cy: number, cz: number): string => `${cx},${cy},${cz}`
  const grid = new Map<string, number[]>()

  for (let i = 0; i < ports.length; i += 1) {
    const p = ports[i]!
    const cx = Math.floor(p.position[0] / cellSize)
    const cy = Math.floor(p.position[1] / cellSize)
    const cz = Math.floor(p.position[2] / cellSize)
    const key = cellKey(cx, cy, cz)
    const bucket = grid.get(key)
    if (bucket) bucket.push(i)
    else grid.set(key, [i])
  }

  for (let i = 0; i < ports.length; i += 1) {
    const a = ports[i]!
    const sysA = a.airflowType ?? 'unknown'
    const cx = Math.floor(a.position[0] / cellSize)
    const cy = Math.floor(a.position[1] / cellSize)
    const cz = Math.floor(a.position[2] / cellSize)

    for (let dxCell = -1; dxCell <= 1; dxCell += 1) {
      for (let dyCell = -1; dyCell <= 1; dyCell += 1) {
        for (let dzCell = -1; dzCell <= 1; dzCell += 1) {
          const bucket = grid.get(cellKey(cx + dxCell, cy + dyCell, cz + dzCell))
          if (!bucket) continue
          for (const j of bucket) {
            if (j <= i) continue
            const b = ports[j]!
            if (a.itemRef === b.itemRef) continue
            const sysB = b.airflowType ?? 'unknown'
            if (sysA !== 'unknown' && sysB !== 'unknown' && sysA !== sysB) continue
            const dx = a.position[0] - b.position[0]
            const dy = a.position[1] - b.position[1]
            const dz = a.position[2] - b.position[2]
            if (dx * dx + dy * dy + dz * dz <= tolSq) {
              adj.get(a.itemRef)!.add(b.itemRef)
              adj.get(b.itemRef)!.add(a.itemRef)
            }
          }
        }
      }
    }
  }

  const out = new Map<string, string[]>()
  for (const [ref, neighbors] of [...adj.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    out.set(ref, [...neighbors].sort())
  }
  return out
}

function validateFanStatic(fan: ManualDFanStaticInput): {
  externalStaticInWg: number
  componentLossesInWg: number
  availableStaticInWg: number
} {
  if (!Number.isFinite(fan.externalStaticInWg) || fan.externalStaticInWg <= 0) {
    throw new DuctNetworkSizingError(
      'invalid-fan',
      'fan',
      `fan.externalStaticInWg must be a positive finite number in in. w.g., got ${fan.externalStaticInWg}.`,
    )
  }
  let componentLossesInWg = 0
  for (const [name, loss] of Object.entries(fan.componentLossesInWg ?? {})) {
    if (!Number.isFinite(loss) || loss < 0) {
      throw new DuctNetworkSizingError(
        'invalid-fan',
        name,
        `fan.componentLossesInWg.${name} must be a finite non-negative number in in. w.g., got ${loss}.`,
      )
    }
    componentLossesInWg += loss
  }
  const availableStaticInWg = fan.externalStaticInWg - componentLossesInWg
  if (availableStaticInWg <= 0 || round4(availableStaticInWg) <= 0) {
    throw new DuctNetworkSizingError(
      'non-positive-available-static',
      'fan',
      `Component losses (${round4(componentLossesInWg)} in. w.g.) consume blower ESP (${fan.externalStaticInWg} in. w.g.); no available static pressure remains.`,
    )
  }
  return { externalStaticInWg: fan.externalStaticInWg, componentLossesInWg, availableStaticInWg }
}

/**
 * Direct ACCA Manual D friction-rate worksheet calculator:
 *   ASP = externalStaticInWg - sum(componentLossesInWg)
 *   TEL = longestSupplyEffectiveLengthFt + longestReturnEffectiveLengthFt
 *   FR  = ASP * 100 / TEL
 */
export function calculateManualDFrictionRate(input: {
  fan: ManualDFanStaticInput
  supplyPaths: ReadonlyArray<{ id: string; measuredLengthFt: number; equivalentLengthFt?: number }>
  returnPaths?: ReadonlyArray<{ id: string; measuredLengthFt: number; equivalentLengthFt?: number }>
}): ManualDDesignFrictionRate {
  const fan = validateFanStatic(input.fan)
  const paths: EffectivePathSummary[] = []

  const pickLongest = (
    airflowType: SizedNetworkAirflowType,
    runs: ReadonlyArray<{ id: string; measuredLengthFt: number; equivalentLengthFt?: number }>,
  ): void => {
    const sorted = [...runs].sort((a, b) => a.id.localeCompare(b.id))
    let best: EffectivePathSummary | null = null
    for (const run of sorted) {
      if (!Number.isFinite(run.measuredLengthFt) || run.measuredLengthFt < 0) {
        throw new DuctNetworkSizingError('missing-length', run.id, `Path ${run.id} measuredLengthFt must be >= 0.`)
      }
      const eq = run.equivalentLengthFt ?? 0
      if (!Number.isFinite(eq) || eq < 0) {
        throw new DuctNetworkSizingError('missing-length', run.id, `Path ${run.id} equivalentLengthFt must be >= 0.`)
      }
      const effectiveLengthFt = round4(run.measuredLengthFt + eq)
      if (!best || effectiveLengthFt > best.effectiveLengthFt) {
        best = {
          airflowType,
          terminalItemId: run.id,
          itemRefs: [run.id],
          measuredLengthFt: round4(run.measuredLengthFt),
          equivalentLengthFt: round4(eq),
          effectiveLengthFt,
        }
      }
    }
    if (best) paths.push(best)
  }

  pickLongest('supply', input.supplyPaths)
  if (input.returnPaths && input.returnPaths.length > 0) {
    pickLongest('return', input.returnPaths)
  }

  const rawTel = paths.reduce((sum, p) => sum + p.effectiveLengthFt, 0)
  const totalEffectiveLengthFt = round4(rawTel)
  if (totalEffectiveLengthFt <= 0) {
    throw new DuctNetworkSizingError('missing-length', 'fan', 'Total effective length must be > 0 ft.')
  }

  const rawFr = (fan.availableStaticInWg * 100) / rawTel
  const frictionRateInWgPer100Ft = round4(rawFr)
  if (frictionRateInWgPer100Ft <= 0) {
    throw new DuctNetworkSizingError(
      'non-positive-available-static',
      'fan',
      `Derived Manual D friction rate (${rawFr}) rounds to zero; increase blower ESP or shorten runs.`,
    )
  }
  const withinManualDWedge =
    frictionRateInWgPer100Ft >= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min &&
    frictionRateInWgPer100Ft <= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.max

  return {
    externalStaticInWg: fan.externalStaticInWg,
    componentLossesInWg: round4(fan.componentLossesInWg),
    availableStaticInWg: round4(fan.availableStaticInWg),
    totalEffectiveLengthFt,
    frictionRateInWgPer100Ft,
    withinManualDWedge,
    paths,
  }
}

/**
 * Propagate terminal CFM along deterministic shortest compatible paths to equipment,
 * optionally derive ACCA Manual D design friction rate from blower static pressure and
 * supply/return TEL, size every traversed duct segment (honoring duct material roughness
 * and occupancy velocity caps), and grade any existing drawn sections.
 */
export function sizeManualDDuctNetwork(
  items: readonly ManualDNetworkItem[],
  options: ManualDNetworkSizingOptions = {},
): ManualDNetworkSizingResult {
  const systems = options.airflowTypes ?? SIZED_NETWORK_AIRFLOW_TYPES
  const occupancy = options.occupancy ?? 'residential'
  const defaultMaterial = options.defaultMaterial ?? 'galvanized-sheet'
  const fan = options.fan ? validateFanStatic(options.fan) : null

  if (options.frictionRateInWgPer100Ft !== undefined) {
    assertPositiveFinite(options.frictionRateInWgPer100Ft, 'invalid-friction-rate', 'options.frictionRateInWgPer100Ft')
  }

  const itemByRef = new Map<string, ManualDNetworkItem>()
  const adjacency = new Map<string, Set<string>>()
  const findings: ManualDNetworkFinding[] = []
  const missingEqLenWarned = new Set<string>()

  for (const item of items) {
    if (itemByRef.has(item.elementRef)) {
      throw new DuctNetworkSizingError(
        'duplicate-element-ref',
        item.elementRef,
        `Network contains duplicate elementRef ${item.elementRef}.`,
      )
    }
    itemByRef.set(item.elementRef, item)
    adjacency.set(item.elementRef, new Set())
  }

  for (const item of items) {
    for (const connectedRef of item.connectedItemRefs ?? []) {
      if (!itemByRef.has(connectedRef)) {
        findings.push({
          code: 'dangling-reference',
          severity: 'error',
          itemId: item.id,
          elementRef: item.elementRef,
          message: `${item.elementRef} references missing item ${connectedRef}.`,
        })
      } else {
        adjacency.get(item.elementRef)!.add(connectedRef)
        adjacency.get(connectedRef)!.add(item.elementRef)
      }
    }
  }

  // Pre-sort neighbor lists once for deterministic O(1)-cursor BFS
  const sortedNeighbors = new Map<string, readonly string[]>()
  for (const [ref, neighbors] of adjacency.entries()) {
    sortedNeighbors.set(ref, [...neighbors].sort())
  }

  // Flag terminals with missing requiredCfm (error for supply, info for return/exhaust/outside-air).
  for (const item of items) {
    if (
      item.kind === 'terminal' &&
      item.airflowType !== undefined &&
      (systems as readonly NetworkAirflowType[]).includes(item.airflowType) &&
      item.requiredCfm == null
    ) {
      findings.push({
        code: 'missing-required-cfm',
        severity: item.airflowType === 'supply' ? 'error' : 'info',
        itemId: item.id,
        elementRef: item.elementRef,
        message: `${item.airflowType} terminal ${item.elementRef} has no requiredCfm; supply engineer-approved airflow rather than estimating.`,
      })
    }
  }

  type SegmentLoad = {
    item: ManualDNetworkSegment
    system: SizedNetworkAirflowType
    cfm: number
    terminalItemIds: Set<string>
  }

  const loads = new Map<string, Map<SizedNetworkAirflowType, SegmentLoad>>()
  const candidateFanPaths: Array<{ equipmentRef: string; path: EffectivePathSummary }> = []

  const terminals = items
    .filter(
      (item): item is ManualDNetworkNode & { kind: 'terminal'; airflowType: SizedNetworkAirflowType; requiredCfm: number } =>
        item.kind === 'terminal' &&
        item.requiredCfm != null &&
        item.airflowType !== undefined &&
        (systems as readonly NetworkAirflowType[]).includes(item.airflowType),
    )
    .sort((a, b) => a.elementRef.localeCompare(b.elementRef))

  for (const terminal of terminals) {
    const system = terminal.airflowType
    if (!Number.isFinite(terminal.requiredCfm) || terminal.requiredCfm <= 0) {
      throw new DuctNetworkSizingError(
        'invalid-terminal-airflow',
        terminal.elementRef,
        `${system} terminal ${terminal.elementRef} requires a positive finite requiredCfm.`,
      )
    }

    const queue: string[] = [terminal.elementRef]
    let head = 0
    const seen = new Set<string>(queue)
    const parent = new Map<string, string>()
    let equipmentRef: string | undefined

    while (head < queue.length && equipmentRef === undefined) {
      const currentRef = queue[head++]!
      for (const neighborRef of sortedNeighbors.get(currentRef) ?? []) {
        if (seen.has(neighborRef)) continue
        const neighbor = itemByRef.get(neighborRef)!
        // Leaf terminal nodes never act as conduits for another terminal's airflow
        if (neighbor.kind === 'terminal') continue
        if (!isSystemCompatible(neighbor.airflowType, system)) continue
        seen.add(neighborRef)
        parent.set(neighborRef, currentRef)
        if (neighbor.kind === 'equipment') {
          equipmentRef = neighborRef
          break
        }
        queue.push(neighborRef)
      }
    }

    if (equipmentRef === undefined) {
      findings.push({
        code: 'no-equipment-path',
        severity: 'error',
        itemId: terminal.id,
        elementRef: terminal.elementRef,
        message: `${system} terminal ${terminal.elementRef} has no ${system}-compatible path to equipment.`,
      })
      continue
    }

    // Blower ESP/TEL applies only to supply + return air paths served by the main blower
    if (fan !== null && (system === 'supply' || system === 'return')) {
      const reversed: string[] = []
      for (let ref = parent.get(equipmentRef)!; ref !== terminal.elementRef; ref = parent.get(ref)!) {
        reversed.push(ref)
      }
      reversed.push(terminal.elementRef)
      const refs = reversed.reverse()

      let measuredLengthFt = 0
      let equivalentLengthFt = 0
      for (const ref of refs) {
        const item = itemByRef.get(ref)!
        if (item.kind === 'segment') {
          if (item.lengthFt == null || !Number.isFinite(item.lengthFt) || item.lengthFt < 0) {
            throw new DuctNetworkSizingError(
              'missing-length',
              item.elementRef,
              `${item.elementRef} needs a finite non-negative lengthFt to size from fan available static pressure.`,
            )
          }
          measuredLengthFt += item.lengthFt
        } else if (item.kind === 'fitting' || item.kind === 'terminal') {
          if (item.equivalentLengthFt == null) {
            if (item.kind === 'fitting' && !missingEqLenWarned.has(item.elementRef)) {
              missingEqLenWarned.add(item.elementRef)
              findings.push({
                code: 'missing-equivalent-length',
                severity: 'warning',
                itemId: item.id,
                elementRef: item.elementRef,
                message: `${item.elementRef} has no equivalentLengthFt; its fitting loss is counted as zero in TEL.`,
              })
            }
          } else if (!Number.isFinite(item.equivalentLengthFt) || item.equivalentLengthFt < 0) {
            throw new DuctNetworkSizingError(
              'missing-length',
              item.elementRef,
              `${item.elementRef} equivalentLengthFt must be finite and >= 0.`,
            )
          } else {
            equivalentLengthFt += item.equivalentLengthFt
          }
        }
      }
      const effectiveLengthFt = round4(measuredLengthFt + equivalentLengthFt)
      candidateFanPaths.push({
        equipmentRef,
        path: {
          airflowType: system,
          terminalItemId: terminal.id,
          itemRefs: refs,
          measuredLengthFt: round4(measuredLengthFt),
          equivalentLengthFt: round4(equivalentLengthFt),
          effectiveLengthFt,
        },
      })
    }

    for (let ref = equipmentRef; ref !== terminal.elementRef; ref = parent.get(ref)!) {
      const item = itemByRef.get(ref)!
      if (item.kind !== 'segment') continue
      const bySystem = loads.get(ref) ?? new Map<SizedNetworkAirflowType, SegmentLoad>()
      const load = bySystem.get(system) ?? { item, system, cfm: 0, terminalItemIds: new Set<string>() }
      load.cfm += terminal.requiredCfm
      load.terminalItemIds.add(terminal.id)
      bySystem.set(system, load)
      loads.set(ref, bySystem)
    }
  }

  // Identify mixed-system unclassified segments up front so they are excluded from blower TEL
  const mixedSegmentRefs = new Set<string>()
  for (const [elementRef, bySystem] of loads.entries()) {
    if (bySystem.size > 1) mixedSegmentRefs.add(elementRef)
  }

  let design: ManualDDesignFrictionRate | null = null
  if (fan !== null) {
    // Group clean (non-mixed) supply/return effective paths per equipmentRef so multi-AHU scenes
    // never combine Equipment A's supply path with Equipment B's return path.
    const longestByEquipment = new Map<string, Map<SizedNetworkAirflowType, EffectivePathSummary>>()
    for (const { equipmentRef, path } of candidateFanPaths) {
      if (path.itemRefs.some((ref) => mixedSegmentRefs.has(ref))) continue
      const bySys = longestByEquipment.get(equipmentRef) ?? new Map<SizedNetworkAirflowType, EffectivePathSummary>()
      const existing = bySys.get(path.airflowType)
      if (!existing || path.effectiveLengthFt > existing.effectiveLengthFt) {
        bySys.set(path.airflowType, path)
      }
      longestByEquipment.set(equipmentRef, bySys)
    }

    let criticalPaths: EffectivePathSummary[] = []
    let criticalTel = -1
    for (const eqRef of [...longestByEquipment.keys()].sort()) {
      const paths = [...longestByEquipment.get(eqRef)!.values()].sort((a, b) => a.airflowType.localeCompare(b.airflowType))
      const tel = paths.reduce((sum, p) => sum + p.effectiveLengthFt, 0)
      if (tel > criticalTel) {
        criticalTel = tel
        criticalPaths = paths
      }
    }

    if (criticalPaths.length > 0) {
      const totalEffectiveLengthFt = round4(criticalTel)
      if (totalEffectiveLengthFt <= 0) {
        throw new DuctNetworkSizingError(
          'missing-length',
          'fan',
          'Total effective length is zero: supply lengthFt on traversed supply/return segments (and equivalentLengthFt on fittings).',
        )
      }
      const rawFr = (fan.availableStaticInWg * 100) / criticalTel
      const frictionRateInWgPer100Ft = round4(rawFr)
      if (frictionRateInWgPer100Ft <= 0) {
        throw new DuctNetworkSizingError(
          'non-positive-available-static',
          'fan',
          `Derived Manual D friction rate (${rawFr}) rounds to zero; increase blower ESP or shorten runs.`,
        )
      }
      const withinManualDWedge =
        frictionRateInWgPer100Ft >= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min &&
        frictionRateInWgPer100Ft <= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.max

      design = {
        externalStaticInWg: fan.externalStaticInWg,
        componentLossesInWg: round4(fan.componentLossesInWg),
        availableStaticInWg: round4(fan.availableStaticInWg),
        totalEffectiveLengthFt,
        frictionRateInWgPer100Ft,
        withinManualDWedge,
        paths: criticalPaths,
      }

      if (!withinManualDWedge) {
        const dir = frictionRateInWgPer100Ft < MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min ? 'below' : 'above'
        findings.push({
          code: 'friction-rate-out-of-range',
          severity: 'warning',
          itemId: 'fan',
          elementRef: 'fan',
          message: `Derived Manual D friction rate ${frictionRateInWgPer100Ft} in. w.g./100 ft is ${dir} the ${MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min}-${MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.max} wedge.`,
        })
      }
    }
  }

  const frictionRateInWgPer100Ft =
    design?.frictionRateInWgPer100Ft ?? options.frictionRateInWgPer100Ft ?? DEFAULT_EQUAL_FRICTION_RATE_PER_100FT

  // Identify segments connected to equipment directly OR through intervening plenums/fittings (no other segment in between)
  const touchesEquipmentThroughFittings = (segRef: string, system: SizedNetworkAirflowType): boolean => {
    const visited = new Set<string>([segRef])
    const q: string[] = [segRef]
    let idx = 0
    while (idx < q.length) {
      const curr = q[idx++]!
      for (const nRef of sortedNeighbors.get(curr) ?? []) {
        if (visited.has(nRef)) continue
        const n = itemByRef.get(nRef)
        if (!n || !isSystemCompatible(n.airflowType, system)) continue
        if (n.kind === 'equipment') return true
        if (n.kind === 'fitting') {
          visited.add(nRef)
          q.push(nRef)
        }
      }
    }
    return false
  }

  const segments: ManualDSegmentSizingResult[] = []
  let undersizedCount = 0
  let oversizedCount = 0

  for (const [elementRef, bySystem] of [...loads.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const entries = [...bySystem.values()]
    if (entries.length > 1) {
      const names = [...bySystem.keys()].join(' and ')
      findings.push({
        code: 'mixed-system-segment',
        severity: 'error',
        itemId: entries[0]!.item.id,
        elementRef,
        message: `${elementRef} is unclassified and carries both ${names} airflow; classify or separate the systems.`,
      })
      continue
    }

    const { item, system, cfm, terminalItemIds } = entries[0]!
    const isMainTrunk =
      Boolean(item.isTrunk) || (terminalItemIds.size > 1 && touchesEquipmentThroughFittings(elementRef, system))
    const role: DuctNetworkRole = isMainTrunk ? 'main' : terminalItemIds.size === 1 ? 'runout' : 'branch'
    const material = item.material ?? defaultMaterial

    let recommended: ExactRoundDuctRecommendation
    try {
      recommended = sizeRoundDuctExact({
        cfm,
        role,
        airflowType: system,
        frictionRateInWgPer100Ft,
        occupancy,
        material,
      })
    } catch (error) {
      const detail = error instanceof DuctNetworkSizingError ? error.message : String(error)
      throw new DuctNetworkSizingError(
        'duct-sizing-failed',
        elementRef,
        `Could not size ${system} duct ${elementRef} at ${cfm.toFixed(1)} CFM: ${detail}`,
      )
    }

    let grade: DuctSectionGrade | null = null
    if (item.existing) {
      grade = gradeExistingDuctSection({ existing: item.existing, recommended })
      if (grade.status === 'undersized') {
        undersizedCount += 1
        findings.push({
          code: 'undersized',
          severity: 'error',
          itemId: item.id,
          elementRef,
          message: `${elementRef} carries ${round3(cfm)} CFM at ${grade.actualDiameterIn} in equivalent; ${recommended.standardDiameterIn} in round (${material}) required (${grade.actualVelocityFpm} FPM, ${grade.actualFrictionRateInWgPer100Ft} in. w.g./100 ft).`,
        })
      } else if (grade.status === 'oversized') {
        oversizedCount += 1
        findings.push({
          code: 'oversized',
          severity: 'info',
          itemId: item.id,
          elementRef,
          message: `${elementRef} is oversized at ${grade.actualDiameterIn} in equivalent for ${round3(cfm)} CFM (${recommended.standardDiameterIn} in round sufficient).`,
        })
      }
    }

    segments.push({
      itemId: item.id,
      elementRef,
      airflowType: system,
      cfm: round3(cfm),
      role,
      terminalItemIds: [...terminalItemIds].sort(),
      recommended,
      grade,
    })
  }

  findings.sort((a, b) => a.elementRef.localeCompare(b.elementRef) || a.code.localeCompare(b.code))
  const errorCount = findings.filter((f) => f.severity === 'error').length
  const warningCount = findings.filter((f) => f.severity === 'warning').length
  const infoCount = findings.filter((f) => f.severity === 'info').length

  return {
    design,
    frictionRateInWgPer100Ft: round4(frictionRateInWgPer100Ft),
    occupancy,
    defaultMaterial,
    segments,
    findings,
    summary: {
      sizedSegments: segments.length,
      errorCount,
      warningCount,
      infoCount,
      undersizedCount,
      oversizedCount,
    },
  }
}

type Vec3 = readonly [number, number, number]

export type LooseSceneNode = {
  id: string
  type?: string
  equipmentKind?: string
  equipmentType?: string
  plenumKind?: string
  terminalKind?: string
  terminalType?: string
  fittingType?: string
  mount?: string
  system?: string
  shape?: string
  material?: string
  diameter?: number
  diameter2?: number
  width?: number
  height?: number
  widthIn?: number
  heightIn?: number
  depthIn?: number
  heightM?: number
  orientation?: string
  sourceNodeId?: string
  targetNodeId?: string
  angle?: number
  branchAngle?: number
  designCfm?: number
  airflowCfm?: number
  position?: Vec3
  rotation?: number | Vec3
  path?: ReadonlyArray<Vec3>
  metadata?: Readonly<Record<string, unknown>>
  [key: string]: unknown
}

const NATIVE_TERMINAL_COLLAR_M = 0.12
const NATIVE_HOST_ROUND_DIAMETER_RANGE_IN = { min: 2, max: 48 } as const
const PLUGIN_HOST_ROUND_DIAMETER_RANGE_IN = { min: 2, max: 36 } as const
const FORBIDDEN_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k]
const rotX = (v: Vec3, t: number): Vec3 => [v[0], v[1] * Math.cos(t) - v[2] * Math.sin(t), v[1] * Math.sin(t) + v[2] * Math.cos(t)]
const rotY = (v: Vec3, t: number): Vec3 => [v[0] * Math.cos(t) + v[2] * Math.sin(t), v[1], -v[0] * Math.sin(t) + v[2] * Math.cos(t)]
const rotZ = (v: Vec3, t: number): Vec3 => [v[0] * Math.cos(t) - v[1] * Math.sin(t), v[0] * Math.sin(t) + v[1] * Math.cos(t), v[2]]
const applyEulerXYZ = (v: Vec3, e: Vec3): Vec3 => rotX(rotY(rotZ(v, e[2]), e[1]), e[0])

function extractYawRad(rotation: number | Vec3 | undefined): number {
  if (typeof rotation === 'number' && Number.isFinite(rotation)) return rotation
  if (Array.isArray(rotation) && rotation.length >= 2 && typeof rotation[1] === 'number' && Number.isFinite(rotation[1])) {
    return rotation[1]
  }
  return 0
}

function nativeFittingLegLengthM(diameterIn: number): number {
  const safeD = Number.isFinite(diameterIn) && diameterIn > 0 ? diameterIn : 8
  return Math.max(0.14, ((safeD * INCHES_TO_METERS) / 2) * 2.5)
}

function positiveFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function isFiniteVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    typeof value[2] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  )
}

function readTerminalCfmFromNode(node: LooseSceneNode): number | null {
  const fromDesign = positiveFiniteNumber(node.designCfm)
  if (fromDesign !== null) return fromDesign
  const fromAirflow = positiveFiniteNumber(node.airflowCfm)
  if (fromAirflow !== null) return fromAirflow
  const meta = node.metadata
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const fromDirect = positiveFiniteNumber(meta.requiredCfm ?? meta.cfm)
  if (fromDirect !== null) return fromDirect
  const openmep = meta.openmep as Record<string, unknown> | undefined
  if (openmep && typeof openmep === 'object' && !Array.isArray(openmep)) {
    const v = positiveFiniteNumber(openmep.requiredCfm)
    if (v !== null) return v
  }
  const manualD = meta.manualD as Record<string, unknown> | undefined
  if (manualD && typeof manualD === 'object' && !Array.isArray(manualD)) {
    const v = positiveFiniteNumber(manualD.requiredCfm)
    if (v !== null) return v
  }
  return null
}

function mapDuctSystemToAirflow(system: string | undefined): NetworkAirflowType | null {
  if (!system) return 'unknown'
  if (system === 'supply' || system === 'supply-trunk' || system === 'supply-branch') return 'supply'
  if (system === 'return' || system === 'return-trunk' || system === 'return-branch') return 'return'
  if (system === 'exhaust' || system === 'exhaust-duct') return 'exhaust'
  if (system === 'outside-air' || system === 'fresh-air-erv') return 'outside-air'
  return null
}

function mapTerminalKindToAirflow(kind: string | undefined): NetworkAirflowType | null {
  if (!kind) return null
  if (
    kind === 'supply-floor-register' ||
    kind === 'supply-ceiling-diffuser' ||
    kind === 'supply-wall-register' ||
    kind === 'supply-register' ||
    kind === 'diffuser'
  ) {
    return 'supply'
  }
  // Passive transfer-grille has no duct connection (relieves room-to-corridor pressure)
  if (kind === 'return-grille') return 'return'
  if (kind === 'exhaust-grille') return 'exhaust'
  if (kind === 'fresh-air-intake') return 'outside-air'
  return null
}

function nativeFittingPortPositions(node: LooseSceneNode): Vec3[] {
  if (!isFiniteVec3(node.position)) return []
  const rot: Vec3 = isFiniteVec3(node.rotation) ? node.rotation : [0, extractYawRad(node.rotation), 0]
  const d1 = positiveFiniteNumber(node.diameter) ?? 8
  const d2 = positiveFiniteNumber(node.diameter2) ?? d1
  const main = nativeFittingLegLengthM(d1)
  const branch = nativeFittingLegLengthM(d2)
  const ft = node.fittingType ?? 'coupling'
  let locals: Vec3[] = [
    [-main, 0, 0],
    [main, 0, 0],
  ]
  if (ft === 'access-panel') {
    locals = []
  } else if (ft === 'end-cap') {
    locals = [[-0.025, 0, 0]]
  } else if (ft === 'damper' || ft === 'coupling') {
    locals = [
      [-0.1, 0, 0],
      [0.1, 0, 0],
    ]
  } else if (ft === 'elbow') {
    const deg = typeof node.angle === 'number' && Number.isFinite(node.angle) ? node.angle : 90
    const theta = (deg * Math.PI) / 180
    locals = [[-main, 0, 0], scale3([Math.cos(theta), 0, Math.sin(theta)], main)]
  } else if (ft === 'tee') {
    const deg = typeof node.branchAngle === 'number' && Number.isFinite(node.branchAngle) ? node.branchAngle : 90
    const phi = (deg * Math.PI) / 180
    locals = [[-main, 0, 0], [main, 0, 0], scale3([Math.cos(phi), 0, Math.sin(phi)], branch)]
  } else if (ft === 'cross') {
    locals = [
      [-main, 0, 0],
      [main, 0, 0],
      [0, 0, branch],
      [0, 0, -branch],
    ]
  }
  return locals.map((local) => add3(node.position!, applyEulerXYZ(local, rot)))
}

function polylineLengthFt(path: ReadonlyArray<Vec3>): number {
  let lenM = 0
  for (let i = 1; i < path.length; i += 1) {
    const a = path[i - 1]!
    const b = path[i]!
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const dz = b[2] - a[2]
    lenM += Math.sqrt(dx * dx + dy * dy + dz * dz)
  }
  return round3(lenM * METERS_TO_FEET)
}

function distSqPointToSegment3D(p: Vec3, a: Vec3, b: Vec3): number {
  const abx = b[0] - a[0]
  const aby = b[1] - a[1]
  const abz = b[2] - a[2]
  const abLenSq = abx * abx + aby * aby + abz * abz
  if (abLenSq < 1e-12) {
    const dx = p[0] - a[0]
    const dy = p[1] - a[1]
    const dz = p[2] - a[2]
    return dx * dx + dy * dy + dz * dz
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / abLenSq))
  const cx = a[0] + t * abx
  const cy = a[1] + t * aby
  const cz = a[2] + t * abz
  const dx = p[0] - cx
  const dy = p[1] - cy
  const dz = p[2] - cz
  return dx * dx + dy * dy + dz * dz
}

/**
 * Extract a connected `ManualDNetworkItem[]` graph from BOTH Pascal Plugin `hvac:*` nodes
 * and Pascal Editor native HVAC nodes (`hvac-equipment`, `duct-fitting`, `duct-terminal`, `duct-segment`)
 * using 3D port/endpoint proximity (`connectCoincidentDuctPorts`) plus tight branch-to-trunk segment tapping.
 */
export function extractSceneDuctNetwork(
  nodes: Readonly<Record<string, LooseSceneNode>>,
  options: { toleranceM?: number } = {},
): ManualDNetworkItem[] {
  const toleranceM = options.toleranceM ?? DEFAULT_SCENE_EXTRACT_TOLERANCE_M
  if (!Number.isFinite(toleranceM) || toleranceM < 0) {
    throw new DuctNetworkSizingError('invalid-tolerance', toleranceM, `toleranceM must be finite and >= 0, got ${toleranceM}.`)
  }
  const rawItems: ManualDNetworkItem[] = []
  const rawItemAirflow = new Map<string, NetworkAirflowType>()
  const portsByLevel = new Map<string, DuctPortRef[]>()
  const segmentsByLevel = new Map<
    string,
    Array<{ itemRef: string; airflowType: NetworkAirflowType; path: ReadonlyArray<Vec3> }>
  >()
  const explicitLinks: Array<{ fromRef: string; toRef: string; airflowType: NetworkAirflowType }> = []

  const pushPort = (levelKey: string, port: DuctPortRef): void => {
    let list = portsByLevel.get(levelKey)
    if (!list) {
      list = []
      portsByLevel.set(levelKey, list)
    }
    list.push(port)
  }

  const pushSegment = (
    levelKey: string,
    seg: { itemRef: string; airflowType: NetworkAirflowType; path: ReadonlyArray<Vec3> },
  ): void => {
    let list = segmentsByLevel.get(levelKey)
    if (!list) {
      list = []
      segmentsByLevel.set(levelKey, list)
    }
    list.push(seg)
  }

  const sceneNodes = nodes as unknown as Readonly<Record<string, SceneNodeLike>>
  const sortedNodes = Object.values(nodes)
    .filter((n): n is LooseSceneNode => Boolean(n && typeof n === 'object' && typeof n.id === 'string' && n.id.length > 0))
    .sort((a, b) => a.id.localeCompare(b.id))

  for (const node of sortedNodes) {
    const levelKey = resolveNodeLevelId(sceneNodes, node as unknown as SceneNodeLike) ?? '__root__'
    if (node.type === 'hvac:equipment' && isFiniteVec3(node.position)) {
      const kind = node.equipmentKind ?? ''
      if (
        kind === 'air-handler' ||
        kind === 'gas-furnace-96' ||
        kind === 'gas-furnace-80' ||
        kind === 'rooftop-package-unit' ||
        kind === 'erv-ventilator' ||
        kind === 'dehumidifier-whole-house' ||
        kind === 'bath-exhaust-fan' ||
        kind === 'range-hood'
      ) {
        // ERV handles both outside-air and exhaust/return; dehumidifier & AHU handle supply/return
        const airflowType: NetworkAirflowType =
          kind === 'bath-exhaust-fan' || kind === 'range-hood' ? 'exhaust' : 'unknown'
        rawItems.push({ id: node.id, elementRef: node.id, kind: 'equipment', airflowType, connectedItemRefs: [] })
        rawItemAirflow.set(node.id, airflowType)
        pushPort(levelKey, { itemRef: node.id, position: node.position, airflowType })

        const yaw = extractYawRad(node.rotation)
        const spec = HVAC_EQUIPMENT_SPECS[kind as keyof typeof HVAC_EQUIPMENT_SPECS]
        const [wM, hM, dM] = spec?.dimensionsM ?? [0.56, 1.38, 0.56]

        if (kind === 'rooftop-package-unit') {
          for (const dy of [-0.45, -0.6, -0.75, -0.9]) {
            pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0.32, dy, 0], yaw)), airflowType: 'supply' })
            pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-0.38, dy, 0], yaw)), airflowType: 'return' })
          }
        } else if (node.orientation === 'horizontal') {
          const horizH = positiveFiniteNumber(node.heightM) ?? 0.52
          const horizPortY = 0.05 + Math.min(0.24, horizH * 0.35)
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0.66, horizPortY, 0], yaw)), airflowType: 'supply' })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-0.66, horizPortY, 0], yaw)), airflowType: 'return' })
        } else if (kind === 'erv-ventilator' || kind === 'dehumidifier-whole-house') {
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-wM / 2, hM * 0.5, 0], yaw)), airflowType })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([wM / 2, hM * 0.5, 0], yaw)), airflowType })
        } else if (kind === 'bath-exhaust-fan' || kind === 'range-hood') {
          pushPort(levelKey, {
            itemRef: node.id,
            position: [node.position[0], node.position[1] + hM * 0.5, node.position[2]],
            airflowType,
          })
        } else {
          // Vertical air-handler / gas-furnace: top supply collar + 4 side return faces at y + 0.25 m
          pushPort(levelKey, {
            itemRef: node.id,
            position: [node.position[0], node.position[1] + hM, node.position[2]],
            airflowType: 'supply',
          })
          pushPort(levelKey, {
            itemRef: node.id,
            position: [node.position[0], node.position[1] + hM + 0.12, node.position[2]],
            airflowType: 'supply',
          })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-wM / 2, 0.25, 0], yaw)), airflowType: 'return' })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([wM / 2, 0.25, 0], yaw)), airflowType: 'return' })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0, 0.25, -dM / 2], yaw)), airflowType: 'return' })
          pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0, 0.25, dM / 2], yaw)), airflowType: 'return' })
        }
      }
    } else if (node.type === 'hvac-equipment' && isFiniteVec3(node.position)) {
      if (node.equipmentType === 'condenser') continue
      const rotYRad = extractYawRad(node.rotation)
      const w = positiveFiniteNumber(node.width) ?? 0.6
      const h = positiveFiniteNumber(node.height) ?? 1.4
      rawItems.push({ id: node.id, elementRef: node.id, kind: 'equipment', airflowType: 'unknown', connectedItemRefs: [] })
      rawItemAirflow.set(node.id, 'unknown')
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0, h, 0], rotYRad)), airflowType: 'supply' })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-w / 2, h * 0.35, 0], rotYRad)), airflowType: 'return' })
    } else if (node.type === 'hvac:plenum' && isFiniteVec3(node.position)) {
      const airflowType: NetworkAirflowType =
        node.plenumKind === 'supply-plenum' || node.plenumKind === 'zone-damper-manifold'
          ? 'supply'
          : node.plenumKind === 'return-plenum'
            ? 'return'
            : 'unknown'
      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'fitting',
        airflowType,
        equivalentLengthFt: 25,
        connectedItemRefs: [],
      })
      rawItemAirflow.set(node.id, airflowType)
      const yaw = extractYawRad(node.rotation)
      const halfW = ((positiveFiniteNumber(node.widthIn) ?? 18) * INCHES_TO_METERS) / 2
      const halfH = ((positiveFiniteNumber(node.heightIn) ?? 10) * INCHES_TO_METERS) / 2
      const halfD = ((positiveFiniteNumber(node.depthIn) ?? 24) * INCHES_TO_METERS) / 2
      pushPort(levelKey, { itemRef: node.id, position: node.position, airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([-halfW, 0, 0], yaw)), airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([halfW, 0, 0], yaw)), airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, [0, -halfH, 0]), airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, [0, halfH, 0]), airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0, 0, -halfD], yaw)), airflowType })
      pushPort(levelKey, { itemRef: node.id, position: add3(node.position, rotY([0, 0, halfD], yaw)), airflowType })
    } else if (node.type === 'duct-fitting' && isFiniteVec3(node.position)) {
      const airflowType = mapDuctSystemToAirflow(node.system)
      if (airflowType === null) continue
      const eqLen =
        node.fittingType === 'tee' || node.fittingType === 'cross'
          ? 35
          : node.fittingType === 'elbow'
            ? 25
            : 10
      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'fitting',
        airflowType,
        equivalentLengthFt: eqLen,
        connectedItemRefs: [],
      })
      rawItemAirflow.set(node.id, airflowType)
      for (const pt of nativeFittingPortPositions(node)) {
        pushPort(levelKey, { itemRef: node.id, position: pt, airflowType })
      }
    } else if ((node.type === 'hvac:terminal' || node.type === 'duct-terminal') && isFiniteVec3(node.position)) {
      const airflowType = mapTerminalKindToAirflow(node.terminalKind ?? node.terminalType)
      if (!airflowType) continue
      const eqLen =
        airflowType === 'unknown' ? DEFAULT_TERMINAL_EQUIVALENT_LENGTH_FT.supply : DEFAULT_TERMINAL_EQUIVALENT_LENGTH_FT[airflowType]
      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'terminal',
        airflowType,
        requiredCfm: readTerminalCfmFromNode(node),
        equivalentLengthFt: eqLen,
        connectedItemRefs: [],
      })
      rawItemAirflow.set(node.id, airflowType)
      if (node.type === 'duct-terminal') {
        const rotYRad = extractYawRad(node.rotation)
        const mountOffset: Vec3 =
          node.mount === 'ceiling'
            ? rotX([0, -NATIVE_TERMINAL_COLLAR_M, 0], Math.PI)
            : node.mount === 'wall'
              ? rotX([0, -NATIVE_TERMINAL_COLLAR_M, 0], Math.PI / 2)
              : [0, -NATIVE_TERMINAL_COLLAR_M, 0]
        pushPort(levelKey, {
          itemRef: node.id,
          position: add3(node.position, rotY(mountOffset, rotYRad)),
          airflowType,
        })
      } else {
        pushPort(levelKey, { itemRef: node.id, position: node.position, airflowType })
      }
    } else if (
      (node.type === 'hvac:duct-run' || node.type === 'duct-segment') &&
      Array.isArray(node.path) &&
      node.path.length >= 2 &&
      node.path.every(isFiniteVec3)
    ) {
      const airflowType = mapDuctSystemToAirflow(node.system)
      if (!airflowType) continue
      const airMaterial: DuctAirMaterial =
        node.material === 'flex-r8' || node.material === 'flex-r6' || node.material === 'ductboard'
          ? node.material
          : 'galvanized-sheet'
      const shape = node.shape === 'rect' ? 'rectangular' : node.shape
      const diam = positiveFiniteNumber(node.diameter)
      const widthIn = positiveFiniteNumber(node.width)
      const heightIn = positiveFiniteNumber(node.height)
      const existing: ExistingDuctSection | undefined =
        shape === 'round' && diam !== null
          ? { shape: 'round', diameterIn: diam }
          : (shape === 'rectangular' || shape === 'oval') && widthIn !== null && heightIn !== null
            ? { shape, widthIn, heightIn }
            : undefined

      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'segment',
        airflowType,
        lengthFt: polylineLengthFt(node.path),
        material: airMaterial,
        existing,
        isTrunk: node.system === 'supply-trunk' || node.system === 'return-trunk',
        connectedItemRefs: [],
      })
      rawItemAirflow.set(node.id, airflowType)
      // Register ONLY endpoints for port-to-port matching so parallel ducts in adjacent bays never fuse
      pushPort(levelKey, { itemRef: node.id, position: node.path[0]!, airflowType })
      pushPort(levelKey, { itemRef: node.id, position: node.path[node.path.length - 1]!, airflowType })
      pushSegment(levelKey, { itemRef: node.id, airflowType, path: node.path })

      if (typeof node.sourceNodeId === 'string' && node.sourceNodeId.length > 0) {
        explicitLinks.push({ fromRef: node.id, toRef: node.sourceNodeId, airflowType })
      }
      if (typeof node.targetNodeId === 'string' && node.targetNodeId.length > 0) {
        explicitLinks.push({ fromRef: node.id, toRef: node.targetNodeId, airflowType })
      }
    }
  }

  // Partition port-coincidence and interior segment tap-snapping strictly by resolved level (`HVC-B1`)
  // so level-local `[x, y, z]` coordinates on Floor 2 never fuse onto Floor 1's duct graph.
  const tolSq = toleranceM * toleranceM
  const adjSet = new Map<string, Set<string>>()
  for (const item of rawItems) adjSet.set(item.elementRef, new Set())

  const levelKeys = new Set<string>([...portsByLevel.keys(), ...segmentsByLevel.keys()])
  for (const levelKey of levelKeys) {
    const levelPorts = portsByLevel.get(levelKey) ?? []
    const levelSegments = segmentsByLevel.get(levelKey) ?? []
    if (levelPorts.length > 0) {
      const adj = connectCoincidentDuctPorts(levelPorts, { toleranceM })
      for (const [itemRef, neighbors] of adj) {
        const set = adjSet.get(itemRef)
        if (!set) continue
        for (const nbr of neighbors) set.add(nbr)
      }
    }
    for (const port of levelPorts) {
      const pSys = port.airflowType ?? 'unknown'
      for (const seg of levelSegments) {
        if (seg.itemRef === port.itemRef) continue
        if (pSys !== 'unknown' && seg.airflowType !== 'unknown' && pSys !== seg.airflowType) continue
        if (adjSet.get(port.itemRef)?.has(seg.itemRef)) continue
        for (let i = 1; i < seg.path.length; i += 1) {
          if (distSqPointToSegment3D(port.position, seg.path[i - 1]!, seg.path[i]!) <= tolSq) {
            adjSet.get(port.itemRef)?.add(seg.itemRef)
            adjSet.get(seg.itemRef)?.add(port.itemRef)
            break
          }
        }
      }
    }
  }

  // Wire explicit compatible `sourceNodeId` / `targetNodeId` topology pointers emitted by `hvac:duct-run`
  for (const link of explicitLinks) {
    if (link.toRef === link.fromRef) continue
    const targetSys = rawItemAirflow.get(link.toRef)
    if (targetSys === undefined) continue
    if (link.airflowType !== 'unknown' && targetSys !== 'unknown' && link.airflowType !== targetSys) continue
    adjSet.get(link.fromRef)?.add(link.toRef)
    adjSet.get(link.toRef)?.add(link.fromRef)
  }

  return rawItems.map((item) => ({
    ...item,
    connectedItemRefs: [...(adjSet.get(item.elementRef) ?? [])].sort(),
  }))
}

export type DuctResizePatch = {
  op: 'update'
  id: string
  data: {
    diameter?: number
    metadata: Record<string, unknown>
  }
}

export type DuctResizePatchBatch = {
  patches: readonly DuctResizePatch[]
  patchedDiameterCount: number
  skipped: readonly { nodeId: string; reason: 'shape-not-resized' | 'diameter-out-of-host-range'; message: string }[]
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => sameJsonValue(v, b[idx]))
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  return keysA.length === Object.keys(recB).length && keysA.every((k) => k in recB && sameJsonValue(recA[k], recB[k]))
}

/**
 * Build a deterministic, idempotent `apply_patch` update batch for round duct segments
 * (`hvac:duct-run` or native `duct-segment`). Preserves all existing `metadata` keys
 * (shallow-merge safe) and emits zero patches when diameters and recorded sizing metadata
 * already match so re-running adds no extra undo step.
 */
export function buildDuctResizePatches(
  nodes: Readonly<Record<string, LooseSceneNode>>,
  sizing: ManualDNetworkSizingResult,
  options: { metadataKey?: string; resizeRound?: boolean } = {},
): DuctResizePatchBatch {
  const metadataKey = options.metadataKey ?? 'manualD'
  if (!metadataKey || FORBIDDEN_METADATA_KEYS.has(metadataKey)) {
    throw new DuctNetworkSizingError('invalid-section', metadataKey || '(empty)', `Invalid metadataKey: ${metadataKey}.`)
  }
  const resizeRound = options.resizeRound ?? true
  const patches: DuctResizePatch[] = []
  const skipped: Array<{ nodeId: string; reason: 'shape-not-resized' | 'diameter-out-of-host-range'; message: string }> = []
  let patchedDiameterCount = 0

  for (const seg of sizing.segments) {
    const node = nodes[seg.itemId] ?? nodes[seg.elementRef]
    if (!node || (node.type !== 'hvac:duct-run' && node.type !== 'duct-segment')) continue

    const isRound = node.shape === 'round'
    const standard = seg.recommended.standardDiameterIn
    const hostRange = node.type === 'hvac:duct-run' ? PLUGIN_HOST_ROUND_DIAMETER_RANGE_IN : NATIVE_HOST_ROUND_DIAMETER_RANGE_IN
    let patchedDiameter: number | null = null
    let outOfHostRange = false

    if (!isRound) {
      skipped.push({
        nodeId: node.id,
        reason: 'shape-not-resized',
        message: `${node.id} is ${node.shape ?? 'non-round'}; graded by circular equivalent and recorded in metadata without altering width/height.`,
      })
    } else if (resizeRound && node.diameter !== standard) {
      if (standard >= hostRange.min && standard <= hostRange.max) {
        patchedDiameter = standard
      } else {
        outOfHostRange = true
        skipped.push({
          nodeId: node.id,
          reason: 'diameter-out-of-host-range',
          message: `${node.id} requires ${standard} in round, outside ${node.type}'s ${hostRange.min}-${hostRange.max} in range.`,
        })
      }
    }

    let actualDiameterIn: number | null
    let velocityFpm: number | null
    let frictionRateInWgPer100Ft: number | null
    let status: DuctSizeGradeStatus | 'ungraded' | 'out-of-host-range'

    if (patchedDiameter !== null) {
      actualDiameterIn = patchedDiameter
      // Reuse exact recommended velocity/frictionRate computed from unrounded CFM so Pass 2 is 100% idempotent
      velocityFpm = seg.recommended.velocityFpm
      frictionRateInWgPer100Ft = seg.recommended.frictionRateInWgPer100Ft
      status = 'ok'
    } else if (seg.grade !== null) {
      actualDiameterIn = seg.grade.actualDiameterIn
      velocityFpm = seg.grade.actualVelocityFpm
      frictionRateInWgPer100Ft = seg.grade.actualFrictionRateInWgPer100Ft
      status = outOfHostRange ? 'out-of-host-range' : seg.grade.status
    } else {
      actualDiameterIn = null
      velocityFpm = null
      frictionRateInWgPer100Ft = null
      status = outOfHostRange ? 'out-of-host-range' : 'ungraded'
    }

    const sizingRecord = {
      cfm: seg.cfm,
      role: seg.role,
      material: seg.recommended.material,
      recommendedDiameterIn: standard,
      exactDiameterIn: seg.recommended.exactDiameterIn,
      actualDiameterIn,
      velocityFpm,
      frictionRateInWgPer100Ft,
      status,
      terminalItemIds: [...seg.terminalItemIds],
    }

    const existingMeta = (
      node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata) ? node.metadata : {}
    ) as Record<string, unknown>
    if (patchedDiameter !== null || !sameJsonValue(existingMeta[metadataKey], sizingRecord)) {
      const data: DuctResizePatch['data'] = {
        metadata: { ...existingMeta, [metadataKey]: sizingRecord },
      }
      if (patchedDiameter !== null) {
        data.diameter = patchedDiameter
        patchedDiameterCount += 1
      }
      patches.push({ op: 'update', id: node.id, data })
    }
  }

  return { patches, patchedDiameterCount, skipped }
}
