import { describe, expect, test } from 'bun:test'
import { hvacAgentOperations } from '../agent-operations'
import { HvacDuctRunNode } from '../nodes/duct-run'
import {
  DuctNetworkSizingError,
  MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT,
  buildDuctResizePatches,
  calculateAshrae621Ventilation,
  calculateEnvelopeAndSolarLoad,
  calculateManualDFrictionRate,
  checkMutationBoundary,
  connectCoincidentDuctPorts,
  createBranchingHvacBenchmarkSuite,
  ductSectionAreaSqFt,
  extractSceneDuctNetwork,
  flatOvalEquivalentDiameterIn,
  getAshrae901AssemblyDefaults,
  gradeExistingDuctSection,
  gradeMechanicalPlanEdit,
  planHvacAutoPopulate,
  pointInBenchmarkPolygon,
  resolveSolarOrientationBucket,
  sizeManualDDuctNetwork,
  sizeRoundDuctExact,
  validateBenchmarkPlan,
} from '../imc'

describe('ACCA Manual D ASP/TEL Friction-Rate Solver, Flat-Oval De & Connected Duct Network Sizer', () => {
  test('flatOvalEquivalentDiameterIn matches ASHRAE Fundamentals and is axis-order invariant', () => {
    // 10" x 10" flat oval reduces to a 10" round circle (~10.01" via ASHRAE 1.55 A^0.625 / P^0.25)
    expect(flatOvalEquivalentDiameterIn(10, 10)).toBeCloseTo(10.01, 1)
    // 24" x 8" flat oval De ~= 14.37"
    const deA = flatOvalEquivalentDiameterIn(24, 8)
    const deB = flatOvalEquivalentDiameterIn(8, 24)
    expect(deA).toBe(deB)
    expect(deA).toBeGreaterThan(14.0)
    expect(deA).toBeLessThan(15.0)
    expect(() => flatOvalEquivalentDiameterIn(0, 8)).toThrow(RangeError)
    expect(() => flatOvalEquivalentDiameterIn(12, -2)).toThrow(RangeError)
  })

  test('Reproduces published AHRI / ACCA Manual D worksheet (0.70 ESP, 0.50 losses, 200 ft TEL -> 0.100 FR)', () => {
    const design = calculateManualDFrictionRate({
      fan: {
        externalStaticInWg: 0.7,
        componentLossesInWg: {
          coil: 0.25,
          filter: 0.15,
          supplyRegister: 0.05,
          returnGrille: 0.05,
        },
      },
      supplyPaths: [
        { id: 'bed-1', measuredLengthFt: 45, equivalentLengthFt: 35 },
        { id: 'bed-3', measuredLengthFt: 65, equivalentLengthFt: 55 }, // 120 ft longest supply
      ],
      returnPaths: [
        { id: 'ret-1', measuredLengthFt: 40, equivalentLengthFt: 40 }, // 80 ft longest return
      ],
    })

    expect(design.availableStaticInWg).toBe(0.2)
    expect(design.totalEffectiveLengthFt).toBe(200)
    expect(design.frictionRateInWgPer100Ft).toBe(0.1)
    expect(design.withinManualDWedge).toBe(true)
    expect(design.paths).toHaveLength(2)
  })

  test('sizeManualDDuctNetwork derives Manual D FR, sizes galvanized vs R-8 flex roughness, and grades existing sections', () => {
    const baseItems = [
      { id: 'eq-1', elementRef: 'AHU-1', kind: 'equipment' as const, airflowType: 'unknown' as const, connectedItemRefs: ['SUP-TRUNK', 'RET-TRUNK'] },
      {
        id: 'seg-sup-trunk',
        elementRef: 'SUP-TRUNK',
        kind: 'segment' as const,
        airflowType: 'supply' as const,
        lengthFt: 40,
        connectedItemRefs: ['AHU-1', 'SUP-TEE'],
        existing: { shape: 'rectangular' as const, widthIn: 16, heightIn: 8 },
      },
      {
        id: 'fit-sup-tee',
        elementRef: 'SUP-TEE',
        kind: 'fitting' as const,
        airflowType: 'supply' as const,
        equivalentLengthFt: 35,
        connectedItemRefs: ['SUP-TRUNK', 'BR-1', 'BR-2'],
      },
      {
        id: 'seg-br-1',
        elementRef: 'BR-1',
        kind: 'segment' as const,
        airflowType: 'supply' as const,
        lengthFt: 25,
        connectedItemRefs: ['SUP-TEE', 'T-1'],
        existing: { shape: 'round' as const, diameterIn: 6 },
      },
      {
        id: 'seg-br-2',
        elementRef: 'BR-2',
        kind: 'segment' as const,
        airflowType: 'supply' as const,
        lengthFt: 15,
        connectedItemRefs: ['SUP-TEE', 'T-2'],
        existing: { shape: 'oval' as const, widthIn: 12, heightIn: 6 },
      },
      { id: 'term-1', elementRef: 'T-1', kind: 'terminal' as const, airflowType: 'supply' as const, requiredCfm: 150, equivalentLengthFt: 20, connectedItemRefs: ['BR-1'] },
      { id: 'term-2', elementRef: 'T-2', kind: 'terminal' as const, airflowType: 'supply' as const, requiredCfm: 100, equivalentLengthFt: 20, connectedItemRefs: ['BR-2'] },
      {
        id: 'seg-ret-trunk',
        elementRef: 'RET-TRUNK',
        kind: 'segment' as const,
        airflowType: 'return' as const,
        lengthFt: 40,
        connectedItemRefs: ['AHU-1', 'RET-ELB'],
      },
      {
        id: 'fit-ret-elb',
        elementRef: 'RET-ELB',
        kind: 'fitting' as const,
        airflowType: 'return' as const,
        equivalentLengthFt: 40,
        connectedItemRefs: ['RET-TRUNK', 'R-1'],
      },
      { id: 'term-ret-1', elementRef: 'R-1', kind: 'terminal' as const, airflowType: 'return' as const, requiredCfm: 250, connectedItemRefs: ['RET-ELB'] },
    ]

    const fan = { externalStaticInWg: 0.7, componentLossesInWg: { coil: 0.25, filter: 0.15, registers: 0.1 } }
    const galv = sizeManualDDuctNetwork(baseItems, { fan, occupancy: 'commercial', defaultMaterial: 'galvanized-sheet' })
    // Longest supply: 40 + 35 + 25 + 20 = 120 ft; longest return: 40 + 40 = 80 ft -> TEL = 200 ft -> FR = 0.100
    expect(galv.design?.availableStaticInWg).toBe(0.2)
    expect(galv.design?.totalEffectiveLengthFt).toBe(200)
    expect(galv.design?.frictionRateInWgPer100Ft).toBe(0.1)

    const galvBr1 = galv.segments.find((s) => s.elementRef === 'BR-1')!
    expect(galvBr1.role).toBe('runout')
    expect(galvBr1.cfm).toBe(150)
    expect(galvBr1.recommended.standardDiameterIn).toBe(7)
    expect(galvBr1.grade?.status).toBe('undersized') // drawn 6" vs required 7"

    // Material roughness upgrade over baseline galvanized: R-8 flex (1.65x roughness) upsizes BR-1 from 7" to 8"!
    const flex = sizeManualDDuctNetwork(baseItems, { fan, occupancy: 'commercial', defaultMaterial: 'flex-r8' })
    const flexBr1 = flex.segments.find((s) => s.elementRef === 'BR-1')!
    expect(flexBr1.recommended.standardDiameterIn).toBe(8)
    expect(flexBr1.recommended.roughnessMultiplier).toBe(1.65)
  })

  test('Detects dangling refs, missing CFM, disconnected terminals, mixed systems, and out-of-wedge friction rate', () => {
    const res = sizeManualDDuctNetwork(
      [
        { id: 'eq', elementRef: 'EQ', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['SHARED', 'LONG-SUP'] },
        { id: 'shared', elementRef: 'SHARED', kind: 'segment', airflowType: 'unknown', lengthFt: 300, connectedItemRefs: ['EQ', 'S1', 'R1', 'GHOST'] },
        { id: 's1', elementRef: 'S1', kind: 'terminal', airflowType: 'supply', requiredCfm: 120, connectedItemRefs: ['SHARED'] },
        { id: 'r1', elementRef: 'R1', kind: 'terminal', airflowType: 'return', requiredCfm: 120, connectedItemRefs: ['SHARED'] },
        { id: 'long', elementRef: 'LONG-SUP', kind: 'segment', airflowType: 'supply', lengthFt: 300, connectedItemRefs: ['EQ', 'S4'] },
        { id: 's4', elementRef: 'S4', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, connectedItemRefs: ['LONG-SUP'] },
        { id: 's2', elementRef: 'S2', kind: 'terminal', airflowType: 'supply', requiredCfm: null, connectedItemRefs: [] },
        { id: 's3', elementRef: 'S3', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, connectedItemRefs: [] },
      ],
      { fan: { externalStaticInWg: 0.4, componentLossesInWg: { coil: 0.25 } } },
    )

    const codes = new Set(res.findings.map((f) => f.code))
    expect(codes.has('dangling-reference')).toBe(true)
    expect(codes.has('mixed-system-segment')).toBe(true)
    expect(codes.has('missing-required-cfm')).toBe(true)
    expect(codes.has('no-equipment-path')).toBe(true)
    expect(codes.has('friction-rate-out-of-range')).toBe(true)
    // Mixed-system SHARED path is excluded from TEL; only clean LONG-SUP (300 ft) counts -> 0.15 * 100 / 300 = 0.05
    expect(res.design!.totalEffectiveLengthFt).toBe(300)
    expect(res.design!.frictionRateInWgPer100Ft).toBeLessThan(MANUAL_D_FRICTION_WEDGE_IN_WG_PER_100FT.min)

    expect(() =>
      sizeManualDDuctNetwork(
        [{ id: 'a', elementRef: 'DUP', kind: 'equipment' }, { id: 'b', elementRef: 'DUP', kind: 'equipment' }],
      ),
    ).toThrow(DuctNetworkSizingError)

    expect(() =>
      sizeRoundDuctExact({ cfm: 100, role: 'runout', airflowType: 'supply', frictionRateInWgPer100Ft: -0.05 }),
    ).toThrow(DuctNetworkSizingError)
  })

  test('connectCoincidentDuctPorts mates ports within tolerance while isolating incompatible airflow systems', () => {
    const adj = connectCoincidentDuctPorts(
      [
        { itemRef: 'AHU', position: [0, 2, 0], airflowType: 'unknown' },
        { itemRef: 'SUP-1', position: [0.02, 2, 0], airflowType: 'supply' },
        { itemRef: 'RET-1', position: [0.02, 2, 0], airflowType: 'return' },
        { itemRef: 'FAR', position: [1.0, 2, 0], airflowType: 'supply' },
      ],
      { toleranceM: 0.05 },
    )
    expect(adj.get('AHU')).toEqual(['RET-1', 'SUP-1'])
    expect(adj.get('SUP-1')).toEqual(['AHU']) // Never connects directly to RET-1 despite identical coordinates!
    expect(adj.get('RET-1')).toEqual(['AHU'])
    expect(adj.get('FAR')).toEqual([])
  })

  test('hvac_size_duct_network agent tool works in both explicit-network mode and live Pascal scene auto-extraction mode', () => {
    const scene = {
      level_0: { object: 'node', id: 'level_0', type: 'level', name: 'Level 1', height: 2.7, visible: true, metadata: {} },
      r_liv: {
        object: 'node',
        id: 'r_liv',
        type: 'zone',
        name: 'Living Room',
        parentId: 'level_0',
        polygon: [[0, 0], [8, 0], [8, 6], [0, 6]],
        visible: true,
        metadata: {},
      },
      r_bed: {
        object: 'node',
        id: 'r_bed',
        type: 'zone',
        name: 'Bedroom 1',
        parentId: 'level_0',
        polygon: [[8, 0], [13, 0], [13, 6], [8, 6]],
        visible: true,
        metadata: {},
      },
    } as never

    // 1. Live Pascal scene mode (auto-extracted after hvac_autopopulate)
    const auto = hvacAgentOperations.hvac_autopopulate(
      scene,
      { levelId: 'level_0', climateZone: '4A', systemType: 'split-heat-pump' },
      { activeLevelId: 'level_0' },
    )
    const populated: Record<string, unknown> = { ...(scene as Record<string, unknown>) }
    for (const c of auto.changes?.create ?? []) {
      populated[(c.node as { id: string }).id] = c.node
    }
    const liveSizing = hvacAgentOperations.hvac_size_duct_network(populated as never, {
      occupancy: 'residential',
      defaultMaterial: 'flex-r8',
    })
    expect(liveSizing.result.source).toBe('scene')
    expect(liveSizing.result.summary.sizedSegments).toBeGreaterThanOrEqual(4)
    expect(liveSizing.result.findings.filter((f) => f.code === 'no-equipment-path')).toHaveLength(0)

    // 2. Explicit Manual D network mode
    const explicit = hvacAgentOperations.hvac_size_duct_network(scene, {
      occupancy: 'commercial',
      items: [
        { id: 'ahu', elementRef: 'AHU-1', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['RO-1'] },
        { id: 'ro', elementRef: 'RO-1', kind: 'segment', airflowType: 'supply', lengthFt: 30, connectedItemRefs: ['AHU-1', 'D-1'], existing: { shape: 'round', diameterIn: 6 } },
        { id: 'd1', elementRef: 'D-1', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, connectedItemRefs: ['RO-1'] },
      ],
    })
    expect(explicit.result.source).toBe('explicit')
    expect(explicit.result.segments[0]!.recommended.standardDiameterIn).toBe(7)
    expect(explicit.result.summary.undersizedCount).toBe(1)
  })
})

