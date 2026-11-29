import { describe, expect, test } from 'bun:test'
import { auditSceneHvac } from '../imc/audit'
import {
  type SceneNodeLike,
  computeDuctFramingClearances,
  getHvacEquipmentElectricalDemand,
} from '../imc/framing-interop'
import { buildHvacBom, formatHvacBomCsv } from '../imc/pricing'
import {
  buildHvacElectricalCoordination,
  buildHvacSchedule,
  formatHvacScheduleCsv,
} from '../imc/schedule'

describe('Round 7 Deep Adversarial Audit Regressions (R7-BUG-01..05, R7-OPT-01, R7-CON-01..02)', () => {
  test('R7-BUG-01: computeDuctFramingClearances does not emit phantom top-plate collars away from the wall on sloped ducts', () => {
    const clearances = computeDuctFramingClearances({
      ductRunId: 'hvacduct_slope_1',
      path: [
        [0, 0.0, 2],
        [3.0, 2.8, 2],
      ],
      shape: 'round',
      widthIn: 6,
      heightIn: 6,
      diameterIn: 6,
      walls: [
        {
          id: 'wall_west',
          start: [0, 0],
          end: [0, 6],
          lengthM: 6,
          thicknessM: 0.15,
          heightM: 2.7,
          ux: 0,
          uz: 1,
          nx: 1,
          nz: 0,
        },
      ],
    })

    // Sole plate at [0.02, 0.02, 2] IS inside the wall cavity (|pn| <= 0.125m),
    // whereas the top-plate elevation at [2.85, 2.66, 2] is 2.85m away from the wall and must NOT emit!
    expect(clearances.some((c) => c.memberKind === 'sole-plate')).toBe(true)
    expect(clearances.some((c) => c.memberKind === 'top-plate')).toBe(false)
  })

  test('R7-BUG-02: getHvacEquipmentElectricalDemand sanitizes NaN/negative coolingTons and heatStripKw', () => {
    const ahu = getHvacEquipmentElectricalDemand({ kind: 'air-handler', heatStripKw: Number.NaN })
    expect(Number.isFinite(ahu.loadVa)).toBe(true)
    expect(ahu.loadVa).toBeGreaterThan(0)
    expect(ahu.breakerAmps).toBeLessThan(200)
    expect(ahu.label).not.toContain('NaN')

    const hp = getHvacEquipmentElectricalDemand({ kind: 'heat-pump-condenser', coolingTons: Number.NaN })
    expect(Number.isFinite(hp.loadVa)).toBe(true)
    expect(hp.loadVa).toBeGreaterThan(0)
    expect(hp.label).not.toContain('NaN')

    const rtu = getHvacEquipmentElectricalDemand({ kind: 'rooftop-package-unit', coolingTons: -2 })
    expect(rtu.loadVa).toBeGreaterThan(0)
    expect(rtu.label).not.toContain('-2')
  })

  test('R7-BUG-03: buildHvacElectricalCoordination Pass 2 matches closest devices without greedy stealing and supports upper-story grounded condensers', () => {
    // (a) Closest-pair matching regardless of node iteration order
    const stealScene: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      panel_1: { id: 'panel_1', type: 'electrical:panel', parentId: 'level_0', voltageSystem: '120/240V-1P' },
      cond_a: {
        id: 'cond_a',
        type: 'hvac:equipment',
        equipmentKind: 'heat-pump-condenser',
        coolingTons: 3,
        parentId: 'level_0',
        position: [0, 0, 0],
      },
      cond_b: {
        id: 'cond_b',
        type: 'hvac:equipment',
        equipmentKind: 'heat-pump-condenser',
        coolingTons: 3,
        parentId: 'level_0',
        position: [2.1, 0, 0],
      },
      // dev_b intentionally listed BEFORE dev_a
      dev_b: {
        id: 'dev_b',
        type: 'electrical:device',
        deviceKind: 'dedicated-240v',
        parentId: 'level_0',
        panelId: 'panel_1',
        position: [1.5, 1.0, 0],
        poles: 2,
        voltage: 240,
        breakerAmps: 40,
        circuitNumber: 1,
      },
      dev_a: {
        id: 'dev_a',
        type: 'electrical:device',
        deviceKind: 'dedicated-240v',
        parentId: 'level_0',
        panelId: 'panel_1',
        position: [0.2, 1.0, 0],
        poles: 2,
        voltage: 240,
        breakerAmps: 40,
        circuitNumber: 3,
      },
    }
    const coord = buildHvacElectricalCoordination(stealScene)
    const rowA = coord.find((r) => r.sourceNodeId === 'cond_a')!
    const rowB = coord.find((r) => r.sourceNodeId === 'cond_b')!
    expect(rowA.wired).toBe(true)
    expect(rowA.matchedElectricalDeviceId).toBe('dev_a')
    expect(rowB.wired).toBe(true)
    expect(rowB.matchedElectricalDeviceId).toBe('dev_b')

    // (b) Upper-story grounded outdoor condenser (level_1, y = -2.7) matches ground-level disconnect (level_0)
    const upperCondScene: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      level_1: { id: 'level_1', type: 'level', level: 1, height: 2.7 },
      w0: { id: 'w0', type: 'wall', parentId: 'level_0', start: [0, 0], end: [8, 0], height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'level_1', start: [0, 0], end: [8, 0], height: 2.7 },
      panel_0: { id: 'panel_0', type: 'electrical:panel', parentId: 'level_0', voltageSystem: '120/240V-1P' },
      cond_upper: {
        id: 'cond_upper',
        type: 'hvac:equipment',
        equipmentKind: 'heat-pump-condenser',
        coolingTons: 3,
        parentId: 'level_1',
        position: [-0.95, -2.7, 2],
      },
      dev_ground: {
        id: 'dev_ground',
        type: 'electrical:device',
        deviceKind: 'dedicated-240v',
        parentId: 'level_0',
        panelId: 'panel_0',
        position: [-0.95, 0.8, 2.2],
        poles: 2,
        voltage: 240,
        breakerAmps: 40,
        circuitNumber: 5,
      },
    }
    const upperCoord = buildHvacElectricalCoordination(upperCondScene)
    expect(upperCoord).toHaveLength(1)
    expect(upperCoord[0]!.wired).toBe(true)
    expect(upperCoord[0]!.matchedElectricalDeviceId).toBe('dev_ground')
  })

  test('R7-BUG-04 & R7-CON-02: buildHvacBom clamps negative/NaN rates and CSV escapes CR characters', () => {
    const scene: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      eq1: {
        id: 'eq1',
        type: 'hvac:equipment',
        equipmentKind: 'heat-pump-condenser',
        coolingTons: 3,
        parentId: 'level_0',
      },
    }

    const negBom = buildHvacBom(scene, {
      laborRateUsd: -50,
      materialMarkupPct: -200,
      salesTaxPct: -10,
    })
    expect(negBom.subtotalLaborUsd).toBe(0)
    expect(negBom.markupUsd).toBe(0)
    expect(negBom.taxUsd).toBe(0)
    expect(negBom.grandTotalUsd).toBeGreaterThan(0)

    const nanBom = buildHvacBom(scene, {
      laborRateUsd: Number.NaN,
      materialMarkupPct: Number.NaN,
      salesTaxPct: Number.NaN,
    })
    expect(Number.isFinite(nanBom.grandTotalUsd)).toBe(true)
    expect(nanBom.grandTotalUsd).toBeGreaterThan(0)

    // R7-CON-02: CSV escaping quotes fields containing \r
    const schedWithCr = buildHvacSchedule({
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      r1: {
        id: 'r1',
        type: 'zone',
        parentId: 'level_0',
        name: 'Living\rRoom',
        polygon: [[0, 0], [5, 0], [5, 4], [0, 4]],
      },
    })
    expect(formatHvacScheduleCsv(schedWithCr)).toContain('"Living\rRoom"')
    const bomWithCr = {
      ...negBom,
      lines: negBom.lines.map((l, idx) => (idx === 0 ? { ...l, item: 'Unit\rA' } : l)),
    }
    expect(formatHvacBomCsv(bomWithCr)).toContain('"Unit\rA"')
  })

  test('R7-BUG-05 & R7-OPT-01: Multi-story exteriorWallSqft uses per-level heights and schedule/audit resist NaN node fields', () => {
    const twoStory: Record<string, SceneNodeLike> = {
      l0: { id: 'l0', type: 'level', level: 0, elevation: 0, height: 3.0 },
      l1: { id: 'l1', type: 'level', level: 1, elevation: 3.0, height: 2.4 },
      w0a: { id: 'w0a', type: 'wall', parentId: 'l0', start: [0, 0], end: [10, 0], height: 3.0 },
      w0b: { id: 'w0b', type: 'wall', parentId: 'l0', start: [10, 0], end: [10, 10], height: 3.0 },
      w1a: { id: 'w1a', type: 'wall', parentId: 'l1', start: [0, 0], end: [10, 0], height: 2.4 },
      w1b: { id: 'w1b', type: 'wall', parentId: 'l1', start: [10, 0], end: [10, 10], height: 2.4 },
    }
    const sched = buildHvacSchedule(twoStory)
    // True exterior wall area = 40m * 3.28084 * (3.0 + 2.4) * 3.28084 = 2325.00 sqft -> 85% net = 1976.25 sqft
    expect(sched.insulation.wallNetSqft).toBeCloseTo(1976.25, 0)

    // R7-OPT-01: NaN node metrics must never poison schedule totals or crash auditSceneHvac
    const nanScene: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      eq1: {
        id: 'eq1',
        type: 'hvac:equipment',
        equipmentKind: 'heat-pump-condenser',
        coolingTons: Number.NaN,
        gasBtuh: Number.NaN,
        parentId: 'level_0',
      },
      t1: {
        id: 't1',
        type: 'hvac:terminal',
        terminalKind: 'supply-ceiling-diffuser',
        designCfm: Number.NaN,
        position: [Number.NaN, Number.NaN, Number.NaN],
        parentId: 'level_0',
      },
      t_ret: {
        id: 't_ret',
        type: 'hvac:terminal',
        terminalKind: 'return-grille',
        position: [Number.NaN, Number.NaN, Number.NaN],
        roomName: 'Living Room',
        parentId: 'level_0',
      },
      d1: {
        id: 'd1',
        type: 'hvac:duct-run',
        system: 'supply-branch',
        shape: 'round',
        diameter: Number.NaN,
        width: Number.NaN,
        height: Number.NaN,
        airflowCfm: Number.NaN,
        insulationR: Number.NaN,
        path: [
          [0, 2.8, 0],
          [3, 2.8, 0],
        ],
        parentId: 'level_0',
      },
    }
    const nanSched = buildHvacSchedule(nanScene)
    expect(Number.isFinite(nanSched.installedCoolingTons)).toBe(true)
    expect(Number.isFinite(nanSched.installedSupplyCfm)).toBe(true)
    expect(Number.isFinite(nanSched.totalFurnaceGasBtuh)).toBe(true)

    const nanAudit = auditSceneHvac(nanScene)
    expect(Number.isFinite(nanAudit.errorCount)).toBe(true)
    expect(nanAudit.findings.every((f) => !f.title.includes('NaN'))).toBe(true)
  })
})
