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

  test('HVC-R1-1..5: pathClearOfOpenRoomHang catches diagonal/subdivided hangs, and buildAtticRoofEnvelope handles shallow 3:12 eaves, fallback roofs, Z-hips, 45-deg gables & full-width joist decks', () => {
    const boxWalls = [
      { start: [0, 0] as const, end: [8, 0] as const },
      { start: [8, 0] as const, end: [8, 8] as const },
      { start: [8, 8] as const, end: [0, 8] as const },
      { start: [0, 8] as const, end: [0, 0] as const },
    ]
    // 1. Diagonal segment from attic (3.8m) to room register (2.1m): midY = 2.95 > ceilCutY (2.715), yet crosses open room!
    expect(
      pathClearOfOpenRoomHang(
        [
          [2.0, 3.8, 4.0],
          [5.5, 2.1, 4.0],
        ],
        boxWalls,
        2.74,
      ),
    ).toBe(false)
    // 2. Subdivided 0.20m horizontal waypoints across middle of room (each <= 0.28m, cumulative 0.80m > 0.28m)
    expect(
      pathClearOfOpenRoomHang(
        [
          [3.0, 2.3, 4.0],
          [3.2, 2.3, 4.0],
          [3.4, 2.3, 4.0],
          [3.6, 2.3, 4.0],
          [3.8, 2.3, 4.0],
        ],
        boxWalls,
        2.74,
      ),
    ).toBe(false)

    // 3. Fallback roof (no explicit roof-segment nodes) catches rafter clash right below wallH + 0.05 at eave
    const fallbackEnv = buildAtticRoofEnvelope(
      { lvl: { id: 'lvl', type: 'level', height: 2.74 } },
      'lvl',
      { minX: 0, maxX: 8, minZ: 0, maxZ: 6 },
      2.74,
    )
    expect(
      pathClearOfRoof(
        [
          [1.0, 2.72, 0.08],
          [7.0, 2.72, 0.08],
        ],
        fallbackEnv,
        0.12,
        0.14,
        0.12,
      ),
    ).toBe(false)

    // 4. Single 45-degree rotated gable is NOT misclassified as cross-gables, and joistHalfW covers full wall-to-wall width (excluding overhang deduction)
    const rot45Env = buildAtticRoofEnvelope(
      {
        lvl: { id: 'lvl', type: 'level', height: 2.74 },
        rs: {
          id: 'rs',
          type: 'roof-segment',
          parentId: 'lvl',
          roofType: 'gable',
          width: 6.0,
          depth: 5.0,
          overhang: 0.45,
          pitch: 14.04, // ~3:12 shallow pitch
          rotation: [0, Math.PI / 4, 0],
          position: [4.0, 2.74, 4.0],
        } as unknown as SceneNodeLike,
      },
      'lvl',
      { minX: 0, maxX: 8, minZ: 0, maxZ: 8 },
      2.74,
    )
    expect(rot45Env.hasCrossGables).toBeUndefined()
    expect(rot45Env.joistPlanes?.length).toBe(1)
    // Width = 6.0 -> halfW = 3.0 -> localMaxX = 2.94 (NOT shrunk by 0.45m overhang to 2.49!)
    expect(rot45Env.joistPlanes![0]!.localMaxX).toBeGreaterThan(2.9)
    // Shallow 3:12 eave birdsmouth probe catches low rafter overhang right outside the rotated eave edge
    expect(
      pathClearOfRoof(
        [
          [5.85, 2.7, 5.85],
          [6.1, 2.7, 6.1],
        ],
        rot45Env,
        0.1,
        0.14,
        0.1,
      ),
    ).toBe(false)

    // 5. Z-major hip wing (rotation = 0, depth > width) + X-major gable IS recognized as cross-gables
    const crossHipEnv = buildAtticRoofEnvelope(
      {
        lvl: { id: 'lvl', type: 'level', height: 2.74 },
        r_x: {
          id: 'r_x',
          type: 'roof-segment',
          parentId: 'lvl',
          roofType: 'gable',
          width: 10.0,
          depth: 6.0,
          pitch: 22,
          rotation: [0, 0, 0],
          position: [5.0, 2.74, 3.0],
        } as unknown as SceneNodeLike,
        r_zhip: {
          id: 'r_zhip',
          type: 'roof-segment',
          parentId: 'lvl',
          roofType: 'hip',
          width: 5.0,
          depth: 9.0, // ridge runs along Z even at rotation = 0!
          pitch: 22,
          rotation: [0, 0, 0],
          position: [2.5, 2.74, 7.5],
        } as unknown as SceneNodeLike,
      },
      'lvl',
      { minX: 0, maxX: 10, minZ: 0, maxZ: 12 },
      2.74,
    )
    expect(crossHipEnv.hasCrossGables).toBe(true)
    expect(crossHipEnv.ridgeSpines?.xs).toContain(2.5)
  })

  test('HVC-R3 & HVC-R4: far-offset routing never pulls toward X=0 when chaseBlockers is empty, attic saddles stay above joists, and condensate drains handle angled walls & high receptors', () => {
    const farNodes: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', height: 2.74 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl', start: [50, 20], end: [58, 20], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w2: { id: 'w2', type: 'wall', parentId: 'lvl', start: [58, 20], end: [58, 28], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w3: { id: 'w3', type: 'wall', parentId: 'lvl', start: [58, 28], end: [50, 28], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w4: { id: 'w4', type: 'wall', parentId: 'lvl', start: [50, 28], end: [50, 20], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      rs: {
        id: 'rs',
        type: 'roof-segment',
        parentId: 'lvl',
        roofType: 'gable',
        width: 8.4,
        depth: 8.4,
        pitch: 26,
        position: [54, 2.74, 24],
      } as unknown as SceneNodeLike,
    }
    const farEnv = buildAtticRoofEnvelope(farNodes, 'lvl', { minX: 50, maxX: 58, minZ: 20, maxZ: 28 }, 2.74)
    const farCav = createHvacLegalCavityContext(farNodes, 'lvl')
    // Low obstacle (< wallH) so chaseBlockers is empty: route at X=[50..58] must NEVER stray near X=0!
    const farRoute = routeHvacDuctRun({
      from: [50.45, 2.1, 24.0],
      to: [56.5, 3.1, 24.0],
      plenumY: 3.1,
      ductHalfSpanM: 0.1,
      allowDiagonalBranch: false,
      obstacles: [
        {
          id: 'low_blk',
          category: 'plumbing',
          label: 'Wall Pipe',
          box: { minX: 50.2, maxX: 50.7, minY: 2.2, maxY: 2.65, minZ: 23.7, maxZ: 24.3 },
        },
      ],
      roofEnvelope: farEnv,
      cavityContext: farCav,
      plenumLocation: 'attic',
    })
    for (const p of farRoute.path) {
      expect(p[0]).toBeGreaterThanOrEqual(49.5)
      expect(p[0]).toBeLessThanOrEqual(58.5)
    }

    // Attic-to-attic saddle (to[1] = 3.05 >= atticJoistTopSafeY) over mid-span attic trunk never plunges below ceiling joists
    const atticToAttic = routeHvacDuctRun({
      from: [51.5, 3.05, 24.0],
      to: [54.42, 3.05, 24.5],
      plenumY: 3.05,
      ductHalfSpanM: 0.09,
      allowDiagonalBranch: false,
      obstacles: [
        {
          id: 'mid_trunk',
          category: 'structural',
          label: 'Blocking Trunk',
          box: { minX: 53.9, maxX: 54.3, minY: 2.85, maxY: 3.22, minZ: 20.5, maxZ: 27.5 },
        },
      ],
      roofEnvelope: farEnv,
      cavityContext: farCav,
      plenumLocation: 'attic',
    })
    expect(atticToAttic.clashes.length).toBe(0)
    for (const p of atticToAttic.path) {
      expect(p[1]).toBeGreaterThanOrEqual(2.85)
    }

    // Condensate drain from attic pan (3.15m) to 0.45m standpipe receptor with angled wall: 0 uphill segments
    const angledNodes: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', height: 2.74 },
      w_ang: { id: 'w_ang', type: 'wall', parentId: 'lvl', start: [0, 0], end: [6, 1.5], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_e: { id: 'w_e', type: 'wall', parentId: 'lvl', start: [6, 1.5], end: [6, 6], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl', start: [6, 6], end: [0, 6], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_w: { id: 'w_w', type: 'wall', parentId: 'lvl', start: [0, 6], end: [0, 0], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      rs: { id: 'rs', type: 'roof-segment', parentId: 'lvl', roofType: 'gable', width: 6.4, depth: 6.4, pitch: 24, position: [3, 2.74, 3] } as unknown as SceneNodeLike,
    }
    const angEnv = buildAtticRoofEnvelope(angledNodes, 'lvl', { minX: 0, maxX: 6, minZ: 0, maxZ: 6 }, 2.74)
    const angCav = createHvacLegalCavityContext(angledNodes, 'lvl')
    const cond = routeCondensateDrain({
      from: [3.0, 3.15, 3.0],
      to: [5.0, 0.45, 1.25],
      obstacles: [
        {
          id: 'blk_direct',
          category: 'plumbing',
          label: 'Attic Tank',
          box: { minX: 3.4, maxX: 4.6, minY: 2.6, maxY: 3.4, minZ: 1.5, maxZ: 2.8 },
        },
      ],
      roofEnvelope: angEnv,
      cavityContext: angCav,
    })
    expect(cond.warnings.some((w) => /uphill/i.test(w))).toBe(false)
    expect(cond.slopeInPerFt).toBeGreaterThanOrEqual(0.125)
    for (let i = 1; i < cond.path.length; i++) {
      expect(cond.path[i]![1]).toBeLessThanOrEqual(cond.path[i - 1]![1] + 1e-4)
    }
  })

  test('HVC-A3..A5: multi-register vaulted room emits separated orthogonal wall registers, bedroom transfer grille avoids garage/bath walls, and ERV intake stays orthogonal under low eaves', () => {
    const nodes: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', height: 2.74 } as unknown as SceneNodeLike,
      // 12m x 8m house: West Garage [-4..0], Central Hall/Bedroom/Bath [0..4], East Vaulted Great Room [4..10]
      w_gn: { id: 'w_gn', type: 'wall', parentId: 'lvl', start: [-4, 0], end: [0, 0], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_gw: { id: 'w_gw', type: 'wall', parentId: 'lvl', start: [-4, 0], end: [-4, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_gs: { id: 'w_gs', type: 'wall', parentId: 'lvl', start: [-4, 8], end: [0, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_gsep: { id: 'w_gsep', type: 'wall', parentId: 'lvl', start: [0, 0], end: [0, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_hn: { id: 'w_hn', type: 'wall', parentId: 'lvl', start: [0, 0], end: [10, 0], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_he: { id: 'w_he', type: 'wall', parentId: 'lvl', start: [10, 0], end: [10, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_hs: { id: 'w_hs', type: 'wall', parentId: 'lvl', start: [10, 8], end: [0, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_spine: { id: 'w_spine', type: 'wall', parentId: 'lvl', start: [4, 0], end: [4, 8], height: 2.74, thickness: 0.16 } as unknown as SceneNodeLike,
      w_br_s: { id: 'w_br_s', type: 'wall', parentId: 'lvl', start: [0, 4], end: [4, 4], height: 2.74, thickness: 0.14 } as unknown as SceneNodeLike,
      w_bath_s: { id: 'w_bath_s', type: 'wall', parentId: 'lvl', start: [0, 6], end: [4, 6], height: 2.74, thickness: 0.14 } as unknown as SceneNodeLike,
      z_gar: { id: 'z_gar', type: 'zone', parentId: 'lvl', name: 'Garage', polygon: [[-4, 0], [0, 0], [0, 8], [-4, 8]] } as unknown as SceneNodeLike,
      // Bedroom shares North=Exterior, West=Garage, South=Bathroom, East=Vaulted Great Room (conditioned living space!)
      z_br: { id: 'z_br', type: 'zone', parentId: 'lvl', name: 'Bedroom 1', polygon: [[0, 0], [4, 0], [4, 4], [0, 4]] } as unknown as SceneNodeLike,
      z_bath: { id: 'z_bath', type: 'zone', parentId: 'lvl', name: 'Hall Bath', polygon: [[0, 4], [4, 4], [4, 6], [0, 6]] } as unknown as SceneNodeLike,
      z_hall: { id: 'z_hall', type: 'zone', parentId: 'lvl', name: 'Hallway', polygon: [[0, 6], [4, 6], [4, 8], [0, 8]] } as unknown as SceneNodeLike,
      // Split east spine wall vertex [4,4] & [4,6] on large 48 sqm Vaulted Great Room (>= 2 registers!)
      z_great: {
        id: 'z_great',
        type: 'zone',
        parentId: 'lvl',
        name: 'Great Room',
        polygon: [[4, 0], [10, 0], [10, 8], [4, 8], [4, 6], [4, 4]],
      } as unknown as SceneNodeLike,
      ceil_v: {
        id: 'ceil_v',
        type: 'ceiling',
        parentId: 'lvl',
        name: 'Great Room Vault',
        vaulted: true,
        polygon: [[4, 0], [10, 0], [10, 8], [4, 8]],
        metadata: {
          vaulted: true,
          spanMin: 4,
          spanMax: 10,
          runMin: 0,
          runMax: 8,
          interiorSpringlineM: 2.74,
          peakHeightM: 4.5,
          collarTieTopY: 4.45, // zero collar-tie chase headroom -> forces high-sidewall perimeter registers
        },
      } as unknown as SceneNodeLike,
      r_flat: {
        id: 'r_flat',
        type: 'roof-segment',
        parentId: 'lvl',
        roofType: 'hip',
        width: 14.2,
        depth: 8.2,
        overhang: 0.75, // deep low-pitched eave overhang tests ERV Pass-2 orthogonality too!
        pitch: 18,
        position: [3, 2.74, 4],
      } as unknown as SceneNodeLike,
    }

    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl',
      climateZone: '4A',
      systemType: 'split-heat-pump',
      includeErv: true,
    })

    // 1. Multi-register vaulted Great Room supply wall registers must NOT stack at identical coordinates (pairwise >= 0.7m)
    const greatTerms = plan.terminals.filter(
      (t) => t.roomName === 'Great Room' && t.terminalKind === 'supply-wall-register',
    )
    expect(greatTerms.length).toBeGreaterThanOrEqual(2)
    for (let i = 0; i < greatTerms.length; i++) {
      for (let j = i + 1; j < greatTerms.length; j++) {
        expect(
          Math.hypot(
            greatTerms[i]!.position[0] - greatTerms[j]!.position[0],
            greatTerms[i]!.position[2] - greatTerms[j]!.position[2],
          ),
        ).toBeGreaterThan(0.7)
      }
    }

    // 2. Bedroom 1 transfer grille avoids West Garage (X~0), North Exterior (Z~0), and South Bathroom (Z~4), picking East Great Room wall (X ~ 3.87)
    const transfer = plan.terminals.find((t) => t.terminalKind === 'transfer-grille' && t.roomName === 'Bedroom 1')
    expect(transfer).toBeDefined()
    expect(transfer!.position[0]).toBeGreaterThan(3.5)

    // 3. Every supply branch & ERV duct segment exists and is strictly orthogonal in XZ (zero diagonal 3D stubs!)
    const supplyRuns = plan.ductRuns.filter((d) => d.system === 'supply-branch')
    const ervRuns = plan.ductRuns.filter((d) => d.system === 'fresh-air-erv')
    expect(supplyRuns.length).toBeGreaterThan(0)
    expect(ervRuns.length).toBeGreaterThan(0)
    for (const d of [...supplyRuns, ...ervRuns]) {
      for (let i = 1; i < d.path.length; i++) {
        const dx = Math.abs(d.path[i]![0] - d.path[i - 1]![0])
        const dz = Math.abs(d.path[i]![2] - d.path[i - 1]![2])
        expect(Math.min(dx, dz)).toBeLessThan(0.03)
      }
    }
  })

  test('Phase 5 kernel delegation regressions: nested container parentId level resolution & empty/NaN primary dimension fallbacks', () => {
    const sceneNodes: Record<string, SceneNodeLike> = {
      bldg: { id: 'bldg', type: 'building' },
      lvl1: { id: 'lvl1', type: 'level', parentId: 'bldg', level: 0, elevation: 0, height: 3.0 },
      lvl2: { id: 'lvl2', type: 'level', parentId: 'bldg', level: 1, elevation: 3.0, height: 2.7 },
      sysUp: { id: 'sysUp', type: 'group', parentId: 'lvl2' },
      ductNested: {
        id: 'ductNested',
        type: 'hvac:duct-run',
        parentId: 'sysUp',
        shape: 'round',
        diameter: '',
        diameterIn: 14,
        path: [
          [0, 2.5, 1.0],
          [4, 2.5, 1.0],
        ],
      },
    }

    // Obstacle sits on Level 2 at world Y = 3.0 + 2.5 = 5.5m; 14" diameter (0.3556m -> 0.1778m radius)
    const beamLvl2: FramingMemberObstacle = {
      id: 'beam_lvl2',
      role: 'beam',
      levelId: 'lvl2',
      start: [2.0, 5.5, 0.0],
      end: [2.0, 5.5, 2.0],
      widthM: 0.09,
      depthM: 0.24,
    }

    const clashes = auditDuctFramingClashes([sceneNodes.ductNested!], [beamLvl2], Number.NaN, sceneNodes)
    expect(clashes.length).toBe(1)
    expect(clashes[0]!.ductRunId).toBe('ductNested')
    expect(clashes[0]!.framingMemberId).toBe('beam_lvl2')
    expect(clashes[0]!.ductRadiusOrHalfWidthM).toBeCloseTo((14 * 0.0254) / 2, 3)

    // Corrupt intermediate NaN vertex fails closed rather than welding phantom diagonal
    const corruptDuct: SceneNodeLike = {
      id: 'ductCorrupt',
      type: 'hvac:duct-run',
      parentId: 'lvl2',
      shape: 'round',
      diameter: 0,
      diameterIn: 12,
      path: [
        [0, 2.5, 0],
        [2, Number.NaN, 1],
        [4, 2.5, 2],
      ],
    }
    expect(auditDuctFramingClashes([corruptDuct], [beamLvl2], 0.008, sceneNodes)).toHaveLength(0)
  })
})