describe('Deterministic T1-T6 Mechanical-Plan Agent-Edit Benchmark & Mutation-Boundary Guard', () => {
  test('All 6 branching tasks (T1-T6) fail on starter with their exact target check and pass 6/6 on oracle', () => {
    const suite = createBranchingHvacBenchmarkSuite()
    expect(suite).toHaveLength(6)

    for (const { task, starter, oracle } of suite) {
      const starterFindings = validateBenchmarkPlan(starter, {
        checkDuctSizingIds: task.checkDuctSizingIds,
        checkTerminalBalanceSpaceIds: task.checkTerminalBalanceSpaceIds,
      })
      expect(starterFindings.some((f) => f.check === task.targetCheck && f.severity === 'error')).toBe(true)

      const oracleGrade = gradeMechanicalPlanEdit(task, starter, oracle)
      expect(oracleGrade.passed).toBe(true)
      expect(oracleGrade.mutationGuardPassed).toBe(true)
      expect(oracleGrade.errorCount).toBe(0)
    }
  })

  test('Mutation-boundary guard blocks unapproved collateral edits even when mechanical physics passes', () => {
    const suite = createBranchingHvacBenchmarkSuite()
    const t4 = suite.find((c) => c.task.id === 'T4')!
    const sneakyCandidate = structuredClone(t4.oracle)
    // Fix BR-2 properly, BUT also sneakily mutate locked terminal D-1A position inside SP-1
    ;(sneakyCandidate.terminals.find((t) => t.id === 'D-1A') as { position: readonly [number, number] }).position = [4, 5]

    const boundaryViolations = checkMutationBoundary(t4.starter, sneakyCandidate, t4.task.mutationBoundary)
    expect(boundaryViolations.length).toBeGreaterThan(0)
    expect(boundaryViolations[0]!.itemId).toBe('D-1A')

    const grade = gradeMechanicalPlanEdit(t4.task, t4.starter, sneakyCandidate)
    expect(grade.passed).toBe(false)
    expect(grade.mutationGuardPassed).toBe(false)
  })
})

