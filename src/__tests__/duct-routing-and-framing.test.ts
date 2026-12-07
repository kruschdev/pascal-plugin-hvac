import { describe, expect, test } from 'bun:test'
import {
  type FramingMemberObstacle,
  type FramingSegmentObstacle,
  type SceneNodeLike,
  auditDuctFramingClashes,
  auditSceneHvac,
  buildAtticRoofEnvelope,
  buildSceneLevelElevationMap,
  computeDuctFramingClearances,
  createHvacLegalCavityContext,
  extractHvacFramingContext,
  extractHvacObstacles,
  extractVaultedCeilingVolumes,
  extractWallSegments,
  inferLevelCeilingJoistGrid,
  pathClearOfCeilingJoists,
  pathClearOfOpenRoomHang,
  pathClearOfRoof,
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

  test('pure mathematical framing-clash-free routing: ceiling-joist decks, eave overhang rafters, x-shed roofs, submerged sub-gable ridges, vaulted sidewall containment & NEC 110.26 spaces', () => {
    const nodes: Record<string, SceneNodeLike> = {
      bldg_1: { id: 'bldg_1', type: 'building', name: 'Multi-Gable Test Home' } as any,
      lvl_1: { id: 'lvl_1', type: 'level', parentId: 'bldg_1', level: 0, height: 2.74 } as any,
      // Stepped L-wing walls: Main Wing X in [0..9], Z in [-5.5..6]; North Sub-Gable Wing X in [2.3..8.5], Z in [-11.5..-5.5]
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl_1', start: [0, 6], end: [9, 6], height: 2.74, thickness: 0.15 } as any,
      w_e_main: { id: 'w_e_main', type: 'wall', parentId: 'lvl_1', start: [9, 6], end: [9, -5.5], height: 2.74, thickness: 0.15 } as any,
      w_step_e: { id: 'w_step_e', type: 'wall', parentId: 'lvl_1', start: [9, -5.5], end: [8.5, -5.5], height: 2.74, thickness: 0.15 } as any,
      w_e_north: { id: 'w_e_north', type: 'wall', parentId: 'lvl_1', start: [8.5, -5.5], end: [8.5, -11.5], height: 2.74, thickness: 0.15 } as any,
      w_n: { id: 'w_n', type: 'wall', parentId: 'lvl_1', start: [8.5, -11.5], end: [2.3, -11.5], height: 2.74, thickness: 0.15 } as any,
      w_w_north: { id: 'w_w_north', type: 'wall', parentId: 'lvl_1', start: [2.3, -11.5], end: [2.3, -5.5], height: 2.74, thickness: 0.15 } as any,
      w_step_w: { id: 'w_step_w', type: 'wall', parentId: 'lvl_1', start: [2.3, -5.5], end: [0, -5.5], height: 2.74, thickness: 0.15 } as any,
      w_w_main: { id: 'w_w_main', type: 'wall', parentId: 'lvl_1', start: [0, -5.5], end: [0, 6], height: 2.74, thickness: 0.15 } as any,
      w_int_vault: { id: 'w_int_vault', type: 'wall', parentId: 'lvl_1', start: [4.5, -5.5], end: [4.5, 6], height: 2.74, thickness: 0.12 } as any,
      roof_grp: { id: 'roof_grp', type: 'roof', parentId: 'lvl_1', position: [0, 0, 0], rotation: 0 } as any,
      rseg_main: {
        id: 'rseg_main',
        type: 'roof-segment',
        parentId: 'roof_grp',
        roofType: 'gable',
        position: [4.5, 2.74, 0.25],
        rotation: Math.PI / 2,
        width: 11.5,
        depth: 9.0,
        pitch: 22,
        overhang: 0.55,
      } as any,
      // Lower 16-deg sub-gable tucking 0.20m into rseg_main (Z = -5.30 > -5.50) with submerged 2x10 ridge board!
      rseg_sub: {
        id: 'rseg_sub',
        type: 'roof-segment',
        parentId: 'roof_grp',
        roofType: 'gable',
        position: [5.4, 2.74, -8.4],
        rotation: Math.PI / 2,
        width: 6.2,
        depth: 6.2,
        pitch: 16,
        overhang: 0.45,
      } as any,
      // Unvented single-slope x-shed porch/wing roof (`actualRoofStyle: 'shed'`)
      rseg_xshed: {
        id: 'rseg_xshed',
        type: 'roof-segment',
        parentId: 'roof_grp',
        roofType: 'gable',
        actualRoofStyle: 'shed',
        position: [1.15, 2.74, -7.0],
        rotation: 0,
        width: 2.3,
        depth: 3.0,
        pitch: 14,
        roofHeight: 0.55,
        overhang: 0.35,
      } as any,
      z_hall: {
        id: 'z_hall',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Central Hallway',
        polygon: [
          [2.3, -5.5],
          [4.5, -5.5],
          [4.5, 1.0],
          [2.3, 1.0],
        ],
      } as any,
      z_bed1: {
        id: 'z_bed1',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'West Bedroom',
        polygon: [
          [0, -5.5],
          [2.3, -5.5],
          [2.3, 6.0],
          [0, 6.0],
        ],
      } as any,
      z_north_bed: {
        id: 'z_north_bed',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'North Suite',
        polygon: [
          [2.3, -11.5],
          [8.5, -11.5],
          [8.5, -5.5],
          [2.3, -5.5],
        ],
      } as any,
      z_vault_great: {
        id: 'z_vault_great',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Vaulted Family Room',
        polygon: [
          [4.5, -2.0],
          [9.0, -2.0],
          [9.0, 6.0],
          [4.5, 6.0],
        ],
      } as any,
      z_kit: {
        id: 'z_kit',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Kitchen',
        polygon: [
          [4.5, -5.5],
          [9.0, -5.5],
          [9.0, -2.0],
          [4.5, -2.0],
        ],
      } as any,
      ceil_vault: {
        id: 'ceil_vault',
        type: 'ceiling',
        parentId: 'lvl_1',
        height: 2.74,
        vaulted: true,
        polygon: [
          [4.5, -2.0],
          [9.0, -2.0],
          [9.0, 6.0],
          [4.5, 6.0],
        ],
        metadata: {
          vaulted: true,
          ridgeAxis: 'z',
          ridgeCenterCoord: 6.75,
          spanMin: 4.5,
          spanMax: 9.0,
          runMin: -2.0,
          runMax: 6.0,
          interiorSpringlineM: 2.74,
          peakHeightM: 4.35,
          flatStripWidthM: 0.6,
        },
      } as any,
      panel_ext: {
        id: 'panel_ext',
        type: 'electrical:panel',
        parentId: 'lvl_1',
        name: '200A Exterior CSED',
        position: [8.5, 1.45, -8.5],
        rotation: Math.PI / 2,
      } as any,
    }

    const env = buildAtticRoofEnvelope(nodes, 'lvl_1', { minX: 0, maxX: 9.0, minZ: -11.5, maxZ: 6.0 }, 2.74)
    expect(env.joistPlanes?.length).toBe(2) // rseg_main + rseg_sub (rseg_xshed excluded from flat ceiling joists!)

    // 1. Horizontal run inside 2x8 ceiling-joist band [2.728..2.912] is rejected, while pure vertical riser is allowed
    expect(
      pathClearOfCeilingJoists(
        [
          [3.0, 2.82, -9.0],
          [6.0, 2.82, -9.0],
        ],
        env,
        0.08,
        0.08,
      ),
    ).toBe(false)
    expect(
      pathClearOfCeilingJoists(
        [
          [3.0, 2.6, -9.0],
          [3.0, 3.15, -9.0],
        ],
        env,
        0.08,
        0.08,
      ),
    ).toBe(true)

    // 2. Stepped L-wing exterior overhang at X=8.80, Z=-8.0 (outside X=8.50 North Wing wall, inside global maxX=9.0!)
    // slopes strictly below wallH=2.74 so high soffit penetrations at Y=2.55 are rejected by pathClearOfRoof
    expect(env.explicitOverhangRafterBottomY?.(8.8, -8.0)).toBeLessThan(2.52)
    expect(
      pathClearOfRoof(
        [
          [8.3, 2.55, -8.0],
          [8.85, 2.55, -8.0],
        ],
        env,
        0.04,
        0.08,
        0.04,
      ),
    ).toBe(false)

    // 3. x-shed single-slope cathedral roof plane limits rafterBottomY across X in [0..2.3], Z in [-8.5..-5.5]
    expect(env.rafterBottomY?.(2.1, -7.0)).toBeLessThan(2.9)

    // 4. Full planHvacAutoPopulate satisfiesceiling-joist, overhang, vaulted containment & NEC 110.26 rules natively
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '3B',
      systemType: 'split-heat-pump',
      plenumLocation: 'attic',
    })
    for (const d of plan.ductRuns) {
      const pad = (d.insulationR ?? 0) >= 8 ? 0.02 : (d.insulationR ?? 0) > 0 ? 0.014 : 0
      const halfV = d.shape === 'rectangular' ? ((d.height ?? 8) * 0.0254) / 2 + pad : ((d.diameter ?? 6) * 0.0254) / 2 + pad
      const halfH = d.shape === 'rectangular' ? ((d.width ?? 8) * 0.0254) / 2 + pad : halfV
      expect(pathClearOfCeilingJoists(d.path, env, Math.max(0.02, halfV), halfH)).toBe(true)
    }
    // Vaulted Family Room receives flush interior supply-wall-register strictly inside building walls (X <= 8.95)
    const vaultTerms = plan.terminals.filter((t) => t.roomName === 'Vaulted Family Room')
    expect(vaultTerms.length).toBeGreaterThanOrEqual(1)
    for (const vt of vaultTerms) {
      expect(vt.terminalKind).toBe('supply-wall-register')
      expect(vt.position[0]).toBeLessThanOrEqual(8.98)
      expect(vt.position[2]).toBeLessThanOrEqual(5.98)
    }
    // Outdoor condenser avoids 200A Exterior CSED 3-ft working space at [8.5, -8.5]
    const cond = plan.equipment.find((e) => e.equipmentKind === 'heat-pump-condenser')
    expect(cond).toBeDefined()
    expect(Math.hypot(cond!.position[0] - 8.5, cond!.position[2] - -8.5)).toBeGreaterThan(1.0)
  })

  test('cross-gable shifted U-saddle, 2-stage under-then-over attic shaft hop, and asymmetric northClipRun purlin-beam clearance produce zero open-room hangs', () => {
    const nodes: Record<string, SceneNodeLike> = {
      b1: { id: 'b1', type: 'building', name: 'Cross-Gable Saddle Home' } as any,
      l1: { id: 'l1', type: 'level', parentId: 'b1', level: 0, height: 2.74 } as any,
      w1: { id: 'w1', type: 'wall', parentId: 'l1', start: [0, 8], end: [9, 8], height: 2.74, thickness: 0.15 } as any,
      w2: { id: 'w2', type: 'wall', parentId: 'l1', start: [9, 8], end: [9, -11], height: 2.74, thickness: 0.15 } as any,
      w3: { id: 'w3', type: 'wall', parentId: 'l1', start: [9, -11], end: [2, -11], height: 2.74, thickness: 0.15 } as any,
      w4: { id: 'w4', type: 'wall', parentId: 'l1', start: [2, -11], end: [2, -5.5], height: 2.74, thickness: 0.15 } as any,
      w5: { id: 'w5', type: 'wall', parentId: 'l1', start: [2, -5.5], end: [0, -5.5], height: 2.74, thickness: 0.15 } as any,
      w6: { id: 'w6', type: 'wall', parentId: 'l1', start: [0, -5.5], end: [0, 8], height: 2.74, thickness: 0.15 } as any,
      w_kit: { id: 'w_kit', type: 'wall', parentId: 'l1', start: [4.85, -5.5], end: [4.85, 0], height: 2.74, thickness: 0.12 } as any,
      roof_g: { id: 'roof_g', type: 'roof', parentId: 'l1', position: [0, 0, 0], rotation: 0 } as any,
      rs_main: {
        id: 'rs_main',
        type: 'roof-segment',
        parentId: 'roof_g',
        roofType: 'gable',
        position: [4.55, 2.74, 1.25],
        rotation: Math.PI / 2,
        width: 13.5,
        depth: 9.2,
        pitch: 21,
        overhang: 0.45,
      } as any,
      rs_sub_north: {
        id: 'rs_sub_north',
        type: 'roof-segment',
        parentId: 'roof_g',
        roofType: 'gable',
        position: [5.4, 2.74, -8.2],
        rotation: Math.PI / 2,
        width: 6.0,
        depth: 6.2,
        pitch: 16,
        overhang: 0.45,
      } as any,
      rs_east_cross: {
        id: 'rs_east_cross',
        type: 'roof-segment',
        parentId: 'roof_g',
        roofType: 'gable',
        position: [7.5, 2.74, 4.5],
        rotation: 0,
        width: 4.8,
        depth: 9.6,
        pitch: 21,
        overhang: 0.45,
        metadata: { northClipRun: 2.4 },
      } as any,
    }
    const env = buildAtticRoofEnvelope(nodes, 'l1', { minX: 0, maxX: 9.8, minZ: -11, maxZ: 8 }, 2.74)
    const cav = createHvacLegalCavityContext(nodes, 'l1')
    const walls = extractWallSegments(nodes, 'l1')

    // 1. Asymmetric northClipRun (2) 2x10 purlin-beam underside drops rafterBottomY at north breakZ = 4.5 - 2.4 = 2.10
    // vs symmetric unclipped south side Z = 4.5 + 2.4 = 6.90 (evaluated at X=9.75 outside rs_main)
    const rafterAtPurlin = env.rafterBottomY!(9.75, 2.1)
    const rafterSymmetricSouth = env.rafterBottomY!(9.75, 6.9)
    expect(rafterAtPurlin).toBeLessThan(rafterSymmetricSouth - 0.08)

    // 2. Shifted U-saddle steps south from shallow 16-deg sub-gable (Z=-6.2) into taller 21-deg main gable (Z=-5.0)
    // to arch over a 24"x8" trunk without dropping into an exposed room hang
    const blockingTrunks = [
      {
        id: 't_low',
        label: '24x8 Main Supply Trunk',
        category: 'structural' as const,
        box: { minX: 5.08, maxX: 5.73, minY: 2.93, maxY: 3.17, minZ: -8.5, maxZ: 7.5 },
      },
      {
        id: 't_high',
        label: '26x8 Elevated Return Trunk',
        category: 'structural' as const,
        box: { minX: 4.4, maxX: 5.1, minY: 3.39, maxY: 3.63, minZ: -4.0, maxZ: 6.5 },
      },
    ]
    const saddleBranch = routeHvacDuctRun({
      from: [6.15, 3.05, -6.2],
      to: [5.0, 2.7, -6.2],
      plenumY: 3.05,
      ductHalfSpanM: 0.084,
      allowDiagonalBranch: false,
      obstacles: blockingTrunks,
      roofEnvelope: env,
      cavityContext: cav,
      plenumLocation: 'attic',
    })
    expect(saddleBranch.clashes.length).toBe(0)
    expect(pathClearOfRoof(saddleBranch.path, env, 0.084, 0.14, 0.084)).toBe(true)
    expect(pathClearOfCeilingJoists(saddleBranch.path, env, 0.084, 0.084)).toBe(true)
    expect(pathClearOfOpenRoomHang(saddleBranch.path, walls, 2.74)).toBe(true)

    // 3. 2-stage under-then-over attic shaft hop routes a blocked range-hood takeoff clear of both trunks & open rooms
    const hoodRun = routeHvacDuctRun({
      from: [4.98, 2.03, -2.5],
      to: [8.75, 3.13, 4.5],
      plenumY: 3.13,
      ductHalfSpanM: 0.134,
      allowDiagonalBranch: false,
      obstacles: blockingTrunks,
      roofEnvelope: env,
      cavityContext: cav,
      plenumLocation: 'attic',
    })
    expect(hoodRun.clashes.length).toBe(0)
    expect(pathClearOfRoof(hoodRun.path, env, 0.134, 0.14, 0.134)).toBe(true)
    expect(pathClearOfCeilingJoists(hoodRun.path, env, 0.134, 0.134)).toBe(true)
    expect(pathClearOfOpenRoomHang(hoodRun.path, walls, 2.74)).toBe(true)
  })

  test('Multi-wing valley-pinched garage mounts horizontal AHU in walkable main attic and vents wall-backed range hood without open-room hang', () => {
    const nodes: Record<string, SceneNodeLike> = {
      lvl1: { id: 'lvl1', type: 'level', height: 2.74 } as unknown as SceneNodeLike,
      // Main conditioned house (X: 0..10, Z: -5.4..16, >2,600 sq ft -> >5 Tons dual-wing) + valley-separated NW garage
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl1', start: [0, 16], end: [10, 16], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_e1: { id: 'w_e1', type: 'wall', parentId: 'lvl1', start: [10, 16], end: [10, -5.4], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_n_kit: { id: 'w_n_kit', type: 'wall', parentId: 'lvl1', start: [4.2, -5.4], end: [10, -5.4], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_kit_w: { id: 'w_kit_w', type: 'wall', parentId: 'lvl1', start: [4.5, -5.4], end: [4.5, -0.2], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_gar_s: { id: 'w_gar_s', type: 'wall', parentId: 'lvl1', start: [-1.8, -5.4], end: [4.2, -5.4], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_gar_w: { id: 'w_gar_w', type: 'wall', parentId: 'lvl1', start: [-1.8, -5.4], end: [-1.8, -11.5], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_gar_n: { id: 'w_gar_n', type: 'wall', parentId: 'lvl1', start: [-1.8, -11.5], end: [8.3, -11.5], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_ne_e: { id: 'w_ne_e', type: 'wall', parentId: 'lvl1', start: [8.3, -11.5], end: [8.3, -5.4], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_gar_e: { id: 'w_gar_e', type: 'wall', parentId: 'lvl1', start: [4.2, -11.5], end: [4.2, -5.4], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      w_main_w: { id: 'w_main_w', type: 'wall', parentId: 'lvl1', start: [0, -5.4], end: [0, 16], height: 2.74, thickness: 0.18 } as unknown as SceneNodeLike,
      z_gar: { id: 'z_gar', type: 'zone', parentId: 'lvl1', name: 'Attached Garage', polygon: [[-1.8, -11.5], [4.2, -11.5], [4.2, -5.4], [-1.8, -5.4]] } as unknown as SceneNodeLike,
      z_din: { id: 'z_din', type: 'zone', parentId: 'lvl1', name: 'Dining Room', polygon: [[0, -5.4], [4.5, -5.4], [4.5, 1], [0, 1]] } as unknown as SceneNodeLike,
      z_liv: { id: 'z_liv', type: 'zone', parentId: 'lvl1', name: 'Living Room', polygon: [[0, 1], [5, 1], [5, 9], [0, 9]] } as unknown as SceneNodeLike,
      z_mbr: { id: 'z_mbr', type: 'zone', parentId: 'lvl1', name: 'Master Bedroom', polygon: [[0, 9], [5, 9], [5, 16], [0, 16]] } as unknown as SceneNodeLike,
      z_kit: { id: 'z_kit', type: 'zone', parentId: 'lvl1', name: 'Kitchen', polygon: [[4.5, -5.4], [10, -5.4], [10, 1], [4.5, 1]] } as unknown as SceneNodeLike,
      z_off: { id: 'z_off', type: 'zone', parentId: 'lvl1', name: 'Office Den', polygon: [[4.2, -11.5], [8.3, -11.5], [8.3, -5.4], [4.2, -5.4]] } as unknown as SceneNodeLike,
      z_br2: { id: 'z_br2', type: 'zone', parentId: 'lvl1', name: 'Bedroom 2', polygon: [[5, 1], [10, 1], [10, 9], [5, 9]] } as unknown as SceneNodeLike,
      z_br3: { id: 'z_br3', type: 'zone', parentId: 'lvl1', name: 'Bedroom 3', polygon: [[5, 9], [10, 9], [10, 16], [5, 16]] } as unknown as SceneNodeLike,
      range_1: { id: 'range_1', type: 'catalog:sku-item', parentId: 'lvl1', name: '30" Gas Range', sku: 'GE-PGS930YPFS', position: [4.98, 0.05, -2.55] } as unknown as SceneNodeLike,
      r_main: { id: 'r_main', type: 'roof-segment', parentId: 'lvl1', roofType: 'gable', width: 21.6, depth: 10.0, wallHeight: 0, roofHeight: 1.9, slopeAngle: 21, rotation: [0, Math.PI / 2, 0], position: [5.0, 2.74, 5.3], metadata: { overhang: 0.1 } } as unknown as SceneNodeLike,
      r_ne: { id: 'r_ne', type: 'roof-segment', parentId: 'lvl1', roofType: 'gable', width: 6.2, depth: 4.1, wallHeight: 0, roofHeight: 0.62, slopeAngle: 16, rotation: [0, Math.PI / 2, 0], position: [6.25, 2.74, -8.45], metadata: { overhang: 0.1 } } as unknown as SceneNodeLike,
      r_gar: { id: 'r_gar', type: 'roof-segment', parentId: 'lvl1', roofType: 'gable', width: 6.0, depth: 6.1, wallHeight: 0, roofHeight: 0.98, slopeAngle: 18, rotation: [0, 0, 0], position: [1.2, 2.74, -8.45], metadata: { overhang: 0.1 } } as unknown as SceneNodeLike,
    }
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl1',
      climateZone: '3B',
      systemType: 'split-gas-furnace',
      includeErv: false,
      includeExhaustFans: true,
    })
    const furnaces = plan.equipment.filter((e) => e.equipmentKind.includes('furnace'))
    expect(furnaces.length).toBe(2)
    // Both wings mount horizontally in the walkable main attic (> 3.0m) rather than trapping West Wing in the valley-pinched garage
    for (const f of furnaces) {
      expect(f.position[1]).toBeGreaterThan(3.0)
    }
    const walls = extractWallSegments(nodes, 'lvl1')
    for (const d of plan.ductRuns) {
      expect(pathClearOfOpenRoomHang(d.path, walls, 2.74)).toBe(true)
    }
  }, 15000)
})
