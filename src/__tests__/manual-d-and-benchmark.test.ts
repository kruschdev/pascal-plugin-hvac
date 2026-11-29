import { describe, expect, test } from 'bun:test'
import { hvacAgentOperations } from '../agent-operations'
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
  extractSceneDuctNetwork,
  flatOvalEquivalentDiameterIn,
  getAshrae901AssemblyDefaults,
  gradeMechanicalPlanEdit,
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
        { id: 'eq', elementRef: 'EQ', kind: 'equipment', airflowType: 'unknown', connectedItemRefs: ['SHARED'] },
        { id: 'shared', elementRef: 'SHARED', kind: 'segment', airflowType: 'unknown', lengthFt: 300, connectedItemRefs: ['EQ', 'S1', 'R1', 'GHOST'] },
        { id: 's1', elementRef: 'S1', kind: 'terminal', airflowType: 'supply', requiredCfm: 120, connectedItemRefs: ['SHARED'] },
        { id: 'r1', elementRef: 'R1', kind: 'terminal', airflowType: 'return', requiredCfm: 120, connectedItemRefs: ['SHARED'] },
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
      toleranceM: 1.5,
    })
    expect(liveSizing.result.source).toBe('scene')
    expect(liveSizing.result.summary.sizedSegments).toBeGreaterThanOrEqual(1)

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
    const sneakyCandidate = JSON.parse(JSON.stringify(t4.oracle)) as typeof t4.oracle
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
    const patchedScene: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(nativeScene))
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
