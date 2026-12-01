import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { hvacAgentOperations } from '../agent-operations'
import { hvacAgentTools } from '../agent-tools'
import { auditSceneHvac } from '../imc/audit'
import { planHvacAutoPopulate } from '../imc/autopopulate'

function makeBlueprintScene(opts: { includePrimaryHvac?: boolean; includeExteriorCleanout?: boolean } = {}) {
  const includePrimary = opts.includePrimaryHvac ?? true
  const lvlChildren = ['w1', 'w2', 'w3', 'w4', 'z1']
  const nodes: Record<string, any> = {
    site_1: { id: 'site_1', type: 'site', children: ['bldg_1'] },
    bldg_1: { id: 'bldg_1', type: 'building', parentId: 'site_1', children: ['lvl_1'] },
    lvl_1: { id: 'lvl_1', type: 'level', parentId: 'bldg_1', level: 0, height: 3.2, children: lvlChildren },
    w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [8, 0], height: 3.2, thickness: 0.2 },
    w2: { id: 'w2', type: 'wall', parentId: 'lvl_1', start: [8, 0], end: [8, 6], height: 3.2, thickness: 0.2 },
    w3: { id: 'w3', type: 'wall', parentId: 'lvl_1', start: [8, 6], end: [0, 6], height: 3.2, thickness: 0.2 },
    w4: { id: 'w4', type: 'wall', parentId: 'lvl_1', start: [0, 6], end: [0, 0], height: 3.2, thickness: 0.2 },
    z1: {
      id: 'z1',
      type: 'zone',
      parentId: 'lvl_1',
      name: 'Living Room',
      polygon: [
        [0, 0],
        [8, 0],
        [8, 6],
        [0, 6],
      ],
    },
  }
  if (includePrimary) {
    lvlChildren.push('eq_bp')
    nodes.eq_bp = {
      id: 'eq_bp',
      type: 'hvac:equipment',
      name: 'Blueprint Ceiling Cassette #1 (Sheet A2.60)',
      parentId: 'lvl_1',
      equipmentKind: 'mini-split-indoor',
      position: [4, 3.05, 3],
      coolingTons: 1.5,
      airflowCfm: 600,
    }
  }
  if (opts.includeExteriorCleanout) {
    // Exterior plumbing cleanout 1.6m off the West wall (outside old 1.5m 1D wall-filter,
    // yet only 0.65m Euclidean from a condenser placed at x = -0.95).
    lvlChildren.push('plb_co_ext')
    nodes.plb_co_ext = {
      id: 'plb_co_ext',
      type: 'plumbing:fixture',
      name: 'Exterior Cleanout',
      parentId: 'lvl_1',
      fixtureKind: 'cleanout',
      position: [-1.6, 0.2, 3.0],
    }
  }
  return nodes
}

