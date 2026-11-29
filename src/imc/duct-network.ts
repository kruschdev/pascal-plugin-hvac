/**
 * Deterministic ACCA Manual D Fan-Static (ASP / TEL) Friction-Rate Solver,
 * Connected Duct Network CFM Propagation, Port-Coincidence Graph Builder,
 * and Existing-Section Grader (`src/imc/duct-network.ts`).
 *
 * Inspired by MIT-licensed patterns from `@openmep/hvac-domain` and extended with
 * `@kruschdev/pascal-plugin-hvac` material roughness multipliers (galvanized, ductboard,
 * R-6/R-8 flex), residential/commercial occupancy velocity caps, and live Pascal scene
 * network extraction.
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import { flatOvalEquivalentDiameterIn, rectangularEquivalentDiameterIn } from './sizing'
import { type DuctMaterial, INCHES_TO_METERS, METERS_TO_FEET, type OccupancyType } from './tables'

/** Default commercial/low-velocity equal-friction target, in. w.g. per 100 ft. */
export const DEFAULT_EQUAL_FRICTION_RATE_PER_100FT = 0.08

/** ACCA Manual D acceptable design friction-rate wedge, in. w.g. per 100 ft. */
export const MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT = { min: 0.06, max: 0.18 } as const

/** Default 3D port-coincidence tolerance in metres (5 cm). */
export const DEFAULT_PORT_COINCIDENCE_TOLERANCE_M = 0.05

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
  maxVelocityFpm: number
  frictionRateInWgPer100Ft: number
  targetFrictionRateInWgPer100Ft: number
  governingConstraint: 'friction' | 'velocity'
}

export type DuctSizeGradeStatus = 'ok' | 'undersized' | 'oversized'

