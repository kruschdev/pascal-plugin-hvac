import { describe, expect, test } from 'bun:test'
import { planHvacAutoPopulate } from '../imc/autopopulate'

describe('Multi-diffuser ceiling distribution & anti-stacking', () => {
  test('distributes multi-diffuser rooms along major axis / 2x2 grid with >= 1.0m separation (no stacked diffusers)', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', name: '1st Floor', level: 0, height: 3.0, baseElevation: 0 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl1', start: [0, 0], end: [9.4, 0], height: 3.0, thickness: 0.16 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl1', start: [9.4, 0], end: [9.4, 8.4], height: 3.0, thickness: 0.16 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl1', start: [9.4, 8.4], end: [0, 8.4], height: 3.0, thickness: 0.16 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl1', start: [0, 8.4], end: [0, 0], height: 3.0, thickness: 0.16 },
      // Large 5.8m x 8.4m Great Room (needs 3-4 diffusers) + narrow 3.4m x 8.4m Z-oriented Kitchen (needs 2-3 diffusers)
      z_great: {
        id: 'z_great',
        type: 'zone',
        parentId: 'lvl1',
        name: 'Great Room',
        polygon: [[0.1, 0.1], [5.8, 0.1], [5.8, 8.3], [0.1, 8.3]],
      },
      z_kitchen: {
        id: 'z_kitchen',
        type: 'zone',
        parentId: 'lvl1',
        name: 'Kitchen',
        polygon: [[5.9, 0.1], [9.3, 0.1], [9.3, 8.3], [5.9, 8.3]],
      },
    }

    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl1',
      climateZone: '3B',
      systemType: 'split-heat-pump',
      includeExhaustFans: false,
    })

    for (const roomName of ['Great Room', 'Kitchen']) {
      const diffs = plan.terminals.filter(
        (t) => t.roomName === roomName && t.terminalKind === 'supply-ceiling-diffuser',
      )
      expect(diffs.length).toBeGreaterThanOrEqual(2)
      for (let i = 0; i < diffs.length; i++) {
        for (let j = i + 1; j < diffs.length; j++) {
          const a = diffs[i]!.position
          const b = diffs[j]!.position
          const distM = Math.hypot(a[0] - b[0], a[2] - b[2])
          expect(distM).toBeGreaterThanOrEqual(0.95)
        }
      }
      // Z-oriented rooms should spread across Z rather than clustering on a single Z line
      const zVals = diffs.map((d) => d.position[2])
      expect(Math.max(...zVals) - Math.min(...zVals)).toBeGreaterThanOrEqual(1.0)
    }
  })
})