describe('HVAC Blueprint-Preservation, Schema Aliases & 2D Condenser Clearance', () => {
  test('preserveBlueprintLayout skips duplicate autopopulate when explicit blueprint HVAC nodes exist', () => {
    const nodes = makeBlueprintScene()
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '3B',
      systemType: 'split-heat-pump',
      preserveBlueprintLayout: true,
    })
    expect(plan.equipment.length).toBe(0)
    expect(plan.plenums.length).toBe(0)
    expect(plan.terminals.length).toBe(0)
    expect(plan.ductRuns.length).toBe(0)
    expect(plan.summary).toContain('Blueprint layout preserved')
  })

  test('hvac_autopopulate with preserveBlueprintLayout:true preserves nodes even when clearExisting is omitted or true', () => {
    const nodes = makeBlueprintScene()
    const resDefault = hvacAgentOperations.hvac_autopopulate(
      nodes,
      { levelId: 'lvl_1', climateZone: '3B', preserveBlueprintLayout: true },
      { activeLevelId: 'lvl_1' },
    )
    expect(resDefault.changes.delete?.length ?? 0).toBe(0)
    expect(resDefault.changes.create?.length ?? 0).toBe(0)
    expect(resDefault.result.summary).toContain('Blueprint layout preserved')

    const resExplicitClear = hvacAgentOperations.hvac_autopopulate(
      nodes,
      { levelId: 'lvl_1', climateZone: '3B', clearExisting: true, preserveBlueprintLayout: true },
      { activeLevelId: 'lvl_1' },
    )
    expect(resExplicitClear.changes.delete?.length ?? 0).toBe(0)
    expect(resExplicitClear.changes.create?.length ?? 0).toBe(0)
    expect(resExplicitClear.result.summary).toContain('Blueprint layout preserved')
  })

  test('hvac_autopopulate with clearExisting:false preserves blueprint HVAC by default, while preserveBlueprintLayout:false allows additive populate', () => {
    const nodes = makeBlueprintScene()
    const preserved = hvacAgentOperations.hvac_autopopulate(
      nodes,
      { levelId: 'lvl_1', climateZone: '3B', clearExisting: false },
      { activeLevelId: 'lvl_1' },
    )
    expect(preserved.changes.create?.length ?? 0).toBe(0)
    expect(preserved.result.summary).toContain('Blueprint layout preserved')

    const additive = hvacAgentOperations.hvac_autopopulate(
      nodes,
      { levelId: 'lvl_1', climateZone: '3B', clearExisting: false, preserveBlueprintLayout: false },
      { activeLevelId: 'lvl_1' },
    )
    expect(additive.changes.delete?.length ?? 0).toBe(0)
    expect(additive.result.equipmentCount).toBeGreaterThan(0)
  })

  test('lone auxiliary smart-thermostat does not block autopopulate under preserveBlueprintLayout', () => {
    const nodes = makeBlueprintScene({ includePrimaryHvac: false })
    nodes.lvl_1.children.push('tstat_only')
    nodes.tstat_only = {
      id: 'tstat_only',
      type: 'hvac:terminal',
      name: 'Hallway Thermostat',
      parentId: 'lvl_1',
      terminalKind: 'smart-thermostat',
      position: [4, 1.5, 0.2],
    }
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '3B',
      preserveBlueprintLayout: true,
    })
    expect(plan.equipment.length).toBeGreaterThan(0)
  })

  test('hvacAgentTools Zod schemas preserve preserveBlueprintLayout and normalize systemType aliases', () => {
    const autoTool = hvacAgentTools.tools.find((t) => t.name === 'hvac_autopopulate')
    const loadsTool = hvacAgentTools.tools.find((t) => t.name === 'hvac_calculate_loads')
    expect(autoTool).toBeDefined()
    expect(loadsTool).toBeDefined()

    const autoSchema = z.object(autoTool!.input)
    const parsedAuto = autoSchema.parse({
      levelId: 'lvl_1',
      systemType: 'heat-pump-split',
      clearExisting: false,
      preserveBlueprintLayout: false,
    })
    expect(parsedAuto.systemType).toBe('split-heat-pump')
    expect(parsedAuto.preserveBlueprintLayout).toBe(false)

    const parsedMini = autoSchema.parse({ systemType: 'mini-split' })
    expect(parsedMini.systemType).toBe('mini-split-multizone')

    const loadsSchema = z.object(loadsTool!.input)
    const parsedLoads = loadsSchema.parse({ systemType: 'gas-furnace-split' })
    expect(parsedLoads.systemType).toBe('split-gas-furnace')

    const loadRes = hvacAgentOperations.hvac_calculate_loads(makeBlueprintScene({ includePrimaryHvac: false }), {
      climateZone: '3B',
      systemType: 'heat-pump-split',
    })
    expect(loadRes.result.equipmentRec.furnaceInputBtuh).toBe(0)
    expect(loadRes.result.equipmentRec.minHspf2).toBeGreaterThan(0)
  })

  test('systemType aliases normalize cleanly without breaking zoning or leaving invalid fallback strings', () => {
    const nodes = makeBlueprintScene({ includePrimaryHvac: false })
    const plan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '3B',
      systemType: 'heat-pump-split',
    })
    expect(plan.systemType).toBe('split-heat-pump')
    expect(plan.equipment.length).toBeGreaterThan(0)

    const fallbackPlan = planHvacAutoPopulate(nodes, {
      levelId: 'lvl_1',
      climateZone: '3B',
      systemType: 'unknown-legacy-type' as any,
    })
    expect(fallbackPlan.systemType).toBe('split-heat-pump')
  })

  test('ground-story condenser placement enforces 2D Euclidean plumbing clearance (> 1.5m from exterior cleanout)', () => {
    const nodes = makeBlueprintScene({ includePrimaryHvac: false, includeExteriorCleanout: true })
    const res = hvacAgentOperations.hvac_autopopulate(
      nodes,
      { levelId: 'lvl_1', climateZone: '3B', systemType: 'split-heat-pump' },
      { activeLevelId: 'lvl_1' },
    )
    const simulated: Record<string, any> = { ...nodes }
    for (const c of res.changes.create ?? []) {
      simulated[(c.node as any).id] = c.node
    }
    const condenser = Object.values(simulated).find(
      (n) => n.type === 'hvac:equipment' && (n.equipmentKind === 'heat-pump-condenser' || n.equipmentKind === 'mini-split-outdoor'),
    )
    expect(condenser).toBeDefined()
    const dist2d = Math.hypot(condenser.position[0] - -1.6, condenser.position[2] - 3.0)
    expect(dist2d).toBeGreaterThanOrEqual(1.5)

    const audit = auditSceneHvac(simulated, { climateZone: '3B' })
    const plumbClearFindings = audit.findings.filter((f) => JSON.stringify(f).toLowerCase().includes('plumbing'))
    expect(plumbClearFindings.length).toBe(0)
  })
})