export type DuctSectionGrade = {
  status: DuctSizeGradeStatus
  actualDiameterIn: number
  recommendedDiameterIn: number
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
  /** Measured physical duct length in feet (required on traversed segments when fan static is supplied). */
  lengthFt?: number
  /** Duct material roughness (defaults to options.defaultMaterial or 'galvanized-sheet'). */
  material?: DuctAirMaterial
  /** Optional drawn section to grade against the deterministic recommendation. */
  existing?: ExistingDuctSection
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

const VELOCITY_CAPS_BY_OCCUPANCY: Readonly<
  Record<OccupancyType, Readonly<Record<SizedNetworkAirflowType, Readonly<Record<DuctNetworkRole, number>>>>>
> = {
  commercial: {
    supply: { main: 1300, branch: 900, runout: 700 },
    return: { main: 1200, branch: 800, runout: 600 },
    exhaust: { main: 1500, branch: 1000, runout: 800 },
    'outside-air': { main: 1000, branch: 800, runout: 600 },
  },
  residential: {
    supply: { main: 900, branch: 700, runout: 600 },
    return: { main: 700, branch: 600, runout: 500 },
    exhaust: { main: 900, branch: 750, runout: 600 },
    'outside-air': { main: 800, branch: 650, runout: 500 },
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
  occupancy: OccupancyType = 'commercial',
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
  const occupancy = input.occupancy ?? 'commercial'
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

  const maxVelocityFpm =
    input.maxVelocityFpm === null
      ? Number.POSITIVE_INFINITY
      : (input.maxVelocityFpm ?? recommendedNetworkMaxVelocityFpm(airflowType, role, occupancy))

  if (Number.isFinite(maxVelocityFpm)) {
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
    maxVelocityFpm: Number.isFinite(maxVelocityFpm) ? maxVelocityFpm : 0,
    frictionRateInWgPer100Ft: round4(roundDuctFrictionRateExact(input.cfm, standardDiameterIn, material)),
    targetFrictionRateInWgPer100Ft: round4(targetFrictionRate),
    governingConstraint,
  }
}

/** Resolve an existing round, rectangular, or flat-oval duct section to its circular equivalent diameter (inches). */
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
  return rectangularEquivalentDiameterIn(section.widthIn, section.heightIn)
}

/** Grade an existing round, rectangular, or flat-oval duct section against the deterministic recommendation. */
export function gradeExistingDuctSection(input: {
  existing: ExistingDuctSection
  recommended: ExactRoundDuctRecommendation
  toleranceIn?: number
}): DuctSectionGrade {
  const tolerance = input.toleranceIn ?? 0.25
  const actualDiameterIn = resolveExistingSectionEquivalentDiameterIn(input.existing)
  const actualVelocityFpm = round3(roundDuctVelocityFpmExact(input.recommended.cfm, actualDiameterIn))
  const actualFrictionRateInWgPer100Ft = round4(
    roundDuctFrictionRateExact(input.recommended.cfm, actualDiameterIn, input.recommended.material),
  )
  const velocityExceeded =
    input.recommended.maxVelocityFpm > 0 && actualVelocityFpm > input.recommended.maxVelocityFpm + 0.5

  let status: DuctSizeGradeStatus = 'ok'
  if (actualDiameterIn < input.recommended.standardDiameterIn - tolerance || velocityExceeded) {
    status = 'undersized'
  } else if (actualDiameterIn > input.recommended.standardDiameterIn + 1.0 - tolerance) {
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
 * keeping incompatible airflow systems separated while allowing unclassified equipment/plenums
 * to join any system.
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

  for (let i = 0; i < ports.length; i += 1) {
    const a = ports[i]!
    const sysA = a.airflowType ?? 'unknown'
    for (let j = i + 1; j < ports.length; j += 1) {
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

  const out = new Map<string, string[]>()
  for (const [ref, neighbors] of [...adj.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    out.set(ref, [...neighbors].sort())
  }
  return out
}

function validateFanStatic(fan: ManualDFanStaticInput): { externalStaticInWg: number; componentLossesInWg: number } {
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
  if (fan.externalStaticInWg - componentLossesInWg <= 0) {
    throw new DuctNetworkSizingError(
      'non-positive-available-static',
      'fan',
      `Component losses (${round4(componentLossesInWg)} in. w.g.) consume blower ESP (${fan.externalStaticInWg} in. w.g.); no available static pressure remains.`,
    )
  }
  return { externalStaticInWg: fan.externalStaticInWg, componentLossesInWg }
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
    let best: EffectivePathSummary | null = null
    for (const run of runs) {
      if (!Number.isFinite(run.measuredLengthFt) || run.measuredLengthFt < 0) {
        throw new DuctNetworkSizingError('missing-length', run.id, `Path ${run.id} measuredLengthFt must be >= 0.`)
      }
      const eq = run.equivalentLengthFt ?? 0
      if (!Number.isFinite(eq) || eq < 0) {
        throw new DuctNetworkSizingError('missing-length', run.id, `Path ${run.id} equivalentLengthFt must be >= 0.`)
      }
      const effectiveLengthFt = run.measuredLengthFt + eq
      if (!best || effectiveLengthFt > best.effectiveLengthFt) {
        best = {
          airflowType,
          terminalItemId: run.id,
          itemRefs: [run.id],
          measuredLengthFt: round4(run.measuredLengthFt),
          equivalentLengthFt: round4(eq),
          effectiveLengthFt: round4(effectiveLengthFt),
        }
      }
    }
    if (best) paths.push(best)
  }

  pickLongest('supply', input.supplyPaths)
  if (input.returnPaths && input.returnPaths.length > 0) {
    pickLongest('return', input.returnPaths)
  }

  const totalEffectiveLengthFt = round4(paths.reduce((sum, p) => sum + p.effectiveLengthFt, 0))
  if (totalEffectiveLengthFt <= 0) {
    throw new DuctNetworkSizingError('missing-length', 'fan', 'Total effective length must be > 0 ft.')
  }

  const availableStaticInWg = round4(fan.externalStaticInWg - fan.componentLossesInWg)
  const frictionRateInWgPer100Ft = round4((availableStaticInWg * 100) / totalEffectiveLengthFt)
  const withinManualDWedge =
    frictionRateInWgPer100Ft >= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min &&
    frictionRateInWgPer100Ft <= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.max

  return {
    externalStaticInWg: fan.externalStaticInWg,
    componentLossesInWg: round4(fan.componentLossesInWg),
    availableStaticInWg,
    totalEffectiveLengthFt,
    frictionRateInWgPer100Ft,
    withinManualDWedge,
    paths,
  }
}

/**
 * Propagate terminal CFM along deterministic shortest compatible paths to equipment,
 * optionally derive ACCA Manual D design friction rate from blower static pressure and TEL,
 * size every traversed duct segment (honoring duct material roughness and occupancy velocity caps),
 * and grade any existing drawn sections.
 */
export function sizeManualDDuctNetwork(
  items: readonly ManualDNetworkItem[],
  options: ManualDNetworkSizingOptions = {},
): ManualDNetworkSizingResult {
  const systems = options.airflowTypes ?? SIZED_NETWORK_AIRFLOW_TYPES
  const occupancy = options.occupancy ?? 'commercial'
  const defaultMaterial = options.defaultMaterial ?? 'galvanized-sheet'
  const fan = options.fan ? validateFanStatic(options.fan) : null

  const itemByRef = new Map<string, ManualDNetworkItem>()
  const adjacency = new Map<string, Set<string>>()
  const findings: ManualDNetworkFinding[] = []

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

  // Flag supply terminals with missing requiredCfm (never invent CFM).
  for (const item of items) {
    if (item.kind === 'terminal' && item.airflowType === 'supply' && item.requiredCfm == null) {
      findings.push({
        code: 'missing-required-cfm',
        severity: 'error',
        itemId: item.id,
        elementRef: item.elementRef,
        message: `Supply terminal ${item.elementRef} has no requiredCfm; supply engineer-approved airflow rather than estimating.`,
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
  const longestPath = new Map<SizedNetworkAirflowType, EffectivePathSummary>()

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

    const queue = [terminal.elementRef]
    const seen = new Set(queue)
    const parent = new Map<string, string>()
    let equipmentRef: string | undefined

    while (queue.length > 0 && equipmentRef === undefined) {
      const currentRef = queue.shift()!
      for (const neighborRef of [...(adjacency.get(currentRef) ?? [])].sort()) {
        if (seen.has(neighborRef)) continue
        const neighbor = itemByRef.get(neighborRef)!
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

    if (fan !== null) {
      const refs: string[] = [terminal.elementRef]
      for (let ref = parent.get(equipmentRef)!; ref !== terminal.elementRef; ref = parent.get(ref)!) {
        refs.splice(1, 0, ref)
      }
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
            if (
              item.kind === 'fitting' &&
              !findings.some((f) => f.code === 'missing-equivalent-length' && f.elementRef === item.elementRef)
            ) {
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
      const candidatePath: EffectivePathSummary = {
        airflowType: system,
        terminalItemId: terminal.id,
        itemRefs: refs,
        measuredLengthFt: round4(measuredLengthFt),
        equivalentLengthFt: round4(equivalentLengthFt),
        effectiveLengthFt,
      }
      const existingLongest = longestPath.get(system)
      if (!existingLongest || candidatePath.effectiveLengthFt > existingLongest.effectiveLengthFt) {
        longestPath.set(system, candidatePath)
      }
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

  let design: ManualDDesignFrictionRate | null = null
  if (fan !== null) {
    const paths = [...longestPath.values()].sort((a, b) => a.airflowType.localeCompare(b.airflowType))
    const totalEffectiveLengthFt = round4(paths.reduce((sum, p) => sum + p.effectiveLengthFt, 0))
    if (totalEffectiveLengthFt <= 0) {
      throw new DuctNetworkSizingError(
        'missing-length',
        'fan',
        'Total effective length is zero: supply lengthFt on traversed segments (and equivalentLengthFt on fittings).',
      )
    }
    const availableStaticInWg = round4(fan.externalStaticInWg - fan.componentLossesInWg)
    const frictionRateInWgPer100Ft = round4((availableStaticInWg * 100) / totalEffectiveLengthFt)
    const withinManualDWedge =
      frictionRateInWgPer100Ft >= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min &&
      frictionRateInWgPer100Ft <= MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.max

    design = {
      externalStaticInWg: fan.externalStaticInWg,
      componentLossesInWg: round4(fan.componentLossesInWg),
      availableStaticInWg,
      totalEffectiveLengthFt,
      frictionRateInWgPer100Ft,
      withinManualDWedge,
      paths,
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

  const frictionRateInWgPer100Ft =
    design?.frictionRateInWgPer100Ft ?? options.frictionRateInWgPer100Ft ?? DEFAULT_EQUAL_FRICTION_RATE_PER_100FT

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
    const touchesEquipment = [...(adjacency.get(elementRef) ?? [])].some((ref) => {
      const neighbor = itemByRef.get(ref)
      return neighbor?.kind === 'equipment' && isSystemCompatible(neighbor.airflowType, system)
    })
    const role: DuctNetworkRole = touchesEquipment ? 'main' : terminalItemIds.size === 1 ? 'runout' : 'branch'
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

type LooseSceneNode = {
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
  angle?: number
  branchAngle?: number
  designCfm?: number
  airflowCfm?: number
  position?: Vec3
  rotation?: number | Vec3
  path?: ReadonlyArray<Vec3>
  metadata?: Readonly<Record<string, unknown>>
}

const NATIVE_TERMINAL_COLLAR_M = 0.12
const HOST_ROUND_DIAMETER_RANGE_IN = { min: 2, max: 48 } as const

const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k]
const rotX = (v: Vec3, t: number): Vec3 => [v[0], v[1] * Math.cos(t) - v[2] * Math.sin(t), v[1] * Math.sin(t) + v[2] * Math.cos(t)]
const rotY = (v: Vec3, t: number): Vec3 => [v[0] * Math.cos(t) + v[2] * Math.sin(t), v[1], -v[0] * Math.sin(t) + v[2] * Math.cos(t)]
const rotZ = (v: Vec3, t: number): Vec3 => [v[0] * Math.cos(t) - v[1] * Math.sin(t), v[0] * Math.sin(t) + v[1] * Math.cos(t), v[2]]
const applyEulerXYZ = (v: Vec3, e: Vec3): Vec3 => rotX(rotY(rotZ(v, e[2]), e[1]), e[0])

function nativeFittingLegLengthM(diameterIn: number): number {
  const safeD = Number.isFinite(diameterIn) && diameterIn > 0 ? diameterIn : 8
  return Math.max(0.14, ((safeD * INCHES_TO_METERS) / 2) * 2.5)
}

function readTerminalCfmFromNode(node: LooseSceneNode): number | null {
  if (typeof node.designCfm === 'number' && Number.isFinite(node.designCfm) && node.designCfm > 0) {
    return node.designCfm
  }
  const meta = node.metadata
  if (!meta || typeof meta !== 'object') return null
  const direct = meta.requiredCfm ?? meta.cfm
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct
  const openmep = meta.openmep as Record<string, unknown> | undefined
  if (openmep && typeof openmep === 'object' && typeof openmep.requiredCfm === 'number' && openmep.requiredCfm > 0) {
    return openmep.requiredCfm
  }
  const manualD = meta.manualD as Record<string, unknown> | undefined
  if (manualD && typeof manualD === 'object' && typeof manualD.requiredCfm === 'number' && manualD.requiredCfm > 0) {
    return manualD.requiredCfm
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
  if (kind === 'return-grille' || kind === 'transfer-grille') return 'return'
  if (kind === 'exhaust-grille') return 'exhaust'
  if (kind === 'fresh-air-intake') return 'outside-air'
  return null
}

function nativeFittingPortPositions(node: LooseSceneNode): Vec3[] {
  if (!node.position) return []
  const rot: Vec3 = Array.isArray(node.rotation) && node.rotation.length === 3
    ? (node.rotation as Vec3)
    : [0, typeof node.rotation === 'number' ? node.rotation : 0, 0]
  const d1 = typeof node.diameter === 'number' && node.diameter > 0 ? node.diameter : 8
  const d2 = typeof node.diameter2 === 'number' && node.diameter2 > 0 ? node.diameter2 : d1
  const main = nativeFittingLegLengthM(d1)
  const branch = nativeFittingLegLengthM(d2)
  const ft = node.fittingType ?? 'coupling'
  let locals: Vec3[] = [[-main, 0, 0], [main, 0, 0]]
  if (ft === 'access-panel') {
    locals = []
  } else if (ft === 'end-cap') {
    locals = [[-0.025, 0, 0]]
  } else if (ft === 'damper' || ft === 'coupling') {
    locals = [[-0.1, 0, 0], [0.1, 0, 0]]
  } else if (ft === 'elbow') {
    const theta = ((typeof node.angle === 'number' ? node.angle : 90) * Math.PI) / 180
    locals = [[-main, 0, 0], scale3([Math.cos(theta), 0, Math.sin(theta)], main)]
  } else if (ft === 'tee') {
    const phi = ((typeof node.branchAngle === 'number' ? node.branchAngle : 90) * Math.PI) / 180
    locals = [[-main, 0, 0], [main, 0, 0], scale3([Math.cos(phi), 0, Math.sin(phi)], branch)]
  } else if (ft === 'cross') {
    locals = [[-main, 0, 0], [main, 0, 0], [0, 0, branch], [0, 0, -branch]]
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

/**
 * Extract a connected `ManualDNetworkItem[]` graph from BOTH Pascal Plugin `hvac:*` nodes
 * and Pascal Editor native HVAC nodes (`hvac-equipment`, `duct-fitting`, `duct-terminal`, `duct-segment`)
 * using 3D port/endpoint proximity (`connectCoincidentDuctPorts`).
 */
export function extractSceneDuctNetwork(
  nodes: Readonly<Record<string, LooseSceneNode>>,
  options: { toleranceM?: number } = {},
): ManualDNetworkItem[] {
  const toleranceM = options.toleranceM ?? 0.65
  const rawItems: ManualDNetworkItem[] = []
  const ports: DuctPortRef[] = []

  for (const node of Object.values(nodes)) {
    if (node.type === 'hvac:equipment' && node.position) {
      const kind = node.equipmentKind ?? ''
      if (
        kind === 'air-handler' ||
        kind === 'gas-furnace-96' ||
        kind === 'gas-furnace-80' ||
        kind === 'rooftop-package-unit' ||
        kind === 'erv-ventilator' ||
        kind === 'bath-exhaust-fan' ||
        kind === 'range-hood'
      ) {
        const airflowType: NetworkAirflowType =
          kind === 'erv-ventilator'
            ? 'outside-air'
            : kind === 'bath-exhaust-fan' || kind === 'range-hood'
              ? 'exhaust'
              : 'unknown'
        rawItems.push({ id: node.id, elementRef: node.id, kind: 'equipment', airflowType, connectedItemRefs: [] })
        ports.push({ itemRef: node.id, position: node.position, airflowType })
        ports.push({
          itemRef: node.id,
          position: [node.position[0], node.position[1] + 1.5, node.position[2]],
          airflowType,
        })
      }
    } else if (node.type === 'hvac-equipment' && node.position) {
      if (node.equipmentType === 'condenser') continue
      const rotYRad = typeof node.rotation === 'number' ? node.rotation : 0
      const w = typeof node.width === 'number' && node.width > 0 ? node.width : 0.6
      const h = typeof node.height === 'number' && node.height > 0 ? node.height : 1.4
      rawItems.push({ id: node.id, elementRef: node.id, kind: 'equipment', airflowType: 'unknown', connectedItemRefs: [] })
      ports.push({ itemRef: node.id, position: add3(node.position, rotY([0, h, 0], rotYRad)), airflowType: 'supply' })
      ports.push({ itemRef: node.id, position: add3(node.position, rotY([-w / 2, h * 0.35, 0], rotYRad)), airflowType: 'return' })
    } else if (node.type === 'hvac:plenum' && node.position) {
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
      ports.push({ itemRef: node.id, position: node.position, airflowType })
    } else if (node.type === 'duct-fitting' && node.position) {
      const airflowType = mapDuctSystemToAirflow(node.system) ?? 'unknown'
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
      for (const pt of nativeFittingPortPositions(node)) {
        ports.push({ itemRef: node.id, position: pt, airflowType })
      }
    } else if ((node.type === 'hvac:terminal' || node.type === 'duct-terminal') && node.position) {
      const airflowType = mapTerminalKindToAirflow(node.terminalKind ?? node.terminalType)
      if (!airflowType) continue
      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'terminal',
        airflowType,
        requiredCfm: readTerminalCfmFromNode(node),
        equivalentLengthFt: airflowType === 'supply' ? 30 : 15,
        connectedItemRefs: [],
      })
      if (node.type === 'duct-terminal') {
        const rotYRad = typeof node.rotation === 'number' ? node.rotation : 0
        const mountOffset: Vec3 =
          node.mount === 'ceiling'
            ? rotX([0, -NATIVE_TERMINAL_COLLAR_M, 0], Math.PI)
            : node.mount === 'wall'
              ? rotX([0, -NATIVE_TERMINAL_COLLAR_M, 0], Math.PI / 2)
              : [0, -NATIVE_TERMINAL_COLLAR_M, 0]
        ports.push({
          itemRef: node.id,
          position: add3(node.position, rotY(mountOffset, rotYRad)),
          airflowType,
        })
      } else {
        ports.push({ itemRef: node.id, position: node.position, airflowType })
      }
    } else if ((node.type === 'hvac:duct-run' || node.type === 'duct-segment') && Array.isArray(node.path) && node.path.length >= 2) {
      const airflowType = mapDuctSystemToAirflow(node.system)
      if (!airflowType) continue
      const airMaterial: DuctAirMaterial =
        node.material === 'flex-r8' || node.material === 'flex-r6' || node.material === 'ductboard'
          ? node.material
          : 'galvanized-sheet'
      const shape = node.shape === 'rect' ? 'rectangular' : node.shape
      const existing: ExistingDuctSection | undefined =
        shape === 'round' && typeof node.diameter === 'number' && node.diameter > 0
          ? { shape: 'round', diameterIn: node.diameter }
          : (shape === 'rectangular' || shape === 'oval') &&
              typeof node.width === 'number' &&
              node.width > 0 &&
              typeof node.height === 'number' &&
              node.height > 0
            ? { shape, widthIn: node.width, heightIn: node.height }
            : undefined

      rawItems.push({
        id: node.id,
        elementRef: node.id,
        kind: 'segment',
        airflowType,
        lengthFt: polylineLengthFt(node.path),
        material: airMaterial,
        existing,
        connectedItemRefs: [],
      })
      for (const pt of node.path) {
        ports.push({ itemRef: node.id, position: pt, airflowType })
      }
    }
  }

  const adj = connectCoincidentDuctPorts(ports, { toleranceM })
  return rawItems.map((item) => ({
    ...item,
    connectedItemRefs: adj.get(item.elementRef) ?? [],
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
  if (a === b) return true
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
  const resizeRound = options.resizeRound ?? true
  const patches: DuctResizePatch[] = []
  const skipped: Array<{ nodeId: string; reason: 'shape-not-resized' | 'diameter-out-of-host-range'; message: string }> = []
  let patchedDiameterCount = 0

  for (const seg of sizing.segments) {
    const node = nodes[seg.itemId]
    if (!node || (node.type !== 'hvac:duct-run' && node.type !== 'duct-segment')) continue

    const isRound = node.shape === 'round'
    const standard = seg.recommended.standardDiameterIn
    let patchedDiameter: number | null = null

    if (!isRound) {
      skipped.push({
        nodeId: node.id,
        reason: 'shape-not-resized',
        message: `${node.id} is ${node.shape ?? 'non-round'}; graded by circular equivalent and recorded in metadata without altering width/height.`,
      })
    } else if (resizeRound && node.diameter !== standard) {
      if (standard >= HOST_ROUND_DIAMETER_RANGE_IN.min && standard <= HOST_ROUND_DIAMETER_RANGE_IN.max) {
        patchedDiameter = standard
      } else {
        skipped.push({
          nodeId: node.id,
          reason: 'diameter-out-of-host-range',
          message: `${node.id} requires ${standard} in round, outside Pascal's ${HOST_ROUND_DIAMETER_RANGE_IN.min}-${HOST_ROUND_DIAMETER_RANGE_IN.max} in range.`,
        })
      }
    }

    const afterDiameterIn = patchedDiameter ?? seg.grade?.actualDiameterIn ?? standard
    const sizingRecord = {
      cfm: seg.cfm,
      role: seg.role,
      material: seg.recommended.material,
      recommendedDiameterIn: standard,
      exactDiameterIn: seg.recommended.exactDiameterIn,
      actualDiameterIn: round3(afterDiameterIn),
      velocityFpm: round3(roundDuctVelocityFpmExact(seg.cfm, afterDiameterIn)),
      frictionRateInWgPer100Ft: round4(roundDuctFrictionRateExact(seg.cfm, afterDiameterIn, seg.recommended.material)),
      status: patchedDiameter !== null ? 'ok' : (seg.grade?.status ?? 'ok'),
      terminalItemIds: [...seg.terminalItemIds],
    }

    const existingMeta = (node.metadata && typeof node.metadata === 'object' ? node.metadata : {}) as Record<string, unknown>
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
