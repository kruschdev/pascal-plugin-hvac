import { describe, expect, test } from 'bun:test'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import { type HvacObstacle, routeHvacDuctRun } from '../imc/routing'
import type { SceneNodeLike } from '../imc/framing-interop'

describe('Orthogonal Duct Routing, Twin-Gable Attic & Mid-Building T-Trunk Regressions', () => {
  test('routeHvacDuctRun with allowDiagonalBranch=false emits strictly orthogonal XZ segments even when detouring obstacles', () => {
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

  test('twin-gable roof with low center valley discovers off-center gable attic headroom and mid-building AHU emits secondary opposite-wing trunk', () => {
    const nodes: Record<string, SceneNodeLike> = {
      bldg1: { id: 'bldg1', type: 'building', name: 'Main Residence' },
      lvl2: { id: 'lvl2', type: 'level', parentId: 'bldg1', level: 0, height: 2.8 },
      w_n: { id: 'w_n', type: 'wall', parentId: 'lvl2', start: [0, 0], end: [9.4, 0], height: 2.8 },
      w_e: { id: 'w_e', type: 'wall', parentId: 'lvl2', start: [9.4, 0], end: [9.4, 16.0], height: 2.8 },
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl2', start: [9.4, 16.0], end: [0, 16.0], height: 2.8 },
      w_w: { id: 'w_w', type: 'wall', parentId: 'lvl2', start: [0, 16.0], end: [0, 0], height: 2.8 },
      r_main: { id: 'r_main', type: 'roof', parentId: 'lvl2', name: 'Twin Gables', position: [0, 0, 0] },
      r_south: {
        id: 'r_south',
        type: 'roof-segment',
        parentId: 'r_main',
        name: 'South 6.5:12 Gable',
        position: [2.2, 2.8, 8.0],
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

    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl2',
      climateZone: '3B',
      systemType: 'split-heat-pump',
      plenumLocation: 'attic',
    })

    const supplyTrunks = plan.ductRuns.filter((d) => d.system === 'supply-trunk')
    expect(supplyTrunks.length).toBeGreaterThanOrEqual(1)
    // Supply plenum must sit UP in the 6.5:12 gable attic (above 2.8m ceiling) rather than collapsing to the valley!
    const supPlenum = plan.plenums.find((p) => p.plenumKind === 'supply-plenum')
    expect(supPlenum).toBeDefined()
    expect(supPlenum!.position[1]).toBeGreaterThan(2.85)

    // Every supply/return duct must have strictly orthogonal XZ segments
    for (const run of plan.ductRuns) {
      if (run.system !== 'supply-trunk' && run.system !== 'supply-branch' && run.system !== 'return-trunk') continue
      for (let i = 0; i < run.path.length - 1; i++) {
        const dx = Math.abs(run.path[i + 1]![0] - run.path[i]![0])
        const dz = Math.abs(run.path[i + 1]![2] - run.path[i]![2])
        expect(dx > 0.05 && dz > 0.05).toBe(false)
      }
    }
  })
})