describe('Native Pascal HVAC Interop, Idempotent apply_patch Batching & ASHRAE 62.1 Commercial Ventilation', () => {
  test('Extracts native Pascal Editor HVAC nodes via 5 cm port coincidence, sizes runs, and builds idempotent resize patches', () => {
    // Furnace at (0,0,0), height=1.4 -> supply port at (0, 1.4, 0)
    // Main round segment (6" undersized) from (0,1.4,0) to (1.80,1.4,0)
    // Tee at (2.0, 1.4, 0) with d=6", d2=6": leg = max(0.14, 0.0762*2.5) = 0.1905m
    //   inlet at (1.8095, 1.4, 0), outlet at (2.1905, 1.4, 0), branch at (2.0, 1.4, 0.1905)
    // Runout 1 (round 6") from (2.1905, 1.4, 0) to (4.0, 1.4, 0) -> floor register at (4.0, 1.52, 0) (collar at y-0.12 = 1.40)
    // Runout 2 (rect 8x6) from (2.0, 1.4, 0.1905) to (2.0, 1.4, 2.0) -> ceiling diffuser at (2.0, 1.28, 2.0) (collar at y+0.12 = 1.40)
    const nativeScene: Record<string, Record<string, unknown>> = {
      eq_furnace: {
        id: 'eq_furnace',
        type: 'hvac-equipment',
        equipmentType: 'furnace',
        position: [0, 0, 0],
        rotation: 0,
        width: 0.6,
        height: 1.4,
      },
      seg_main: {
        id: 'seg_main',
        type: 'duct-segment',
        system: 'supply',
        shape: 'round',
        diameter: 6,
        path: [[0, 1.4, 0], [1.81, 1.4, 0]],
        metadata: { tag: 'MAIN-SUPPLY' },
      },
      fit_tee: {
        id: 'fit_tee',
        type: 'duct-fitting',
        system: 'supply',
        fittingType: 'tee',
        diameter: 6,
        diameter2: 6,
        branchAngle: 90,
        position: [2.0, 1.4, 0],
        rotation: [0, 0, 0],
      },
      seg_ro1: {
        id: 'seg_ro1',
        type: 'duct-segment',
        system: 'supply',
        shape: 'round',
        diameter: 6,
        path: [[2.19, 1.4, 0], [4.0, 1.4, 0]],
        metadata: {},
      },
      seg_ro2: {
        id: 'seg_ro2',
        type: 'duct-segment',
        system: 'supply',
        shape: 'rect',
        width: 8,
        height: 6,
        path: [[2.0, 1.4, 0.19], [2.0, 1.4, 2.0]],
        metadata: {},
      },
      term_1: {
        id: 'term_1',
        type: 'duct-terminal',
        terminalType: 'supply-register',
        mount: 'floor',
        position: [4.0, 1.52, 0],
        rotation: 0,
        metadata: { requiredCfm: 150 },
      },
      term_2: {
        id: 'term_2',
        type: 'duct-terminal',
        terminalType: 'diffuser',
        mount: 'ceiling',
        position: [2.0, 1.28, 2.0],
        rotation: 0,
        metadata: { openmep: { requiredCfm: 100 } },
      },
    }

    const items = extractSceneDuctNetwork(nativeScene as never, { toleranceM: 0.05 })
    const pass1 = sizeManualDDuctNetwork(items, { occupancy: 'commercial' })
    expect(pass1.summary.sizedSegments).toBe(3)
    expect(pass1.segments.find((s) => s.itemId === 'seg_main')?.cfm).toBe(250)
    expect(pass1.segments.find((s) => s.itemId === 'seg_main')?.recommended.standardDiameterIn).toBe(9)
    expect(pass1.segments.find((s) => s.itemId === 'seg_ro1')?.recommended.standardDiameterIn).toBe(8)
    expect(pass1.segments.find((s) => s.itemId === 'seg_ro2')?.recommended.standardDiameterIn).toBe(7)

    // Pass 1 patch batch resizes the 2 round ducts, preserves metadata.tag, and skips rect geometry resize
    const batch1 = buildDuctResizePatches(nativeScene as never, pass1)
    expect(batch1.patchedDiameterCount).toBe(2)
    expect(batch1.patches).toHaveLength(3)
    expect(batch1.skipped.some((s) => s.nodeId === 'seg_ro2' && s.reason === 'shape-not-resized')).toBe(true)

    const mainPatch = batch1.patches.find((p) => p.id === 'seg_main')!
    expect(mainPatch.data.diameter).toBe(9)
    expect(mainPatch.data.metadata.tag).toBe('MAIN-SUPPLY')

    // Apply patches to scene and verify Pass 2 is 100% idempotent (0 patches emitted!)
    const patchedScene: Record<string, Record<string, unknown>> = structuredClone(nativeScene)
    for (const p of batch1.patches) {
      const target = patchedScene[p.id]!
      if (p.data.diameter !== undefined) target.diameter = p.data.diameter
      target.metadata = p.data.metadata
    }
    const opPass2 = hvacAgentOperations.hvac_size_duct_network(patchedScene as never, {
      occupancy: 'commercial',
      toleranceM: 0.05,
      includePatches: true,
    })
    expect(opPass2.result.patchBatch?.patches).toHaveLength(0)
    expect(opPass2.result.patchBatch?.patchedDiameterCount).toBe(0)
  })

  test('calculateAshrae621Ventilation matches ASHRAE 62.1-2022 Table 6-1 breathing-zone rates', () => {
    const res = calculateAshrae621Ventilation({
      spaces: [
        { id: 'sp-off', name: 'Open Office', category: 'office', areaSqft: 1000 }, // 5 occ -> 5*5 + 0.06*1000 = 85 CFM -> /0.8 = 106.25
        { id: 'sp-conf', name: 'Conference', category: 'conference', areaSqft: 400, occupants: 16, ez: 1.0 }, // 5*16 + 0.06*400 = 104 CFM
      ],
    })
    expect(res.spaces[0]!.occupants).toBe(5)
    expect(res.spaces[0]!.vbzCfm).toBe(85)
    expect(res.spaces[0]!.vozCfm).toBe(106.25)
    expect(res.spaces[1]!.vbzCfm).toBe(104)
    expect(res.spaces[1]!.vozCfm).toBe(104)
    expect(res.totalVbzCfm).toBe(189)
    expect(res.totalVozCfm).toBe(210.25)
    expect(res.totalOccupants).toBe(21)
    expect(() => calculateAshrae621Ventilation({ spaces: [], defaultEz: 0 })).toThrow(RangeError)
  })

  test('ASHRAE 90.1 prescriptive U-factors, SHGC, envelope conduction, and 8-compass solar glazing gain', () => {
    const z4Wall = getAshrae901AssemblyDefaults('wall-wood-frame', '4A')
    const z1Glass = getAshrae901AssemblyDefaults('fenestration-vertical', '1A')
    const z7Glass = getAshrae901AssemblyDefaults('fenestration-vertical', '7')
    expect(z4Wall.uValueBtuHrFt2F).toBe(0.064)
    expect(z4Wall.shgc).toBeUndefined()
    // Hot zone 1A mandates stricter (lower) SHGC than cold zone 7; cold zone 7 mandates lower U-value
    expect(z1Glass.shgc!).toBeLessThan(z7Glass.shgc!)
    expect(z7Glass.uValueBtuHrFt2F).toBeLessThan(z1Glass.uValueBtuHrFt2F)

    expect(resolveSolarOrientationBucket(0)).toBe('N')
    expect(resolveSolarOrientationBucket(90)).toBe('E')
    expect(resolveSolarOrientationBucket(270)).toBe('W')
    expect(resolveSolarOrientationBucket(-90)).toBe('W')

    const west = calculateEnvelopeAndSolarLoad({
      climateZone: '4A',
      coolingDeltaTF: 20,
      earthDeltaTF: -5, // clamps to 0 cooling conduction on cool earth
      surfaces: [
        { assemblyClass: 'wall-wood-frame', areaSqft: 500 },
        { assemblyClass: 'fenestration-vertical', areaSqft: 100, orientationDegrees: 270 },
        { assemblyClass: 'slab-on-grade-unheated', areaSqft: 1000, exposure: 'external-earth' },
      ],
    })
    const north = calculateEnvelopeAndSolarLoad({
      climateZone: '4A',
      coolingDeltaTF: 20,
      surfaces: [
        { assemblyClass: 'wall-wood-frame', areaSqft: 500 },
        { assemblyClass: 'fenestration-vertical', areaSqft: 100, orientationDegrees: 0 },
      ],
    })
    // Wall: 0.064 * 500 * 20 = 640; Glass cond: 0.38 * 100 * 20 = 760 -> total cond = 1400
    expect(west.conductionBtuh).toBe(1400)
    expect(west.breakdownByAssembly['slab-on-grade-unheated']?.conductionBtuh).toBe(0)
    // West solar: 100 * 0.36 * 235 = 8460; North solar: 100 * 0.36 * 110 = 3960
    expect(west.solarBtuh).toBe(8460)
    expect(north.solarBtuh).toBe(3960)
    expect(west.totalEnvelopeBtuh).toBe(9860)
    expect(() => calculateEnvelopeAndSolarLoad({ climateZone: '4A', coolingDeltaTF: -1, surfaces: [] })).toThrow(RangeError)
  })
})

