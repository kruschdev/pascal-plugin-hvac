/**
 * Deterministic HVAC Mechanical-Plan Agent-Edit Benchmark & Mutation-Boundary Guard
 * (`src/imc/edit-benchmark.ts`).
 *
 * Harvested from MIT-licensed benchmark methodology in `@openmep/agent-benchmark` (T1-T6)
 * and wired directly into `@kruschdev/pascal-plugin-hvac`'s `sizeManualDDuctNetwork` solver.
 *
 * Verifies that an autonomous agent repair:
 *  1. Resolves the target mechanical fault (CFM conservation, terminal-in-room, connectivity,
 *     Manual D duct sizing, or terminal CFM balance),
 *  2. Introduces ZERO new errors, and
 *  3. Respects the task's strict mutation boundary (no unapproved collateral scene edits).
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  DEFAULT_TERMINAL_EQUIVALENT_LENGTH_FT,
  type DuctAirMaterial,
  DuctNetworkSizingError,
  type ManualDFanStaticInput,
  type ManualDNetworkItem,
  type SizedNetworkAirflowType,
  sizeManualDDuctNetwork,
} from './duct-network'
import type { OccupancyType } from './tables'

export type Point2D = readonly [number, number]

export type BenchmarkSpace = {
  id: string
  name: string
  designCfm: number
  polygon: readonly Point2D[]
}

export type BenchmarkEquipment = {
  id: string
  airflowType?: SizedNetworkAirflowType | 'unknown'
  connectedItemRefs: readonly string[]
}

export type BenchmarkTerminal = {
  id: string
  spaceId: string
  airflowType: SizedNetworkAirflowType
  position: Point2D
  requiredCfm: number | null
  connectedItemRefs: readonly string[]
  equivalentLengthFt?: number
}

export type BenchmarkSegment = {
  id: string
  airflowType: SizedNetworkAirflowType | 'unknown'
  diameterIn: number
  lengthFt: number
  material?: DuctAirMaterial
  connectedItemRefs: readonly string[]
}

export type BenchmarkMechanicalPlan = {
  version: 1
  occupancy?: OccupancyType
  fan?: ManualDFanStaticInput | null
  spaces: readonly BenchmarkSpace[]
  equipment: readonly BenchmarkEquipment[]
  terminals: readonly BenchmarkTerminal[]
  segments: readonly BenchmarkSegment[]
}

export type MutationBoundaryPlan = {
  allowAddTerminalIds?: readonly string[]
  allowAddSegmentIds?: readonly string[]
  allowModifyTerminalIds?: readonly string[]
  allowModifySegmentIds?: readonly string[]
  /** Shared allowed modified fields (used when kind-specific overrides are omitted). */
  allowModifyFields?: readonly string[]
  /** Optional terminal-specific allowed modified fields (overrides `allowModifyFields` for terminals). */
  allowModifyTerminalFields?: readonly string[]
  /** Optional segment-specific allowed modified fields (overrides `allowModifyFields` for segments). */
  allowModifySegmentFields?: readonly string[]
}

export type BenchmarkTaskId = 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6'

export type BenchmarkTask = {
  id: BenchmarkTaskId
  title: string
  targetCheck: BenchmarkValidationCheck
  prompt: string
  mutationBoundary: MutationBoundaryPlan
  checkDuctSizingIds?: readonly string[]
  checkTerminalBalanceSpaceIds?: readonly string[]
}

export type BenchmarkValidationCheck =
  | 'cfm-conservation'
  | 'terminal-in-room'
  | 'connectivity'
  | 'duct-sizing'
  | 'terminal-cfm-balance'
  | 'mutation-boundary'

export type BenchmarkFinding = {
  check: BenchmarkValidationCheck
  severity: 'error' | 'warning'
  itemId?: string
  spaceId?: string
  message: string
}

export type BenchmarkGradeResult = {
  taskId: BenchmarkTaskId
  passed: boolean
  mutationGuardPassed: boolean
  errorCount: number
  warningCount: number
  findings: readonly BenchmarkFinding[]
}

