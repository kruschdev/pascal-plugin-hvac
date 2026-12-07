import { describe, expect, test } from 'bun:test'
import {
  type FramingMemberObstacle,
  type FramingSegmentObstacle,
  type SceneNodeLike,
  auditDuctFramingClashes,
  auditSceneHvac,
  buildSceneLevelElevationMap,
  computeDuctFramingClearances,
  extractHvacFramingContext,
  extractHvacObstacles,
  extractVaultedCeilingVolumes,
  extractWallSegments,
  inferLevelCeilingJoistGrid,
  planHvacAutoPopulate,
  routeCondensateDrain,
  routeHvacDuctRun,
  snapRiserToJoistBay,
} from '../imc'

describe('Priority #3 Obstacle-Aware Duct Routing & Structural/Bones Framing Clearances', () => {
  test('extractHvacObstacles captures Structural (#1), Plumbing (#2), and NEC 110.26(E) panels (minY = 0)', () => {
    const nodes: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', height: 2.7 },
      col_1: {
        id: 'col_1',
        type: 'structural:column',
        name: 'Steel Column C1',
        parentId: 'level_0',
        position: [3, 0, 0],
        widthIn: 8,
        depthIn: 8,
        heightM: 3.0,
      },
      plumb_stack: {
        id: 'plumb_stack',
        type: 'plumbing:pipe-run',
        name: '3" Main DWV Stack',
        parentId: 'level_0',
        system: 'dwv-drain',
        nominalSize: '3"',
        path: [
          [5, 0, 0],
          [5, 3.2, 0],
        ],
      },
      panel_1: {
        id: 'panel_1',
        type: 'electrical:panel',
        name: 'MDP-1',
        parentId: 'level_0',
        position: [2, 1.5, 0],
        width: 0.42,
        depth: 0.16,
        height: 0.92,
      },
    }

    const obs = extractHvacObstacles(nodes, 'level_0')
    expect(obs.some((o) => o.category === 'structural' && o.id === 'col_1')).toBe(true)
    expect(obs.some((o) => o.category === 'plumbing' && o.id.startsWith('plumb_stack'))).toBe(true)
    const panelObs = obs.find((o) => o.category === 'electrical-dedicated-space' && o.id === 'panel_1')!
    expect(panelObs).toBeDefined()
    expect(panelObs.box.minY).toBe(0)
    expect(panelObs.box.maxY).toBeGreaterThanOrEqual(3.75)

    // Route an attic supply trunk straight across all three obstacles -> detours cleanly with 0 clashes
    const routed = routeHvacDuctRun({
      from: [0, 1.8, 0],
      to: [7, 2.6, 0],
      plenumY: 2.95,
      ductHalfSpanM: 0.18,
      allowDiagonalBranch: false,
      obstacles: obs,
    })
    expect(routed.detoured).toBe(true)
    expect(routed.clashes.length).toBe(0)
    expect(routed.lengthFt).toBeGreaterThan(20)
  })

  test('routeCondensateDrain maintains continuous downward gravity slope (>= 1/8"/ft) per IMC 307.2', () => {
    const res = routeCondensateDrain({
      from: [1.0, 0.95, 1.0],
      to: [6.0, 0.05, 1.4],
    })
    expect(res.path.length).toBeGreaterThanOrEqual(2)
    expect(res.slopeInPerFt).toBeGreaterThanOrEqual(0.125)
    for (let i = 1; i < res.path.length; i++) {
      expect(res.path[i]![1]).toBeLessThanOrEqual(res.path[i - 1]![1] + 1e-4)
    }
  })

  test('extractHvacFramingContext prefers structural:assembly over bones:framing and detects wall/soffit clearances', () => {
    const nodes: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', height: 2.7 },
      struct_1: {
        id: 'struct_1',
        type: 'structural:assembly',
        parentId: 'level_0',
        studSpacingIn: 16,
        floorSystem: 'dimensional',
        joistDepthIn: 9.25,
        wallOverrides: {
          w_bearing: { construction: 'framed', studSpacingIn: 16, isLoadBearing: true },
        },
      },
      bones_1: {
        id: 'bones_1',
        type: 'bones:framing',
        parentId: 'level_0',
        studSpacingIn: 24,
      },
      w_bearing: {
        id: 'w_bearing',
        type: 'wall',
        parentId: 'level_0',
        start: [4, 0],
        end: [4, 6],
        height: 2.7,
        thickness: 0.14,
      },
    }

    const ctx = extractHvacFramingContext(nodes, 'level_0')
    expect(ctx.framingPresent).toBe(true)
    expect(ctx.source).toBe('structural')
    expect(ctx.studSpacingIn).toBe(16)
    expect(ctx.wallRules.get('w_bearing')?.isLoadBearing).toBe(true)

    const walls = extractWallSegments(nodes, 'level_0')
    // 18"x8" rectangular trunk piercing load-bearing 16" OC wall -> flags header required + non-compliant without box header
    const wallClearances = computeDuctFramingClearances({
      ductRunId: 'duct_trunk_1',
      path: [
        [2, 2.2, 3],
        [6, 2.2, 3],
      ],
      shape: 'rectangular',
      widthIn: 18,
      heightIn: 8,
      diameterIn: 12,
      walls,
      framingContext: ctx,
    })
    expect(wallClearances.length).toBeGreaterThanOrEqual(1)
    expect(wallClearances[0]!.needsSoffitOrChase).toBe(true)
    expect(wallClearances[0]!.codeCompliant).toBe(false)
    expect(wallClearances[0]!.codeRef).toContain('Header Required')

    // Under-joist 16"x8" trunk below 9.25" dimensional floor joists -> flags dropped-soffit chase
    const soffitClearances = computeDuctFramingClearances({
      ductRunId: 'duct_crawl_1',
      path: [
        [1, -0.26, 2],
        [3.5, -0.26, 2],
      ],
      shape: 'rectangular',
      widthIn: 16,
      heightIn: 8,
      diameterIn: 12,
      walls,
      framingContext: ctx,
    })
    expect(soffitClearances.some((c) => c.memberKind === 'dropped-soffit')).toBe(true)
  })

  test('3D framing-clash auditor, 16" OC joist-bay snapping, eave rafter clearance & vaulted ceiling keep-out', () => {
    const nodes: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', elevation: 0, height: 2.743 },
      roof_west: {
        id: 'roof_west',
        type: 'roof-segment',
        parentId: 'lvl_1',
        roofType: 'gable',
        position: [-4, 2.743, 0],
        rotation: 0,
        width: 8,
        depth: 8,
        pitch: 30,
        overhang: 0.3,
      } as any,
      roof_vault: {
        id: 'roof_vault',
        type: 'roof-segment',
        parentId: 'lvl_1',
        roofType: 'gable',
        position: [3, 2.743, 0],
        rotation: Math.PI / 2,
        width: 8,
        depth: 6,
        pitch: 30,
        overhang: 0.3,
      } as any,
      z_hall: {
        id: 'z_hall',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'West Hallway',
        polygon: [
          [-5, -2],
          [-1, -2],
          [-1, 2],
          [-5, 2],
        ],
      } as any,
      z_bed: {
        id: 'z_bed',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Primary Bedroom',
        polygon: [
          [-8, -4],
          [-5, -4],
          [-5, 4],
          [-8, 4],
        ],
      } as any,
      z_great: {
        id: 'z_great',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Great Room',
        polygon: [
          [0, -4],
          [6, -4],
          [6, 4],
          [0, 4],
        ],
      } as any,
      ceil_great: {
        id: 'ceil_great',
        type: 'ceiling',
        parentId: 'lvl_1',
        height: 2.743,
        polygon: [
          [0, -4],
          [6, -4],
          [6, 4],
          [0, 4],
        ],
        metadata: {
          vaulted: true,
          ridgeAxis: 'z',
          ridgeCenterCoord: 3,
          spanMin: 0,
          spanMax: 6,
          runMin: -4,
          runMax: 4,
          interiorSpringlineM: 2.743,
          peakHeightM: 4.4,
          flatStripWidthM: 0.9,
        },
      } as any,
    }

    // 1. Vault extraction & 16" OC joist-bay snapping
    const vaults = extractVaultedCeilingVolumes(nodes, 'lvl_1')
    expect(vaults.length).toBe(1)
    expect(vaults[0]!.peakHeightM).toBeCloseTo(4.4, 2)

    const grid = inferLevelCeilingJoistGrid(nodes, 'lvl_1')
    expect(grid).not.toBeNull()
    expect(grid!.spacingM).toBeCloseTo(0.4064, 3)
    // Exact joist line (-8 + 0.08 + 2*0.4064 = -7.1072) snaps cleanly inside a clear 16" OC joist bay!
    const snapped = snapRiserToJoistBay([-7.107, 0.5], 0.28, grid)
    expect(snapped.shiftedM).toBeGreaterThan(0.05)
    expect(snapped.fitsInBay).toBe(true)

    // 2. 3D OBB + radial clash auditor catches both segment (rafter/joist) and box (wall-stud) collisions
    const obstacles: FramingSegmentObstacle[] = [
      {
        id: 'rafter_1',
        role: 'common-rafter',
        nominalSize: '2x8',
        start: [-4, 3.1, -3],
        end: [-4, 3.1, 3],
        widthM: 0.038,
        depthM: 0.184,
      },
      {
        id: 'stud_box_1',
        role: 'wall-stud',
        geomKind: 'box',
        nominalSize: '2x6',
        center: [-2, 1.35, 0],
        size: [0.038, 2.6, 0.14],
        rotY: 0,
      },
    ]
    const badDuct: SceneNodeLike = {
      id: 'd_clash',
      type: 'hvac:duct-run',
      name: 'Clashing Branch',
      shape: 'round',
      diameter: 8,
      insulationR: 8,
      path: [
        [-6, 3.1, 0],
        [-2, 3.1, 0],
        [-2, 1.2, 0],
      ],
    } as any
    const clashes = auditDuctFramingClashes([badDuct], obstacles)
    expect(clashes.some((c) => c.framingMemberId === 'rafter_1')).toBe(true)
    expect(clashes.some((c) => c.framingMemberId === 'stud_box_1')).toBe(true)

    const auditWithFraming = auditSceneHvac(
      { ...nodes, d_clash: badDuct },
      { climateZone: '4A', framingObstacles: obstacles },
    )
    expect(auditWithFraming.findings.some((f) => f.codeRef.includes('IMC 603.1'))).toBe(true)

    // 3. Auto-populate places Central Return in flat West Hallway (never vaulted Great Room!)
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '4A',
      systemType: 'split-heat-pump',
    })
    const returnGrille = plan.terminals.find((n) => n.terminalKind === 'return-grille')
    expect(returnGrille).toBeDefined()
    expect(returnGrille!.position[0]).toBeLessThan(0) // strictly in flat West Hallway, outside [0..6] vaulted Great Room!
  })

  test('exact capsule-vs-OBB distance catches Z-major box & deep LVL beam clashes, honors upHint/collinear/NaN guards, and accumulates explicit multi-story elevations', () => {
    const obstacles: FramingMemberObstacle[] = [
      {
        id: 'plate_z',
        role: 'wall-top-plate',
        geomKind: 'box',
        center: [0, 2.7, 0],
        size: [0.14, 0.038, 4.0],
        rotY: 0,
      },
      {
        id: 'deep_lvl_beam',
        role: 'ridge-beam',
        geomKind: 'segment',
        start: [-3, 3.0, 0],
        end: [3, 3.0, 0],
        widthM: 0.09,
        depthM: 0.6, // spans Y = [2.70, 3.30]
        upHint: [0, 1, 0],
      },
      {
        id: 'collinear_uphint_beam',
        role: 'collar-tie',
        geomKind: 'segment',
        start: [0, 3.5, 0],
        end: [2.4, 3.5, 1.8],
        widthM: 0.045,
        depthM: 0.184,
        upHint: [0.8, 0, 0.6], // collinear with tangent -> must fall back cleanly without NaN/skew!
      },
      {
        id: 'nan_corrupt_obs',
        role: 'stud',
        geomKind: 'box',
        center: [Number.NaN, 1.2, 0],
        size: [0.038, 2.4, 0.14],
      },
    ]

    const zPlateRoundDuct: SceneNodeLike = {
      id: 'd_zplate',
      type: 'hvac:duct-run',
      shape: 'round',
      diameter: 8,
      insulationR: 0,
      path: [
        [-1, 2.7, 1.5],
        [1, 2.7, 1.5],
      ],
    } as any

    const deepBeamRoundDuct: SceneNodeLike = {
      id: 'd_deep_beam',
      type: 'hvac:duct-run',
      shape: 'round',
      diameter: 6,
      insulationR: 0,
      path: [
        [0, 2.72, -1],
        [0, 2.72, 1],
      ],
    } as any

    const clearCornerRoundDuct: SceneNodeLike = {
      id: 'd_clear_corner',
      type: 'hvac:duct-run',
      shape: 'round',
      diameter: 6, // R = 0.0762m
      insulationR: 0,
      path: [
        // Passes diagonally outside deep_lvl_beam corner (z = 0.045 + 0.06, y = 2.70 - 0.06): Euclidean dist = hypot(0.06, 0.06) = 0.0849m > 0.0762m!
        [-2.8, 2.64, 0.105],
        [-2.0, 2.64, 0.105],
      ],
    } as any

    const clashes = auditDuctFramingClashes([zPlateRoundDuct, deepBeamRoundDuct, clearCornerRoundDuct], obstacles)
    const plateClash = clashes.find((c) => c.ductRunId === 'd_zplate' && c.framingMemberId === 'plate_z')
    expect(plateClash).toBeDefined()
    expect(plateClash!.overlapM).toBeGreaterThan(0.11)
    expect(plateClash!.position[2]).toBeCloseTo(1.5, 2)

    const beamClash = clashes.find((c) => c.ductRunId === 'd_deep_beam' && c.framingMemberId === 'deep_lvl_beam')
    expect(beamClash).toBeDefined()
    expect(beamClash!.overlapM).toBeGreaterThan(0.08)

    expect(clashes.some((c) => c.ductRunId === 'd_clear_corner')).toBe(false)

    // Multi-story explicit elevation + missing level index insertion-order preservation
    const elevMap = buildSceneLevelElevationMap({
      b1: { id: 'b1', type: 'building', position: [0, 0, 0], children: ['l_base', 'l_upper'] } as any,
      l_base: { id: 'l_base', type: 'level', parentId: 'b1', elevation: 0.5, height: 3.0 } as any,
      l_upper: { id: 'l_upper', type: 'level', parentId: 'b1', height: 2.8 } as any,
    })
    expect(elevMap.get('l_base')).toBeCloseTo(0.5, 4)
    expect(elevMap.get('l_upper')).toBeCloseTo(3.5, 4)
  })
})