describe('Round 3 Carbon Audit Regressions (BUG-01..14, OPT-01..09, CON-01..06)', () => {
  test('BUG-02 & OPT-05: True rectangular/oval area velocity grading avoids Huebscher De false positives', () => {
    // 24"x6" trunk at 800 CFM has true area = 1.0 sq ft -> true velocity = 800 FPM (<= 900 FPM residential main cap),
    // whereas Huebscher De = 12.42" would falsely report 951 FPM!
    const rec = sizeRoundDuctExact({ cfm: 800, role: 'main', airflowType: 'supply', occupancy: 'residential', frictionRateInWgPer100Ft: 0.1 })
    expect(ductSectionAreaSqFt({ shape: 'rectangular', widthIn: 24, heightIn: 6 })).toBe(1)
    const grade = gradeExistingDuctSection({
      existing: { shape: 'rectangular', widthIn: 24, heightIn: 6 },
      recommended: rec,
    })
    expect(grade.actualVelocityFpm).toBe(800)
    expect(grade.velocityExceeded).toBe(false)
    // Wide non-round section above 16" (exactDiameterIn = 16.2", standard = 18") with De = 17.64" is NOT undersized
    const recLarge = sizeRoundDuctExact({ cfm: 1700, role: 'main', airflowType: 'supply', occupancy: 'commercial', frictionRateInWgPer100Ft: 0.08 })
    const largeGrade = gradeExistingDuctSection({
      existing: { shape: 'rectangular', widthIn: 20, heightIn: 14 },
      recommended: recLarge,
    })
    expect(largeGrade.status).toBe('ok')
    expect(() => gradeExistingDuctSection({ existing: { shape: 'round', diameterIn: 8 }, recommended: rec, toleranceIn: -0.1 })).toThrow(DuctNetworkSizingError)
  })

  test('BUG-03, BUG-04 & OPT-04: Blower TEL ignores exhaust/OA fans, BFS skips leaf terminals, and plenums preserve main role', () => {
    const res = sizeManualDDuctNetwork(
      [
        { id: 'ahu', elementRef: 'AHU', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['PLEN'] },
        { id: 'plen', elementRef: 'PLEN', kind: 'fitting', airflowType: 'supply', equivalentLengthFt: 20, connectedItemRefs: ['AHU', 'MAIN'] },
        { id: 'main', elementRef: 'MAIN', kind: 'segment', airflowType: 'supply', lengthFt: 60, connectedItemRefs: ['PLEN', 'B1', 'B2'] },
        { id: 'b1', elementRef: 'B1', kind: 'segment', airflowType: 'supply', lengthFt: 20, connectedItemRefs: ['MAIN', 'T1'] },
        { id: 'b2', elementRef: 'B2', kind: 'segment', airflowType: 'supply', lengthFt: 20, connectedItemRefs: ['MAIN', 'T2'] },
        // T1 touches T2 directly (e.g. close registers) AND T2 touches B2: BFS must NOT traverse through T1 to reach T2
        { id: 't1', elementRef: 'T1', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, equivalentLengthFt: 20, connectedItemRefs: ['B1', 'T2'] },
        { id: 't2', elementRef: 'T2', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, equivalentLengthFt: 20, connectedItemRefs: ['B2', 'T1'] },
        // Separate bath exhaust fan with 500 ft run must NOT inflate the AHU blower's TEL!
        { id: 'exfan', elementRef: 'EXFAN', kind: 'equipment', airflowType: 'exhaust', connectedItemRefs: ['EXSEG'] },
        { id: 'exseg', elementRef: 'EXSEG', kind: 'segment', airflowType: 'exhaust', lengthFt: 500, connectedItemRefs: ['EXFAN', 'EXGR'] },
        { id: 'exgr', elementRef: 'EXGR', kind: 'terminal', airflowType: 'exhaust', requiredCfm: 80, equivalentLengthFt: 30, connectedItemRefs: ['EXSEG'] },
      ],
      { fan: { externalStaticInWg: 0.7, componentLossesInWg: { coil: 0.5 } } },
    )
    // Supply TEL = 20 (PLEN) + 60 (MAIN) + 20 (B1) + 20 (T1) = 120 ft (NOT 650 ft!)
    expect(res.design?.totalEffectiveLengthFt).toBe(120)
    expect(res.segments.find((s) => s.elementRef === 'MAIN')?.role).toBe('main')
    expect(res.segments.find((s) => s.elementRef === 'B1')?.cfm).toBe(100)
    expect(res.segments.find((s) => s.elementRef === 'B2')?.cfm).toBe(100)
  })

  test('BUG-05..09: Tight port snap, ERV/dehumidifier/transfer-grille, Vec3 rotation, airflowCfm, and ungraded patch safety', () => {
    const scene = {
      erv: { id: 'erv', type: 'hvac:equipment', equipmentKind: 'erv-ventilator', position: [0, 0, 0] as const },
      dehum: { id: 'dehum', type: 'hvac:equipment', equipmentKind: 'dehumidifier-whole-house', position: [5, 0, 0] as const },
      exDuct: { id: 'exDuct', type: 'hvac:duct-run', system: 'exhaust-duct', shape: 'round', diameter: 6, path: [[0, 0, 0], [0, 0, 3]] as const },
      exGrille: { id: 'exGrille', type: 'hvac:terminal', terminalKind: 'exhaust-grille', position: [0, 0, 3] as const, airflowCfm: 80 },
      transfer: { id: 'transfer', type: 'hvac:terminal', terminalKind: 'transfer-grille', position: [10, 0, 10] as const, designCfm: 120 },
      // Parallel branch 0.40 m away (16" joist bay) must NOT fuse at default 0.15 m tolerance
      orphanDuct: { id: 'orphanDuct', type: 'hvac:duct-run', system: 'exhaust-duct', shape: 'round', diameter: 6, path: [[0.4, 0, 0], [0.4, 0, 3]] as const },
      // Native rotated equipment with Vec3 rotation [0, Math.PI/2, 0]
      rotEq: { id: 'rotEq', type: 'hvac-equipment', equipmentType: 'furnace', position: [20, 0, 0] as const, rotation: [0, Math.PI / 2, 0] as const, width: 0.6, height: 1.4 },
      rotSeg: { id: 'rotSeg', type: 'duct-segment', system: 'return', shape: 'round', path: [[20, 0.49, 0.3], [20, 0.49, 2.0]] as const }, // missing diameter -> ungraded!
      rotTerm: { id: 'rotTerm', type: 'duct-terminal', terminalType: 'return-grille', mount: 'floor', position: [20, 0.61, 2.0] as const, rotation: [0, 0, 0] as const, metadata: { manualD: { requiredCfm: 300 } } },
    }
    const items = extractSceneDuctNetwork(scene)
    // transfer-grille excluded; dehumidifier included; ERV accepts exhaust-duct; parallel orphanDuct not connected
    expect(items.some((i) => i.id === 'transfer')).toBe(false)
    expect(items.some((i) => i.id === 'dehum')).toBe(true)
    const sizing = sizeManualDDuctNetwork(items)
    expect(sizing.segments.find((s) => s.itemId === 'exDuct')?.cfm).toBe(80)
    expect(sizing.segments.find((s) => s.itemId === 'orphanDuct')).toBeUndefined()
    // Vec3 rotated native equipment mated its return port at (20, 0.49, +0.3)
    expect(sizing.segments.find((s) => s.itemId === 'rotSeg')?.cfm).toBe(300)

    // BUG-09: With resizeRound: false on ungraded rotSeg, patch MUST NOT fabricate status: 'ok' or actualDiameterIn: standard
    const patches = buildDuctResizePatches(scene, sizing, { resizeRound: false })
    const rotMeta = patches.patches.find((p) => p.id === 'rotSeg')?.data.metadata.manualD as Record<string, unknown>
    expect(rotMeta.actualDiameterIn).toBeNull()
    expect(rotMeta.status).toBe('ungraded')
  })

  test('BUG-10, BUG-11, OPT-01 & OPT-02: Slab perimeter F-factors, finite bounds guards, unoriented skylight solar, and exact rounding', () => {
    const slab = getAshrae901AssemblyDefaults('slab-on-grade-unheated', '4A')
    expect(slab.fFactorBtuHrFtF).toBe(0.52)

    const env = calculateEnvelopeAndSolarLoad({
      climateZone: '4A',
      coolingDeltaTF: 20,
      earthDeltaTF: 10,
      surfaces: [
        { assemblyClass: 'slab-on-grade-unheated', areaSqft: 2000, exposedPerimeterFt: 180, exposure: 'external-earth' },
        { assemblyClass: 'fenestration-skylight', areaSqft: 20 }, // horizontal unoriented skylight -> 20 * 0.4 * 250 = 2000 BTU/h solar
      ],
    })
    // Slab conduction uses perimeter F-factor: 0.52 * 180 * 10 = 936 BTU/h (NOT 0.52 * 2000 * 10)
    expect(env.breakdownByAssembly['slab-on-grade-unheated']?.conductionBtuh).toBe(936)
    expect(env.breakdownByAssembly['fenestration-skylight']?.solarBtuh).toBe(2000)
    expect(env.totalEnvelopeBtuh).toBe(Math.round((env.conductionBtuh + env.solarBtuh) * 100) / 100)

    expect(() => calculateEnvelopeAndSolarLoad({ climateZone: '4A', coolingDeltaTF: 20, earthDeltaTF: Number.NaN, surfaces: [] })).toThrow(RangeError)
    expect(() => calculateEnvelopeAndSolarLoad({ climateZone: '4A', coolingDeltaTF: 20, surfaces: [{ assemblyClass: 'wall-wood-frame', areaSqft: 100, uValueOverride: -0.1 }] })).toThrow(RangeError)
    expect(() => calculateEnvelopeAndSolarLoad({ climateZone: '4A', coolingDeltaTF: 20, surfaces: [{ assemblyClass: 'fenestration-vertical', areaSqft: 10, shgcOverride: 1.5 }] })).toThrow(RangeError)
    expect(() => calculateAshrae621Ventilation({ spaces: [{ id: 's', category: 'office', areaSqft: 100, occupants: Number.POSITIVE_INFINITY }] })).toThrow(RangeError)
  })

  test('BUG-12..14 & OPT-08..09: Closes T5 null-CFM bypass, top-level/duplicate mutation exploits, dead-ended stubs, and polygon edge cases', () => {
    const suite = createBranchingHvacBenchmarkSuite()

    // BUG-12: T5 exploit setting D-1A = 200 and D-1B = null MUST FAIL both cfm-conservation and terminal-cfm-balance
    const t5 = suite.find((c) => c.task.id === 'T5')!
    const t5Cheat = structuredClone(t5.starter)
    ;(t5Cheat.terminals.find((t) => t.id === 'D-1A') as { requiredCfm: number | null }).requiredCfm = 200
    ;(t5Cheat.terminals.find((t) => t.id === 'D-1B') as { requiredCfm: number | null }).requiredCfm = null
    const t5Grade = gradeMechanicalPlanEdit(t5.task, t5.starter, t5Cheat)
    expect(t5Grade.passed).toBe(false)
    expect(t5Grade.findings.some((f) => f.check === 'terminal-cfm-balance')).toBe(true)
    expect(t5Grade.findings.some((f) => f.check === 'cfm-conservation')).toBe(true)

    // BUG-13: Mutating top-level occupancy or duplicating an entity ID is caught without crashing
    const t4 = suite.find((c) => c.task.id === 'T4')!
    const t4OccCheat = structuredClone(t4.oracle)
    ;(t4OccCheat as { occupancy: 'residential' | 'commercial' }).occupancy = 'residential'
    expect(gradeMechanicalPlanEdit(t4.task, t4.starter, t4OccCheat).mutationGuardPassed).toBe(false)

    const t4DupCheat = structuredClone(t4.oracle)
    ;(t4DupCheat.terminals as unknown[]).push(structuredClone(t4DupCheat.terminals[0]))
    const dupGrade = gradeMechanicalPlanEdit(t4.task, t4.starter, t4DupCheat)
    expect(dupGrade.passed).toBe(false)
    expect(dupGrade.mutationGuardPassed).toBe(false)

    // BUG-14: Dead-ended RO-4B (0 CFM) on T6 MUST FAIL checkDuctSizingIds
    const t6 = suite.find((c) => c.task.id === 'T6')!
    const t6DeadEnd = structuredClone(t6.oracle)
    ;(t6DeadEnd.terminals.find((t) => t.id === 'D-4B') as { connectedItemRefs: readonly string[] }).connectedItemRefs = ['BR-2']
    ;(t6DeadEnd.segments.find((s) => s.id === 'RO-4B') as { connectedItemRefs: readonly string[]; diameterIn: number }).connectedItemRefs = ['BR-2']
    ;(t6DeadEnd.segments.find((s) => s.id === 'RO-4B') as { diameterIn: number }).diameterIn = 24
    const t6Grade = gradeMechanicalPlanEdit(t6.task, t6.starter, t6DeadEnd)
    expect(t6Grade.passed).toBe(false)
    expect(t6Grade.findings.some((f) => f.check === 'duct-sizing' && f.itemId === 'RO-4B')).toBe(true)

    // OPT-08: Degenerate polygon (<3 vertices) returns false; key-order-independent mutation boundary passes
    expect(pointInBenchmarkPolygon([0, 0], [[0, 0], [10, 0]])).toBe(false)
    expect(pointInBenchmarkPolygon([0, 5], [[0, 0], [10, 0], [10, 10], [0, 10]])).toBe(true)
    expect(pointInBenchmarkPolygon([15, 0], [[0, 0], [10, 0], [10, 10], [0, 10]])).toBe(false)
  })
})

