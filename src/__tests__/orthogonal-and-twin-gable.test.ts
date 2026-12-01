import { describe, expect, test } from 'bun:test'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import { extractSceneDuctNetwork, sizeManualDDuctNetwork } from '../imc/duct-network'
import type { SceneNodeLike } from '../imc/framing-interop'
import { type HvacObstacle, buildAtticRoofEnvelope, routeHvacDuctRun } from '../imc/routing'

describe('Orthogonal Duct Routing, Twin-Gable Attic & Mid-Building T-Trunk Regressions', () => {
  test('routeHvacDuctRun with allowDiagonalBranch=false emits strictly orthogonal XZ segments including doglegs', () => {
    const obstacles: HvacObstacle[] = [
      {
        id: 'hdr_1',
        nodeId: 'hdr_1',
        category: 'structural',
        label: 'Door Header',
        box: { minX: 4.9, maxX: 5.1, minY: 2.1, maxY: 2.65, minZ: 9.8, maxZ: 11.4 },
      },
      {
        id: 'hdr_2',
        nodeId: 'hdr_2',
        category: 'structural',
        label: 'Cross Beam',
        box: { minX: 1.5, maxX: 3.0, minY: 2.1, maxY: 2.65, minZ: 12.0, maxZ: 12.2 },
      },
      // Force riser dogleg around start point [2.06, 2.28, 10.67]
      {
        id: 'blk_start',
        nodeId: 'blk_start',
        category: 'structural',
        label: 'Start Blocker',
        box: { minX: 1.85, maxX: 2.25, minY: 2.35, maxY: 2.85, minZ: 10.45, maxZ: 10.85 },
      },
    ]

    const res = routeHvacDuctRun({
      from: [2.06, 2.28, 10.67],
      to: [7.23, 2.75, 15.6],
      plenumY: 2.46,
      maxPlenumY: 2.81,
      ductHalfSpanM: 0.09,
      allowDiagonalBranch: false,
      obstacles,
      xzBounds: { minX: 0.2, maxX: 9.2, minZ: 0.2, maxZ: 16.4 },
      plenumLocation: 'conditioned-soffit',
    })

    expect(res.path.length).toBeGreaterThanOrEqual(3)
    for (let i = 0; i < res.path.length - 1; i++) {
      const dx = Math.abs(res.path[i + 1]![0] - res.path[i]![0])
      const dz = Math.abs(res.path[i + 1]![2] - res.path[i]![2])
      expect(dx > 0.05 && dz > 0.05).toBe(false)
    }
  })

  test('HVC-B1/B2/B3/B5/B6: true rotated twin-gable roof keeps attic trunks > 2.85m and mid-building AHU emits reconciled secondary T-trunk from supply plenum', () => {
    const nodes: Record<string, SceneNodeLike> = {
      bldg1: { id: 'bldg1', type: 'building', name: 'Main Residence' },
      lvl2: { id: 'lvl2', type: 'level', parentId: 'bldg1', level: 0, height: 2.8 },
      w_n: { id: 'w_n', type: 'wall', parentId: 'lvl2', start: [0, 0], end: [9.4, 0], height: 2.8 },
      w_e: { id: 'w_e', type: 'wall', parentId: 'lvl2', start: [9.4, 0], end: [9.4, 16.0], height: 2.8 },
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl2', start: [9.4, 16.0], end: [0, 16.0], height: 2.8 },
      w_w: { id: 'w_w', type: 'wall', parentId: 'lvl2', start: [0, 16.0], end: [0, 0], height: 2.8 },
      r_main: { id: 'r_main', type: 'roof', parentId: 'lvl2', name: 'Twin Gables', position: [0, 0, 0] },
      // rotation: Math.PI / 2 orients gable ridge along Z so X=2.2 & X=7.2 are twin 6.5:12 peaks and X=4.7 is a low center valley!
      r_south: {
        id: 'r_south',
        type: 'roof-segment',
        parentId: 'r_main',
        name: 'South 6.5:12 Gable',
        position: [2.2, 2.8, 8.0],
        rotation: Math.PI / 2,
        width: 16.0,
        depth: 4.4,
        pitch: 28.4,
        roofType: 'gable',
      },
      r_north: {
        id: 'r_north',
        type: 'roof-segment',
        parentId: 'r_main',
        name: 'North 6.5:12 Gable',
        position: [7.2, 2.8, 8.0],
        rotation: Math.PI / 2,
        width: 16.0,
        depth: 4.4,
        pitch: 28.4,
        roofType: 'gable',
      },
      r_valley: {
        id: 'r_valley',
        type: 'roof-segment',
        parentId: 'r_main',
        name: 'Center Valley Cricket',
        position: [4.7, 2.8, 8.0],
        rotation: Math.PI / 2,
        width: 16.0,
        depth: 1.0,
        pitch: 2,
        roofType: 'flat',
      },
      z_rear_s: {
        id: 'z_rear_s',
        type: 'zone',
        parentId: 'lvl2',
        name: 'Master Bedroom',
        polygon: [
          [0, 0],
          [4.7, 0],
          [4.7, 6.0],
          [0, 6.0],
        ],
      },
      z_rear_n: {
        id: 'z_rear_n',
        type: 'zone',
        parentId: 'lvl2',
        name: 'Master Bathroom',
        polygon: [
          [4.7, 0],
          [9.4, 0],
          [9.4, 6.0],
          [4.7, 6.0],
        ],
      },
      z_mid: {
        id: 'z_mid',
        type: 'zone',
        parentId: 'lvl2',
        name: 'Upper Hallway',
        polygon: [
          [3.5, 6.0],
          [6.0, 6.0],
          [6.0, 10.5],
          [3.5, 10.5],
        ],
      },
      z_front_s: {
        id: 'z_front_s',
        type: 'zone',
        parentId: 'lvl2',
        name: 'Bedroom 3',
        polygon: [
          [0, 10.5],
          [4.7, 10.5],
          [4.7, 16.0],
          [0, 16.0],
        ],
      },
      z_front_n: {
        id: 'z_front_n',
        type: 'zone',
        parentId: 'lvl2',
        name: 'Bedroom 2',
        polygon: [
          [4.7, 10.5],
          [9.4, 10.5],
          [9.4, 16.0],
          [4.7, 16.0],
        ],
      },
    }

    // Verify true center valley exists at X = 4.7 while gables peak > 3.8m at X = 2.2 / 7.2
    const env = buildAtticRoofEnvelope(nodes, 'lvl2', { minX: 0, maxX: 9.4, minZ: 0, maxZ: 16.0 }, 2.8)
    expect(env.roofYAt(4.7, 8.0)).toBeLessThanOrEqual(2.96)
    expect(env.roofYAt(2.2, 8.0)).toBeGreaterThan(3.8)

    // Verify stepUnderRoof keeps an off-center West gable run up in the attic (> 3.0m)
    const gableRun = routeHvacDuctRun({
      from: [0.9, 2.76, 3.0],
      to: [2.2, 2.76, 12.0],
      plenumY: 3.25,
      maxPlenumY: 3.7,
      ductHalfSpanM: { horizontal: 0.2, vertical: 0.1 },
      allowDiagonalBranch: false,
      roofEnvelope: env,
      xzBounds: { minX: 0.2, maxX: 9.2, minZ: 0.2, maxZ: 15.8 },
      plenumLocation: 'attic',
    })
    const maxRunY = Math.max(...gableRun.path.map((p) => p[1]))
    expect(maxRunY).toBeGreaterThan(3.0)

    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl2',
      climateZone: '3B',
      systemType: 'split-heat-pump',
      plenumLocation: 'attic',
    })

    const supPlenum = plan.plenums.find((p) => p.plenumKind === 'supply-plenum')
    expect(supPlenum).toBeDefined()
    expect(supPlenum!.position[1]).toBeGreaterThan(2.85)

    const supplyTrunks = plan.ductRuns.filter((d) => d.system === 'supply-trunk')
    expect(supplyTrunks.length).toBeGreaterThanOrEqual(2)
    // Primary trunk must have attic segments strictly above the 2.8m ceiling
    const primaryMaxY = Math.max(...supplyTrunks[0]!.path.map((p) => p[1]))
    expect(primaryMaxY).toBeGreaterThan(2.95)
    // Every supply trunk leg originates directly at the supply plenum (Manual D main trunk)
    for (const tr of supplyTrunks) {
      expect(tr.sourceNodeId).toBe(supPlenum!.id)
    }

    // Every supply/return duct must have strictly orthogonal XZ segments
    for (const run of plan.ductRuns) {
      if (run.system !== 'supply-trunk' && run.system !== 'supply-branch' && run.system !== 'return-trunk') continue
      for (let i = 0; i < run.path.length - 1; i++) {
        const dx = Math.abs(run.path[i + 1]![0] - run.path[i]![0])
        const dz = Math.abs(run.path[i + 1]![2] - run.path[i]![2])
        expect(dx > 0.05 && dz > 0.05).toBe(false)
      }
    }

    // Verify Manual D network builder runs cleanly on the planned multi-trunk scene
    const sceneWithPlan: Record<string, SceneNodeLike> = { ...nodes }
    for (const e of plan.equipment) sceneWithPlan[e.id] = { ...e, type: 'hvac:equipment', parentId: 'lvl2' }
    for (const p of plan.plenums) sceneWithPlan[p.id] = { ...p, type: 'hvac:plenum', parentId: 'lvl2' }
    for (const t of plan.terminals) sceneWithPlan[t.id] = { ...t, type: 'hvac:terminal', parentId: 'lvl2' }
    for (const d of plan.ductRuns) sceneWithPlan[d.id] = { ...d, type: 'hvac:duct-run', parentId: 'lvl2' }
    const net = extractSceneDuctNetwork(sceneWithPlan)
    expect(net.length).toBeGreaterThan(0)
    const sized = sizeManualDDuctNetwork(net)
    for (const tr of supplyTrunks) {
      const seg = sized.segments.find((s) => s.elementRef === tr.id)
      if (seg) expect(seg.role).toBe('main')
    }
  })
})