/** Standard ray-casting point-in-polygon check (inclusive of boundary vertices/edges, rejects degenerate <3-vertex polygons). */
export function pointInBenchmarkPolygon(point: Point2D, polygon: readonly Point2D[]): boolean {
  if (polygon.length < 3) return false
  const [px, py] = point
  if (!Number.isFinite(px) || !Number.isFinite(py)) return false
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!
    const [xj, yj] = polygon[j]!
    const edgeLen = Math.hypot(xj - xi, yj - yi)
    const cross = (py - yi) * (xj - xi) - (px - xi) * (yj - yi)
    if (
      edgeLen > 0 &&
      Math.abs(cross) <= 1e-9 * edgeLen &&
      px >= Math.min(xi, xj) - 1e-9 &&
      px <= Math.max(xi, xj) + 1e-9 &&
      py >= Math.min(yi, yj) - 1e-9 &&
      py <= Math.max(yi, yj) + 1e-9
    ) {
      return true
    }
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}

/** Canonical, key-order-independent JSON serialization (preserves `undefined`, `NaN`, `Infinity`, and `-Infinity`). */
function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`
}

function diffChangedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const key of keys) {
    if (stableJson(before[key]) !== stableJson(after[key])) changed.push(key)
  }
  return changed.sort()
}

/**
 * Deterministic mutation-boundary guard: rejects any unapproved top-level change,
 * duplicate ID, addition, deletion, entity mutation, or out-of-scope field edit
 * between `starter` and `candidate`.
 */
export function checkMutationBoundary(
  starter: BenchmarkMechanicalPlan,
  candidate: BenchmarkMechanicalPlan,
  boundary: MutationBoundaryPlan,
): BenchmarkFinding[] {
  const findings: BenchmarkFinding[] = []
  const allowedAddT = new Set(boundary.allowAddTerminalIds ?? [])
  const allowedAddS = new Set(boundary.allowAddSegmentIds ?? [])
  const allowedModT = new Set(boundary.allowModifyTerminalIds ?? [])
  const allowedModS = new Set(boundary.allowModifySegmentIds ?? [])
  const terminalFields = boundary.allowModifyTerminalFields
    ? new Set(boundary.allowModifyTerminalFields)
    : boundary.allowModifyFields
      ? new Set(boundary.allowModifyFields)
      : null
  const segmentFields = boundary.allowModifySegmentFields
    ? new Set(boundary.allowModifySegmentFields)
    : boundary.allowModifyFields
      ? new Set(boundary.allowModifyFields)
      : null

  if (starter.version !== candidate.version) {
    findings.push({
      check: 'mutation-boundary',
      severity: 'error',
      message: 'Plan version is locked and must not be mutated.',
    })
  }
  if (starter.occupancy !== candidate.occupancy) {
    findings.push({
      check: 'mutation-boundary',
      severity: 'error',
      message: `Plan occupancy (${starter.occupancy ?? 'default'}) is locked and must not be mutated.`,
    })
  }
  if (stableJson(starter.fan ?? null) !== stableJson(candidate.fan ?? null)) {
    findings.push({
      check: 'mutation-boundary',
      severity: 'error',
      message: 'Plan fan static specification is locked and must not be mutated.',
    })
  }
  if (stableJson(starter.spaces) !== stableJson(candidate.spaces)) {
    findings.push({
      check: 'mutation-boundary',
      severity: 'error',
      message: 'Spaces geometry/loads are locked and must not be mutated by the repair.',
    })
  }
  if (stableJson(starter.equipment) !== stableJson(candidate.equipment)) {
    findings.push({
      check: 'mutation-boundary',
      severity: 'error',
      message: 'Equipment items are locked and must not be mutated by the repair.',
    })
  }

  const checkCollection = <T extends { id: string }>(
    label: 'terminal' | 'segment',
    beforeList: readonly T[],
    afterList: readonly T[],
    allowAdd: Set<string>,
    allowMod: Set<string>,
    allowedFields: Set<string> | null,
  ): void => {
    const beforeMap = new Map(beforeList.map((item) => [item.id, item]))
    const afterMap = new Map<string, T>()

    for (const item of afterList) {
      if (afterMap.has(item.id)) {
        findings.push({
          check: 'mutation-boundary',
          severity: 'error',
          itemId: item.id,
          message: `Duplicate ${label} ID ${item.id} in candidate plan.`,
        })
      } else {
        afterMap.set(item.id, item)
      }
    }

    for (const [id] of beforeMap) {
      if (!afterMap.has(id)) {
        findings.push({
          check: 'mutation-boundary',
          severity: 'error',
          itemId: id,
          message: `Unapproved deletion of ${label} ${id}.`,
        })
      }
    }

    for (const [id, afterItem] of afterMap) {
      const beforeItem = beforeMap.get(id)
      if (!beforeItem) {
        if (!allowAdd.has(id)) {
          findings.push({
            check: 'mutation-boundary',
            severity: 'error',
            itemId: id,
            message: `Unapproved addition of ${label} ${id}.`,
          })
        }
        continue
      }
      const changedFields = diffChangedFields(
        beforeItem as unknown as Record<string, unknown>,
        afterItem as unknown as Record<string, unknown>,
      )
      if (changedFields.length === 0) continue
      if (!allowMod.has(id)) {
        findings.push({
          check: 'mutation-boundary',
          severity: 'error',
          itemId: id,
          message: `Unapproved modification of locked ${label} ${id} (fields: ${changedFields.join(', ')}).`,
        })
      } else if (allowedFields) {
        const forbidden = changedFields.filter((f) => !allowedFields.has(f))
        if (forbidden.length > 0) {
          findings.push({
            check: 'mutation-boundary',
            severity: 'error',
            itemId: id,
            message: `Modified unapproved fields on ${label} ${id}: ${forbidden.join(', ')}.`,
          })
        }
      }
    }
  }

  checkCollection('terminal', starter.terminals, candidate.terminals, allowedAddT, allowedModT, terminalFields)
  checkCollection('segment', starter.segments, candidate.segments, allowedAddS, allowedModS, segmentFields)

  return findings
}

/** Validate a mechanical plan deterministically across all 5 engineering checks. */
export function validateBenchmarkPlan(
  plan: BenchmarkMechanicalPlan,
  options: {
    checkDuctSizingIds?: readonly string[]
    checkTerminalBalanceSpaceIds?: readonly string[]
    cfmToleranceFraction?: number
    cfmAbsoluteTolerance?: number
    balanceToleranceCfm?: number
  } = {},
): BenchmarkFinding[] {
  const findings: BenchmarkFinding[] = []
  const cfmTolFrac = options.cfmToleranceFraction ?? 0.05
  const cfmTolAbs = options.cfmAbsoluteTolerance ?? 25
  const balTol = options.balanceToleranceCfm ?? 1

  const spacesById = new Map(plan.spaces.map((s) => [s.id, s]))
  const supplyTerminals = plan.terminals.filter((t) => t.airflowType === 'supply')

  // 1. CFM conservation per space
  const suppliedBySpace = new Map<string, number>()
  for (const t of supplyTerminals) {
    if (t.requiredCfm != null && Number.isFinite(t.requiredCfm) && t.requiredCfm > 0) {
      suppliedBySpace.set(t.spaceId, (suppliedBySpace.get(t.spaceId) ?? 0) + t.requiredCfm)
    }
  }
  for (const space of plan.spaces) {
    if (space.designCfm <= 0) continue
    const supplied = suppliedBySpace.get(space.id) ?? 0
    const tol = Math.max(cfmTolAbs, space.designCfm * cfmTolFrac)
    if (supplied <= 0) {
      findings.push({
        check: 'cfm-conservation',
        severity: 'error',
        spaceId: space.id,
        message: `Space ${space.id} (${space.name}) requires ${space.designCfm} CFM supply but has 0 CFM supplied.`,
      })
    } else if (Math.abs(supplied - space.designCfm) > tol) {
      findings.push({
        check: 'cfm-conservation',
        severity: 'error',
        spaceId: space.id,
        message: `Space ${space.id} supplied ${supplied} CFM != required ${space.designCfm} CFM (+/-${tol.toFixed(0)}).`,
      })
    }
  }

  // 2. Terminal-in-room containment (all terminals, not just supply)
  for (const t of plan.terminals) {
    const space = spacesById.get(t.spaceId)
    if (!space) {
      findings.push({
        check: 'terminal-in-room',
        severity: 'error',
        itemId: t.id,
        spaceId: t.spaceId,
        message: `Terminal ${t.id} references unknown space ${t.spaceId}.`,
      })
      continue
    }
    if (!pointInBenchmarkPolygon(t.position, space.polygon)) {
      findings.push({
        check: 'terminal-in-room',
        severity: 'error',
        itemId: t.id,
        spaceId: t.spaceId,
        message: `Terminal ${t.id} at (${t.position[0]}, ${t.position[1]}) lies outside space ${space.id} (${space.name}).`,
      })
    }
  }

  // 3 & 4. Connectivity + Manual D duct sizing via `sizeManualDDuctNetwork`
  const networkItems: ManualDNetworkItem[] = [
    ...plan.equipment.map((eq) => ({
      id: eq.id,
      elementRef: eq.id,
      kind: 'equipment' as const,
      airflowType: eq.airflowType ?? ('unknown' as const),
      connectedItemRefs: eq.connectedItemRefs,
    })),
    ...plan.terminals.map((t) => ({
      id: t.id,
      elementRef: t.id,
      kind: 'terminal' as const,
      airflowType: t.airflowType,
      requiredCfm: t.requiredCfm,
      equivalentLengthFt: t.equivalentLengthFt ?? DEFAULT_TERMINAL_EQUIVALENT_LENGTH_FT[t.airflowType],
      connectedItemRefs: t.connectedItemRefs,
    })),
    ...plan.segments.map((seg) => ({
      id: seg.id,
      elementRef: seg.id,
      kind: 'segment' as const,
      airflowType: seg.airflowType,
      lengthFt: seg.lengthFt,
      material: seg.material,
      existing: { shape: 'round' as const, diameterIn: seg.diameterIn },
      connectedItemRefs: seg.connectedItemRefs,
    })),
  ]

  let networkResult: ReturnType<typeof sizeManualDDuctNetwork> | null = null
  try {
    networkResult = sizeManualDDuctNetwork(networkItems, {
      fan: plan.fan ?? null,
      occupancy: plan.occupancy ?? 'commercial',
    })
  } catch (error) {
    if (error instanceof DuctNetworkSizingError) {
      findings.push({
        check: error.code === 'duplicate-element-ref' ? 'connectivity' : 'duct-sizing',
        severity: 'error',
        itemId: typeof error.subject === 'string' ? error.subject : undefined,
        message: `${error.code}: ${error.message}`,
      })
    } else {
      throw error
    }
  }

  if (networkResult) {
    for (const f of networkResult.findings) {
      if (f.code === 'no-equipment-path' || f.code === 'dangling-reference' || f.code === 'mixed-system-segment') {
        findings.push({
          check: 'connectivity',
          severity: 'error',
          itemId: f.itemId,
          message: f.message,
        })
      } else if (f.code === 'missing-required-cfm' && f.severity === 'error') {
        findings.push({
          check: 'cfm-conservation',
          severity: 'error',
          itemId: f.itemId,
          message: f.message,
        })
      } else if (f.severity === 'warning') {
        findings.push({
          check: 'duct-sizing',
          severity: 'warning',
          itemId: f.itemId,
          message: f.message,
        })
      } else if (f.severity === 'error' && f.code !== 'undersized') {
        findings.push({
          check: 'duct-sizing',
          severity: 'error',
          itemId: f.itemId,
          message: f.message,
        })
      }
    }

    const sizingFilter = options.checkDuctSizingIds ? new Set(options.checkDuctSizingIds) : null
    const sizedSegmentIds = new Set<string>()
    for (const seg of networkResult.segments) {
      sizedSegmentIds.add(seg.itemId)
      if (sizingFilter && !sizingFilter.has(seg.itemId)) continue
      if (!seg.grade) continue
      if (seg.grade.actualDiameterIn !== seg.recommended.standardDiameterIn) {
        findings.push({
          check: 'duct-sizing',
          severity: 'error',
          itemId: seg.itemId,
          message: `Segment ${seg.itemId} (${seg.cfm} CFM ${seg.role}) expected ${seg.recommended.standardDiameterIn} in, got ${seg.grade.actualDiameterIn} in.`,
        })
      }
    }

    // Ensure every explicitly checked duct segment actually carries airflow (blocks dead-ended 0-CFM stubs)
    for (const requiredId of options.checkDuctSizingIds ?? []) {
      if (!sizedSegmentIds.has(requiredId)) {
        findings.push({
          check: 'duct-sizing',
          severity: 'error',
          itemId: requiredId,
          message: `Segment ${requiredId} carried 0 CFM (untraversed or disconnected) and could not be sized.`,
        })
      }
    }
  }

  // 5. Equal terminal CFM balance in targeted multi-terminal spaces (never filter out null or NaN terminals)
  for (const spaceId of options.checkTerminalBalanceSpaceIds ?? []) {
    const terms = supplyTerminals.filter((t) => t.spaceId === spaceId)
    if (terms.length < 2) continue
    const space = spacesById.get(spaceId)
    const total =
      space && space.designCfm > 0
        ? space.designCfm
        : terms.reduce((s, t) => s + (t.requiredCfm != null && Number.isFinite(t.requiredCfm) ? t.requiredCfm : 0), 0)
    const targetEach = total / terms.length
    for (const t of terms) {
      const actual = t.requiredCfm ?? Number.NaN
      if (!Number.isFinite(actual) || Math.abs(actual - targetEach) > balTol) {
        findings.push({
          check: 'terminal-cfm-balance',
          severity: 'error',
          itemId: t.id,
          spaceId,
          message: `Terminal ${t.id} delivers ${t.requiredCfm ?? 'null'} CFM vs equal-split target ${targetEach.toFixed(1)} CFM in ${spaceId}.`,
        })
      }
    }
  }

  return findings
}

/** Grade a candidate agent edit against `task` and `starter`. */
export function gradeMechanicalPlanEdit(
  task: BenchmarkTask,
  starter: BenchmarkMechanicalPlan,
  candidate: BenchmarkMechanicalPlan,
): BenchmarkGradeResult {
  const boundaryFindings = checkMutationBoundary(starter, candidate, task.mutationBoundary)
  const planFindings = validateBenchmarkPlan(candidate, {
    checkDuctSizingIds: task.checkDuctSizingIds,
    checkTerminalBalanceSpaceIds: task.checkTerminalBalanceSpaceIds,
  })
  const findings = [...boundaryFindings, ...planFindings]
  const errorCount = findings.filter((f) => f.severity === 'error').length
  const warningCount = findings.filter((f) => f.severity === 'warning').length

  return {
    taskId: task.id,
    passed: errorCount === 0,
    mutationGuardPassed: boundaryFindings.length === 0,
    errorCount,
    warningCount,
    findings,
  }
}

export type BenchmarkCase = {
  task: BenchmarkTask
  starter: BenchmarkMechanicalPlan
  oracle: BenchmarkMechanicalPlan
}

function buildBaselineBranchingPlan(): BenchmarkMechanicalPlan {
  // 4-room branching commercial floorplate: AHU-1 -> MAIN-1 (650 CFM, 13") -> BR-1 (400 CFM, 11") & BR-2 (250 CFM, 9")
  // Room 1 (200 CFM: D-1A 100 + D-1B 100), Room 2 (200 CFM: D-2A 100 + D-2B 100),
  // Room 3 (150 CFM: D-3A 150), Room 4 (100 CFM: D-4A 100).
  return {
    version: 1,
    occupancy: 'commercial',
    spaces: [
      { id: 'SP-1', name: 'Office North', designCfm: 200, polygon: [[0, 0], [10, 0], [10, 10], [0, 10]] },
      { id: 'SP-2', name: 'Office East', designCfm: 200, polygon: [[10, 0], [20, 0], [20, 10], [10, 10]] },
      { id: 'SP-3', name: 'Conference', designCfm: 150, polygon: [[0, 10], [10, 10], [10, 20], [0, 20]] },
      { id: 'SP-4', name: 'Reception', designCfm: 100, polygon: [[10, 10], [20, 10], [20, 20], [10, 20]] },
    ],
    equipment: [{ id: 'AHU-1', airflowType: 'unknown', connectedItemRefs: ['MAIN-1'] }],
    segments: [
      { id: 'MAIN-1', airflowType: 'supply', diameterIn: 13, lengthFt: 25, connectedItemRefs: ['AHU-1', 'BR-1', 'BR-2'] },
      { id: 'BR-1', airflowType: 'supply', diameterIn: 11, lengthFt: 20, connectedItemRefs: ['MAIN-1', 'RO-1A', 'RO-1B', 'RO-2A', 'RO-2B'] },
      { id: 'BR-2', airflowType: 'supply', diameterIn: 9, lengthFt: 20, connectedItemRefs: ['MAIN-1', 'RO-3A', 'RO-4A'] },
      { id: 'RO-1A', airflowType: 'supply', diameterIn: 7, lengthFt: 12, connectedItemRefs: ['BR-1', 'D-1A'] },
      { id: 'RO-1B', airflowType: 'supply', diameterIn: 7, lengthFt: 14, connectedItemRefs: ['BR-1', 'D-1B'] },
      { id: 'RO-2A', airflowType: 'supply', diameterIn: 7, lengthFt: 12, connectedItemRefs: ['BR-1', 'D-2A'] },
      { id: 'RO-2B', airflowType: 'supply', diameterIn: 7, lengthFt: 15, connectedItemRefs: ['BR-1', 'D-2B'] },
      { id: 'RO-3A', airflowType: 'supply', diameterIn: 8, lengthFt: 12, connectedItemRefs: ['BR-2', 'D-3A'] },
      { id: 'RO-4A', airflowType: 'supply', diameterIn: 7, lengthFt: 12, connectedItemRefs: ['BR-2', 'D-4A'] },
    ],
    terminals: [
      { id: 'D-1A', spaceId: 'SP-1', airflowType: 'supply', position: [3, 5], requiredCfm: 100, connectedItemRefs: ['RO-1A'] },
      { id: 'D-1B', spaceId: 'SP-1', airflowType: 'supply', position: [7, 5], requiredCfm: 100, connectedItemRefs: ['RO-1B'] },
      { id: 'D-2A', spaceId: 'SP-2', airflowType: 'supply', position: [13, 5], requiredCfm: 100, connectedItemRefs: ['RO-2A'] },
      { id: 'D-2B', spaceId: 'SP-2', airflowType: 'supply', position: [17, 5], requiredCfm: 100, connectedItemRefs: ['RO-2B'] },
      { id: 'D-3A', spaceId: 'SP-3', airflowType: 'supply', position: [5, 15], requiredCfm: 150, connectedItemRefs: ['RO-3A'] },
      { id: 'D-4A', spaceId: 'SP-4', airflowType: 'supply', position: [15, 15], requiredCfm: 100, connectedItemRefs: ['RO-4A'] },
    ],
  }
}

function clonePlan(plan: BenchmarkMechanicalPlan): BenchmarkMechanicalPlan {
  return structuredClone(plan)
}

/**
 * Deterministic T1-T6 branching mechanical-plan fault-injection benchmark suite
 * (mirrors `@openmep/agent-benchmark`'s branching T1-T6 tasks).
 */
export function createBranchingHvacBenchmarkSuite(): readonly BenchmarkCase[] {
  const oracleBase = buildBaselineBranchingPlan()

  // T1: Missing terminal D-4A (stub RO-4A already exists)
  const t1Starter: BenchmarkMechanicalPlan = {
    ...clonePlan(oracleBase),
    terminals: clonePlan(oracleBase).terminals.filter((t) => t.id !== 'D-4A'),
  }
  ;(t1Starter.segments.find((s) => s.id === 'RO-4A') as BenchmarkSegment).connectedItemRefs = ['BR-2']

  // T2: Terminal D-3A displaced outside SP-3
  const t2Starter = clonePlan(oracleBase)
  ;(t2Starter.terminals.find((t) => t.id === 'D-3A') as BenchmarkTerminal).position = [25, 25]

  // T3: Disconnected terminal D-2B (RO-2B severed from BR-1)
  const t3Starter = clonePlan(oracleBase)
  ;(t3Starter.segments.find((s) => s.id === 'RO-2B') as BenchmarkSegment).connectedItemRefs = ['D-2B']
  ;(t3Starter.segments.find((s) => s.id === 'BR-1') as BenchmarkSegment).connectedItemRefs = ['MAIN-1', 'RO-1A', 'RO-1B', 'RO-2A']

  // T4: Undersized branch BR-2 (drawn at 6" instead of required 9" for 250 CFM branch)
  const t4Starter = clonePlan(oracleBase)
  ;(t4Starter.segments.find((s) => s.id === 'BR-2') as BenchmarkSegment).diameterIn = 6

  // T5: Unbalanced terminals in SP-1 (160 / 40 instead of 100 / 100)
  const t5Starter = clonePlan(oracleBase)
  ;(t5Starter.terminals.find((t) => t.id === 'D-1A') as BenchmarkTerminal).requiredCfm = 160
  ;(t5Starter.terminals.find((t) => t.id === 'D-1B') as BenchmarkTerminal).requiredCfm = 40

  // T6: Compound: SP-4 requires 200 CFM; add terminal D-4B (100 CFM) + new runout RO-4B (7"), wire to BR-2, upsize BR-2 (350 CFM -> 10") & MAIN-1 (750 CFM -> 14")
  const t6Starter = clonePlan(oracleBase)
  ;(t6Starter.spaces.find((s) => s.id === 'SP-4') as BenchmarkSpace).designCfm = 200
  const t6Oracle = clonePlan(t6Starter)
  ;(t6Oracle.segments.find((s) => s.id === 'MAIN-1') as BenchmarkSegment).diameterIn = 14
  ;(t6Oracle.segments.find((s) => s.id === 'BR-2') as BenchmarkSegment).diameterIn = 10
  ;(t6Oracle.segments.find((s) => s.id === 'BR-2') as BenchmarkSegment).connectedItemRefs = ['MAIN-1', 'RO-3A', 'RO-4A', 'RO-4B']
  ;(t6Oracle.segments as BenchmarkSegment[]).push({
    id: 'RO-4B',
    airflowType: 'supply',
    diameterIn: 7,
    lengthFt: 14,
    connectedItemRefs: ['BR-2', 'D-4B'],
  })
  ;(t6Oracle.terminals as BenchmarkTerminal[]).push({
    id: 'D-4B',
    spaceId: 'SP-4',
    airflowType: 'supply',
    position: [18, 15],
    requiredCfm: 100,
    connectedItemRefs: ['RO-4B'],
  })

  return [
    {
      task: {
        id: 'T1',
        title: 'Add missing supply terminal to satisfy space CFM',
        targetCheck: 'cfm-conservation',
        prompt: 'Add supply terminal D-4A (100 CFM) inside SP-4 and connect it to RO-4A.',
        mutationBoundary: {
          allowAddTerminalIds: ['D-4A'],
          allowModifySegmentIds: ['RO-4A'],
          allowModifySegmentFields: ['connectedItemRefs'],
        },
      },
      starter: t1Starter,
      oracle: oracleBase,
    },
    {
      task: {
        id: 'T2',
        title: 'Move misplaced supply terminal inside its declared room',
        targetCheck: 'terminal-in-room',
        prompt: 'Move terminal D-3A into the interior of SP-3.',
        mutationBoundary: {
          allowModifyTerminalIds: ['D-3A'],
          allowModifyTerminalFields: ['position'],
        },
      },
      starter: t2Starter,
      oracle: oracleBase,
    },
    {
      task: {
        id: 'T3',
        title: 'Reconnect severed runout to supply branch',
        targetCheck: 'connectivity',
        prompt: 'Reconnect RO-2B to BR-1 so D-2B reaches AHU-1.',
        mutationBoundary: {
          allowModifySegmentIds: ['BR-1', 'RO-2B'],
          allowModifySegmentFields: ['connectedItemRefs'],
        },
      },
      starter: t3Starter,
      oracle: oracleBase,
    },
    {
      task: {
        id: 'T4',
        title: 'Size undersized supply branch using deterministic Manual D engine',
        targetCheck: 'duct-sizing',
        prompt: 'Resize branch BR-2 (250 CFM) to its standard round diameter.',
        mutationBoundary: {
          allowModifySegmentIds: ['BR-2'],
          allowModifySegmentFields: ['diameterIn'],
        },
        checkDuctSizingIds: ['BR-2'],
      },
      starter: t4Starter,
      oracle: oracleBase,
    },
    {
      task: {
        id: 'T5',
        title: 'Balance dual supply terminals in a single space',
        targetCheck: 'terminal-cfm-balance',
        prompt: 'Balance D-1A and D-1B equally to meet SP-1 200 CFM load.',
        mutationBoundary: {
          allowModifyTerminalIds: ['D-1A', 'D-1B'],
          allowModifyTerminalFields: ['requiredCfm'],
        },
        checkTerminalBalanceSpaceIds: ['SP-1'],
      },
      starter: t5Starter,
      oracle: oracleBase,
    },
    {
      task: {
        id: 'T6',
        title: 'Compound: add terminal + new runout + propagate upstream duct sizes',
        targetCheck: 'cfm-conservation',
        prompt: 'SP-4 now requires 200 CFM: add D-4B (100 CFM) + RO-4B, wire into BR-2, and resize affected upstream segments.',
        mutationBoundary: {
          allowAddTerminalIds: ['D-4B'],
          allowAddSegmentIds: ['RO-4B'],
          allowModifySegmentIds: ['MAIN-1', 'BR-2'],
          allowModifySegmentFields: ['connectedItemRefs', 'diameterIn'],
        },
        checkDuctSizingIds: ['MAIN-1', 'BR-2', 'RO-4B'],
        checkTerminalBalanceSpaceIds: ['SP-4'],
      },
      starter: t6Starter,
      oracle: t6Oracle,
    },
  ]
}