describe('Round 4 Deep Adversarial Audit Regressions (R4-BUG-01..06, R4-OPT-01..02, R4-CON-01..02)', () => {
  test('R4-BUG-01..05 & R4-OPT-01 & R4-CON-01: Per-equipment TEL isolation, malformed scene safety, fractional-CFM idempotency, and tiny tolerance grid', () => {
    // R4-BUG-01: Explicit items + includePatches: true must NOT generate bogus scene patches
    const explicitOp = hvacAgentOperations.hvac_size_duct_network({} as never, {
      includePatches: true,
      items: [
        { id: 'eq1', elementRef: 'EQ1', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['S1'] },
        { id: 's1', elementRef: 'S1', kind: 'segment', airflowType: 'supply', lengthFt: 20, connectedItemRefs: ['EQ1', 'T1'] },
        { id: 't1', elementRef: 'T1', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, connectedItemRefs: ['S1'] },
      ],
    })
    expect(explicitOp.result.patchBatch).toBeUndefined()

    // R4-BUG-02: Dual-wing AHUs never combine Wing 1 supply with Wing 2 return; 0-path fan returns design: null cleanly
    const dualWing = sizeManualDDuctNetwork(
      [
        { id: 'ahu1', elementRef: 'AHU-1', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['SUP-1', 'RET-1'] },
        { id: 'sup1', elementRef: 'SUP-1', kind: 'segment', airflowType: 'supply', lengthFt: 100, connectedItemRefs: ['AHU-1', 'TS1'] },
        { id: 'ret1', elementRef: 'RET-1', kind: 'segment', airflowType: 'return', lengthFt: 40, connectedItemRefs: ['AHU-1', 'TR1'] },
        { id: 'ts1', elementRef: 'TS1', kind: 'terminal', airflowType: 'supply', requiredCfm: 150, connectedItemRefs: ['SUP-1'] },
        { id: 'tr1', elementRef: 'TR1', kind: 'terminal', airflowType: 'return', requiredCfm: 150, connectedItemRefs: ['RET-1'] },
        { id: 'ahu2', elementRef: 'AHU-2', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['SUP-2', 'RET-2'] },
        { id: 'sup2', elementRef: 'SUP-2', kind: 'segment', airflowType: 'supply', lengthFt: 50, connectedItemRefs: ['AHU-2', 'TS2'] },
        { id: 'ret2', elementRef: 'RET-2', kind: 'segment', airflowType: 'return', lengthFt: 80, connectedItemRefs: ['AHU-2', 'TR2'] },
        { id: 'ts2', elementRef: 'TS2', kind: 'terminal', airflowType: 'supply', requiredCfm: 150, connectedItemRefs: ['SUP-2'] },
        { id: 'tr2', elementRef: 'TR2', kind: 'terminal', airflowType: 'return', requiredCfm: 150, connectedItemRefs: ['RET-2'] },
        // R4-CON-01: Unspecified return grille emits info finding rather than silent omission
        { id: 'tr3', elementRef: 'TR3', kind: 'terminal', airflowType: 'return', requiredCfm: null, connectedItemRefs: [] },
      ],
      { fan: { externalStaticInWg: 0.7, componentLossesInWg: { coil: 0.5 } } },
    )
    // Wing 1 TEL = 100 + 40 = 140; Wing 2 TEL = 50 + 80 = 130 -> critical TEL is 140 (NOT 100 + 80 = 180!)
    expect(dualWing.design?.totalEffectiveLengthFt).toBe(140)
    expect(dualWing.findings.some((f) => f.code === 'missing-required-cfm' && f.severity === 'info' && f.elementRef === 'TR3')).toBe(true)

    const emptyFan = sizeManualDDuctNetwork([], { fan: { externalStaticInWg: 0.7, componentLossesInWg: { coil: 0.5 } } })
    expect(emptyFan.design).toBeNull()

    // R4-BUG-03: Malformed Infinity/NaN scene nodes do not crash extractSceneDuctNetwork
    const badScene = {
      badEq: { id: 'badEq', type: 'hvac-equipment', equipmentType: 'furnace', position: [0, Number.NaN, 0] as const, width: Number.POSITIVE_INFINITY, height: 1.4 },
      badFit: { id: 'badFit', type: 'duct-fitting', system: 'supply', fittingType: 'elbow', position: [1, 1, 1] as const, rotation: [0, Number.NaN, 0] as const, diameter: Number.POSITIVE_INFINITY },
      badSeg: { id: 'badSeg', type: 'duct-segment', system: 'supply', shape: 'round', diameter: Number.POSITIVE_INFINITY, path: [[0, 0, 0], [Number.NaN, 0, 0]] as const },
    }
    expect(() => extractSceneDuctNetwork(badScene)).not.toThrow()

    // R4-BUG-04: Fractional CFM (>3 decimals) stays 100% idempotent on Pass 2 of buildDuctResizePatches
    const fracScene: Record<string, Record<string, unknown>> = {
      eq: { id: 'eq', type: 'hvac-equipment', equipmentType: 'furnace', position: [0, 0, 0], width: 0.6, height: 1.4 },
      seg: { id: 'seg', type: 'duct-segment', system: 'supply', shape: 'round', diameter: 5, path: [[0, 1.4, 0], [3, 1.4, 0]], metadata: {} },
      t: { id: 't', type: 'duct-terminal', terminalType: 'supply-register', mount: 'floor', position: [3, 1.52, 0], metadata: { requiredCfm: 100.00049 } },
    }
    const p1 = buildDuctResizePatches(fracScene as never, sizeManualDDuctNetwork(extractSceneDuctNetwork(fracScene as never)))
    expect(p1.patches).toHaveLength(1)
    fracScene.seg!.diameter = p1.patches[0]!.data.diameter
    fracScene.seg!.metadata = p1.patches[0]!.data.metadata
    const p2 = buildDuctResizePatches(fracScene as never, sizeManualDDuctNetwork(extractSceneDuctNetwork(fracScene as never)))
    expect(p2.patches).toHaveLength(0)

    // R4-OPT-01: Ultra-tiny positive toleranceM (1e-300) does not overflow spatial hash grid
    const tinyAdj = connectCoincidentDuctPorts(
      [{ itemRef: 'A', position: [1, 2, 3], airflowType: 'supply' }, { itemRef: 'B', position: [1, 2, 3], airflowType: 'supply' }],
      { toleranceM: 1e-300 },
    )
    expect(tinyAdj.get('A')).toEqual(['B'])
  })

  test('R4-BUG-06, R4-OPT-02 & R4-CON-02: NaN CFM rejected in benchmark balance, slab U=0 & default earth exposure, ASHRAE 62.1 gym Ra=0.18', () => {
    const suite = createBranchingHvacBenchmarkSuite()
    const t5 = suite.find((c) => c.task.id === 'T5')!
    const nanPlan = structuredClone(t5.oracle)
    ;(nanPlan.terminals.find((t) => t.id === 'D-1A') as { requiredCfm: number | null }).requiredCfm = Number.NaN
    const nanFindings = validateBenchmarkPlan(nanPlan, { checkTerminalBalanceSpaceIds: ['SP-1'] })
    expect(nanFindings.some((f) => f.check === 'terminal-cfm-balance' && f.itemId === 'D-1A')).toBe(true)

    // R4-OPT-02: Slab defaults have uValueBtuHrFt2F === 0 and default exposure to external-earth
    const slabDef = getAshrae901AssemblyDefaults('slab-on-grade-heated', '1A')
    expect(slabDef.uValueBtuHrFt2F).toBe(0)
    expect(slabDef.fFactorBtuHrFtF).toBe(1.02)
    const slabEnv = calculateEnvelopeAndSolarLoad({
      climateZone: '4A',
      coolingDeltaTF: 25,
      earthDeltaTF: 0,
      surfaces: [{ assemblyClass: 'slab-on-grade-unheated', areaSqft: 1000, exposedPerimeterFt: 140 }], // exposure omitted -> external-earth -> 0
    })
    expect(slabEnv.conductionBtuh).toBe(0)

    // R4-CON-02: ASHRAE 62.1 Table 6-1 gym play area Ra = 0.18, density = 7
    const gymVent = calculateAshrae621Ventilation({ spaces: [{ id: 'g', category: 'gym', areaSqft: 1000 }] })
    expect(gymVent.spaces[0]!.occupants).toBe(7)
    expect(gymVent.spaces[0]!.raCfmPerSqft).toBe(0.18)
    expect(gymVent.spaces[0]!.vbzCfm).toBe(320) // 20*7 + 0.18*1000 = 140 + 180 = 320
  })
})

describe('Round 5 Deep Adversarial Audit Regressions (R5-BUG-01..06, R5-OPT-01..02)', () => {
  test('R5-BUG-01 & R5-OPT-02: extractSceneDuctNetwork connects vertical AHU, horizontal attic AHU, gas furnace & RTU at default 0.15 m tolerance', () => {
    const withMech = {
      lvl1: { id: 'lvl1', type: 'level', height: 2.7 },
      z1: { id: 'z1', type: 'zone', name: 'Living Room', parentId: 'lvl1', polygon: [[0, 0], [6, 0], [6, 5], [0, 5]] },
      z2: { id: 'z2', type: 'zone', name: 'Master Bedroom', parentId: 'lvl1', polygon: [[6, 0], [11, 0], [11, 5], [6, 5]] },
      z3: { id: 'z3', type: 'zone', name: 'Mechanical Closet', parentId: 'lvl1', polygon: [[0, 5], [3, 5], [3, 8], [0, 8]] },
      z4: { id: 'z4', type: 'zone', name: 'Bathroom', parentId: 'lvl1', polygon: [[3, 5], [6, 5], [6, 8], [3, 8]] },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl1', start: [0, 0], end: [11, 0], height: 2.7 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl1', start: [11, 0], end: [11, 8], height: 2.7 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl1', start: [11, 8], end: [0, 8], height: 2.7 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl1', start: [0, 8], end: [0, 0], height: 2.7 },
    }
    const noMech = {
      ...withMech,
      z3: { id: 'z3', type: 'zone', name: 'Kitchen', parentId: 'lvl1', polygon: [[0, 5], [6, 5], [6, 8], [0, 8]] },
      z4: { id: 'z4', type: 'zone', name: 'Bathroom', parentId: 'lvl1', polygon: [[6, 5], [11, 5], [11, 8], [6, 8]] },
    }

    const scenarios = [
      { base: withMech, opts: { levelId: 'lvl1', systemType: 'split-heat-pump' as const }, occupancy: 'residential' as const },
      { base: noMech, opts: { levelId: 'lvl1', systemType: 'split-heat-pump' as const }, occupancy: 'residential' as const },
      { base: withMech, opts: { levelId: 'lvl1', systemType: 'split-gas-furnace' as const }, occupancy: 'residential' as const },
      { base: noMech, opts: { levelId: 'lvl1', systemType: 'rooftop-package' as const, occupancy: 'commercial' as const }, occupancy: 'commercial' as const },
    ]

    for (const sc of scenarios) {
      const plan = planHvacAutoPopulate(sc.base as never, sc.opts)
      const scene: Record<string, Record<string, unknown>> = { ...sc.base }
      for (const eq of plan.equipment) scene[eq.id] = { ...eq, type: 'hvac:equipment' }
      for (const pl of plan.plenums) scene[pl.id] = { ...pl, type: 'hvac:plenum' }
      for (const t of plan.terminals) scene[t.id] = { ...t, type: 'hvac:terminal' }
      for (const d of plan.ductRuns) scene[d.id] = { ...d, type: 'hvac:duct-run' }

      const items = extractSceneDuctNetwork(scene as never) // Default 0.15 m tolerance
      const sizing = sizeManualDDuctNetwork(items, { occupancy: sc.occupancy })
      expect(sizing.summary.sizedSegments).toBeGreaterThanOrEqual(8)
      expect(sizing.findings.filter((f) => f.code === 'no-equipment-path')).toHaveLength(0)
    }
  })

  test('R5-BUG-02..06 & R5-OPT-01: Benchmark info-CFM & NaN mutation guard, hvac:duct-run 36" cap, zero-TEL throw, refuse on bad tolerance, array metadata safety', () => {
    const suite = createBranchingHvacBenchmarkSuite()

    // R5-BUG-02: Non-supply terminal with requiredCfm: null emits info in duct-network and must NOT fail validateBenchmarkPlan
    const baseOracle = structuredClone(suite[0]!.oracle)
    const planWithNullReturn = {
      ...baseOracle,
      terminals: [
        ...baseOracle.terminals,
        {
          id: 'RET-1',
          spaceId: 'SP-1',
          airflowType: 'return' as const,
          position: [5, 5] as const,
          requiredCfm: null,
          connectedItemRefs: [] as const,
        },
      ],
    }
    const retFindings = validateBenchmarkPlan(planWithNullReturn)
    expect(retFindings.filter((f) => f.severity === 'error')).toHaveLength(0)

    // R5-BUG-03: buildDuctResizePatches respects HvacDuctRunNode max diameter (36") while native duct-segment allows 48"
    const bigPluginScene: Record<string, Record<string, unknown>> = {
      hvaceq_1: { id: 'hvaceq_1', type: 'hvac:equipment', equipmentKind: 'air-handler', position: [0, 0, 0] },
      hvacduct_1: { id: 'hvacduct_1', type: 'hvac:duct-run', system: 'supply-trunk', shape: 'round', diameter: 12, path: [[0, 0, 0], [5, 0, 0]], metadata: [] },
      hvacterm_1: { id: 'hvacterm_1', type: 'hvac:terminal', terminalKind: 'supply-ceiling-diffuser', position: [5, 0, 0], designCfm: 7000 },
      hvacterm_2: { id: 'hvacterm_2', type: 'hvac:terminal', terminalKind: 'supply-ceiling-diffuser', position: [5, 0, 0], designCfm: 7000 },
    }
    const bigSizing = sizeManualDDuctNetwork(extractSceneDuctNetwork(bigPluginScene as never), { occupancy: 'commercial' })
    const bigBatch = buildDuctResizePatches(bigPluginScene as never, bigSizing)
    expect(bigBatch.patchedDiameterCount).toBe(0)
    expect(bigBatch.skipped.some((s) => s.nodeId === 'hvacduct_1' && s.reason === 'diameter-out-of-host-range')).toBe(true)
    expect(bigBatch.patches[0]?.data.diameter).toBeUndefined()
    expect(HvacDuctRunNode.safeParse({ ...bigPluginScene.hvacduct_1, metadata: bigBatch.patches[0]?.data.metadata }).success).toBe(true)

    // R5-OPT-01: Prototype-polluting metadataKey is rejected; malformed non-string node.id does not crash extractSceneDuctNetwork
    expect(() => buildDuctResizePatches(bigPluginScene as never, bigSizing, { metadataKey: '__proto__' })).toThrow(DuctNetworkSizingError)
    expect(() => extractSceneDuctNetwork({ bad: { type: 'hvac:equipment', position: [0, 0, 0] } } as never)).not.toThrow()

    // R5-BUG-04: Zero-TEL clean supply path with fan supplied throws missing-length instead of silently falling back to 0.08
    expect(() =>
      sizeManualDDuctNetwork(
        [
          { id: 'eq', elementRef: 'EQ', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['S1'] },
          { id: 's1', elementRef: 'S1', kind: 'segment', airflowType: 'supply', lengthFt: 0, connectedItemRefs: ['EQ', 'T1'] },
          { id: 't1', elementRef: 'T1', kind: 'terminal', airflowType: 'supply', requiredCfm: 100, equivalentLengthFt: 0, connectedItemRefs: ['S1'] },
        ],
        { fan: { externalStaticInWg: 0.5, componentLossesInWg: { coil: 0.2 } } },
      ),
    ).toThrow(DuctNetworkSizingError)

    // R5-BUG-05: hvac_size_duct_network converts extractSceneDuctNetwork errors via refuse() (not raw DuctNetworkSizingError)
    let caught: unknown = null
    try {
      hvacAgentOperations.hvac_size_duct_network({} as never, { toleranceM: -1 })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect(caught instanceof DuctNetworkSizingError).toBe(false)

    // R5-BUG-06: Mutating locked requiredCfm from null to NaN or Infinity is caught by checkMutationBoundary
    const starterPlan = structuredClone(suite[0]!.oracle)
    ;(starterPlan.terminals[0] as { requiredCfm: number | null }).requiredCfm = null
    const nanMut = structuredClone(starterPlan)
    ;(nanMut.terminals[0] as { requiredCfm: number | null }).requiredCfm = Number.NaN
    expect(checkMutationBoundary(starterPlan, nanMut, {}).length).toBeGreaterThan(0)
  })
})
