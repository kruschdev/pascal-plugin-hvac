import { describe, expect, test } from 'bun:test'
import { Mesh, MeshStandardMaterial } from 'three'
import { hvacAgentOperations } from '../agent-operations'
import { hvacAgentTools } from '../agent-tools'
import { buildHvacEquipmentCad } from '../cad/equipment'
import { buildHvacTerminalCad } from '../cad/terminals'
import { auditSceneHvac } from '../imc/audit'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import { HVAC_PLUGIN_ID, HVAC_PLUGIN_VERSION, HVAC_SCHEDULE_VIEW_ID } from '../imc/constants'
import {
  countDetectedFurnishingHvacItems,
  detectFurnishingHvacItems,
  inferCatalogOrFurnishingHvacRole,
} from '../imc/furnishings-interop'
import { buildHvacBom } from '../imc/pricing'
import {
  isOpenConceptLivingKitchenRoom,
  pathCrossesAnyPolygon2D,
  pointInPolygon2D,
  roomHasKitchenZone,
} from '../imc/routing'
import { HvacDuctRunNode, buildHvacDuctRunGeometry, getHvacDuctRunPorts } from '../nodes/duct-run'
import { HvacEquipmentNode, getHvacEquipmentPorts } from '../nodes/equipment'
import { HvacTerminalNode, buildHvacTerminalFloorplan, getHvacTerminalPorts } from '../nodes/terminal'

function makeHouseWithGarageAndOpenKitchen() {
  return {
    level_1: { id: 'level_1', type: 'level', name: 'Main Floor', height: 2.8, elevation: 0, parentId: 'bldg_1' },
    wall_n: { id: 'wall_n', type: 'wall', parentId: 'level_1', start: [0, 0], end: [12, 0], thickness: 0.15, height: 2.8 },
    wall_s: { id: 'wall_s', type: 'wall', parentId: 'level_1', start: [0, 8], end: [12, 8], thickness: 0.15, height: 2.8 },
    wall_w: { id: 'wall_w', type: 'wall', parentId: 'level_1', start: [0, 0], end: [0, 8], thickness: 0.15, height: 2.8 },
    wall_e: { id: 'wall_e', type: 'wall', parentId: 'level_1', start: [12, 0], end: [12, 8], thickness: 0.15, height: 2.8 },
    wall_g: { id: 'wall_g', type: 'wall', parentId: 'level_1', start: [8, 0], end: [8, 8], thickness: 0.15, height: 2.8 },
    zone_open: {
      id: 'zone_open',
      type: 'zone',
      name: 'Open Living, Dining & Kitchen',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
    },
    zone_garage: {
      id: 'zone_garage',
      type: 'zone',
      name: '2-Car Garage',
      parentId: 'level_1',
      polygon: [
        [8, 0],
        [12, 0],
        [12, 8],
        [8, 8],
      ],
    },
  }
}

describe('v0.2.1 Publish-Readiness Audit Fixes & Furnishings/Catalog Grate Interop', () => {
  test('BUG-01: Open-concept Living & Kitchen hosts IMC 601.5 return grille with 0 errors and zero garage grates', () => {
    expect(isOpenConceptLivingKitchenRoom('Open Living, Dining & Kitchen', 'kitchen')).toBe(true)
    expect(isOpenConceptLivingKitchenRoom('Kitchen', 'kitchen')).toBe(false)

    const scene = makeHouseWithGarageAndOpenKitchen()
    const plan = planHvacAutoPopulate(scene as never, { levelId: 'level_1', plenumLocation: 'attic' })
    expect(plan.terminals.some((t) => t.terminalKind === 'return-grille')).toBe(true)
    expect(plan.summary).not.toContain('—')

    const full: Record<string, unknown> = { ...scene }
    for (const eq of plan.equipment) full[eq.id] = { ...eq, type: 'hvac:equipment', parentId: 'level_1', visible: true }
    for (const pl of plan.plenums) full[pl.id] = { ...pl, type: 'hvac:plenum', parentId: 'level_1', visible: true }
    for (const tm of plan.terminals) full[tm.id] = { ...tm, type: 'hvac:terminal', parentId: 'level_1', visible: true }
    for (const dr of plan.ductRuns) full[dr.id] = { ...dr, type: 'hvac:duct-run', parentId: 'level_1', visible: true }

    const audit = auditSceneHvac(full as never, { codeEdition: 'IMC-2021', climateZone: '4A', occupancy: 'residential' })
    expect(audit.errorCount).toBe(0)

    const garagePoly = scene.zone_garage.polygon as unknown as ReadonlyArray<readonly [number, number]>
    for (const tm of plan.terminals) {
      expect(pointInPolygon2D(tm.position[0], tm.position[2], garagePoly)).toBe(false)
    }
  })

  test('GARAGE-ISO: auditSceneHvac flags supply or transfer grate placed inside an attached garage', () => {
    const scene: Record<string, unknown> = {
      ...makeHouseWithGarageAndOpenKitchen(),
      hvacterm_bad_garage: {
        id: 'hvacterm_bad_garage',
        type: 'hvac:terminal',
        parentId: 'level_1',
        name: 'Garage Floor Supply Grate',
        terminalKind: 'supply-floor-register',
        position: [10, 0.02, 4],
        roomName: '2-Car Garage',
        designCfm: 110,
        neckSizeIn: 6,
      },
    }
    const audit = auditSceneHvac(scene as never)
    expect(
      audit.findings.some(
        (f) => f.severity === 'error' && f.codeRef.includes('IRC R302.5') && f.nodeIds.includes('hvacterm_bad_garage'),
      ),
    ).toBe(true)
  })

  test('BUG-02: packaged rooftop-package-unit exposes supply-out and return-in HVAC duct ports', () => {
    const rtu = HvacEquipmentNode.parse({
      id: 'hvaceq_rtu1',
      type: 'hvac:equipment',
      equipmentKind: 'rooftop-package-unit',
      position: [4, 3.5, 4],
      rotation: 0,
    })
    const ports = getHvacEquipmentPorts(rtu)
    expect(ports.length).toBe(2)
    expect(ports.map((p) => p.id)).toEqual(['supply-out', 'return-in'])
    expect(ports.every((p) => p.system === 'hvac')).toBe(true)
  })

  test('BUG-03: terminal ports & 2D footprint match CAD for return-grille, mini-split-wall-head, and transfer-grille', () => {
    const ret = HvacTerminalNode.parse({
      id: 'hvacterm_ret',
      type: 'hvac:terminal',
      terminalKind: 'return-grille',
      position: [3, 2.76, 3],
    })
    const retPorts = getHvacTerminalPorts(ret)
    expect(retPorts[0]?.direction).toEqual([0, 1, 0])
    const fp = buildHvacTerminalFloorplan(ret, {} as never)
    const poly = fp.kind === 'group' ? fp.children.find((c) => c.kind === 'polygon') : undefined
    expect(poly?.kind).toBe('polygon')
    if (poly && poly.kind === 'polygon') {
      const xs = poly.points.map((p) => p[0])
      const zs = poly.points.map((p) => p[1])
      expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(0.54, 2)
      expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(0.54, 2)
    }

    const ms = HvacTerminalNode.parse({
      id: 'hvacterm_ms',
      type: 'hvac:terminal',
      terminalKind: 'mini-split-wall-head',
      position: [2, 2.15, 0.2],
      neckSizeIn: 0,
    })
    const msPorts = getHvacTerminalPorts(ms)
    expect(msPorts.length).toBe(1)
    expect(msPorts[0]?.system).toBe('refrigerant')
    expect(msPorts[0]?.diameter).toBe(2)

    const tr = HvacTerminalNode.parse({
      id: 'hvacterm_tr',
      type: 'hvac:terminal',
      terminalKind: 'transfer-grille',
      position: [2, 2.25, 2],
    })
    expect(getHvacTerminalPorts(tr)).toEqual([])
  })

  test('BUG-05 & OPT-01: hvac_place_equipment/terminal respect position[1]=0 and compute aux-strip/0-ton accurately', () => {
    const scene = makeHouseWithGarageAndOpenKitchen()
    const dehum = hvacAgentOperations.hvac_place_equipment(
      scene as never,
      { levelId: 'level_1', equipmentKind: 'dehumidifier-whole-house', position: [2, 0, 2] },
      { activeLevelId: 'level_1' },
    )
    const dehumNode = dehum.changes.create![0]!.node as unknown as { position: number[]; electricalDemand: { breakerAmps: number } }
    expect(dehumNode.position[1]).toBe(0)

    const ahuHighStrip = hvacAgentOperations.hvac_place_equipment(
      scene as never,
      { levelId: 'level_1', equipmentKind: 'air-handler', position: [2, 0, 2], coolingTons: 3, heatStripKw: 20 },
      { activeLevelId: 'level_1' },
    )
    const ahuNode = ahuHighStrip.changes.create![0]!.node as unknown as { heatingBtuh: number; hspf2: number }
    expect(ahuNode.heatingBtuh).toBe(Math.round(20 * 3412))

    const ahuAcOnly = hvacAgentOperations.hvac_place_equipment(
      scene as never,
      { levelId: 'level_1', equipmentKind: 'air-handler', position: [2, 0, 2], coolingTons: 3, heatStripKw: 0 },
      { activeLevelId: 'level_1' },
    )
    const acOnlyNode = ahuAcOnly.changes.create![0]!.node as unknown as { heatingBtuh: number; hspf2: number }
    expect(acOnlyNode.heatingBtuh).toBe(0)
    expect(acOnlyNode.hspf2).toBe(0)

    const f80HeatOnly = hvacAgentOperations.hvac_place_equipment(
      scene as never,
      { levelId: 'level_1', equipmentKind: 'gas-furnace-80', position: [2, 0, 2], coolingTons: 0, gasBtuh: 80000 },
      { activeLevelId: 'level_1' },
    )
    const f80Node = f80HeatOnly.changes.create![0]!.node as unknown as { hasSecondaryDrainPan: boolean; hasFloatSwitch: boolean }
    expect(f80Node.hasSecondaryDrainPan).toBe(false)
    expect(f80Node.hasFloatSwitch).toBe(false)

    const floorRet = hvacAgentOperations.hvac_place_terminal(
      scene as never,
      { levelId: 'level_1', terminalKind: 'return-grille', position: [2, 0, 2] },
      { activeLevelId: 'level_1' },
    )
    expect((floorRet.changes.create![0]!.node as unknown as { position: number[] }).position[1]).toBe(0)
  })

  test('OPT-02 & CON-03: hvac_route_duct respects occupancy/system caps and keeps condensate width/height >= 2', () => {
    const scene = makeHouseWithGarageAndOpenKitchen()
    const resTrunk = hvacAgentOperations.hvac_route_duct(
      scene as never,
      { levelId: 'level_1', from: [1, 2.5, 1], to: [6, 2.5, 1], system: 'supply-trunk', shape: 'rectangular', airflowCfm: 1400, occupancy: 'residential' },
      { activeLevelId: 'level_1' },
    )
    const commTrunk = hvacAgentOperations.hvac_route_duct(
      scene as never,
      { levelId: 'level_1', from: [1, 2.5, 1], to: [6, 2.5, 1], system: 'supply-trunk', shape: 'rectangular', airflowCfm: 1400, occupancy: 'commercial' },
      { activeLevelId: 'level_1' },
    )
    const resNode = resTrunk.changes.create![0]!.node as unknown as { width: number; height: number }
    const commNode = commTrunk.changes.create![0]!.node as unknown as { width: number; height: number }
    expect(commNode.width * commNode.height).toBeLessThanOrEqual(resNode.width * resNode.height)

    const cond = hvacAgentOperations.hvac_route_duct(
      scene as never,
      { levelId: 'level_1', from: [2, 1.0, 2], to: [0, 0.2, 2], system: 'condensate-drain' },
      { activeLevelId: 'level_1' },
    )
    const condNode = cond.changes.create![0]!.node as unknown as { width: number; height: number; diameter: number }
    expect(condNode.diameter).toBe(0.75)
    expect(condNode.width).toBeGreaterThanOrEqual(2)
    expect(condNode.height).toBeGreaterThanOrEqual(2)
  })

  test('OPT-04 & FEAT-03: rectangular duct ports use Huebscher De, skip coincident vertices, and xrayDuct clones transparent emissive materials', () => {
    const rectDuct = HvacDuctRunNode.parse({
      id: 'hvacduct_rect',
      type: 'hvac:duct-run',
      shape: 'rectangular',
      width: 24,
      height: 12,
      diameter: 6,
      path: [
        [0, 3, 0],
        [0, 3, 0],
        [4, 3, 0],
      ],
      xrayDuct: true,
    })
    const ports = getHvacDuctRunPorts(rectDuct)
    expect(ports[0]!.diameter).toBeGreaterThan(16)
    expect(ports[0]!.direction).toEqual([-1, 0, 0])

    const grp = buildHvacDuctRunGeometry(rectDuct, {} as never)
    let foundXrayMesh = false
    grp.traverse((obj) => {
      if (obj instanceof Mesh && obj.material instanceof MeshStandardMaterial) {
        expect(obj.material.depthTest).toBe(false)
        expect(obj.material.depthWrite).toBe(false)
        expect(obj.material.transparent).toBe(true)
        foundXrayMesh = true
      }
    })
    expect(foundXrayMesh).toBe(true)
  })

  test('FEAT-02: Furnishings & Catalog SKU grate/condenser/range interop adopts roughInOnly, routes ducts, supports syncOnly & autoConnect', () => {
    // Classifier positive & negative guards
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'f1',
        type: 'furnishings:item',
        itemKind: 'vent-grate-floor-brass',
        name: '4"x10" Architectural Floor Supply Register Grate',
      })?.role,
    ).toBe('terminal')
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'c1',
        type: 'catalog:sku-item',
        sku: 'HC-672-12X6',
        customTrade: 'hvac',
        customRecipeId: 'hvac-supply-register',
        name: 'Hart & Cooley 12" x 6" White Sidewall Supply Air Register',
      })?.role,
    ).toBe('terminal')
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'bad_spk',
        type: 'furnishings:item',
        itemKind: 'soundbar-dolby',
        name: 'Dolby Soundbar w/ Acoustic Grille',
      }),
    ).toBeNull()
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'bad_win',
        type: 'catalog:sku-item',
        sku: 'AND-ROUND-24',
        customTrade: 'fenestration',
        name: 'Andersen Window w/ Cross Grille',
      }),
    ).toBeNull()

    const scene: Record<string, unknown> = {
      ...makeHouseWithGarageAndOpenKitchen(),
      frnitm_grate1: {
        id: 'frnitm_grate1',
        type: 'furnishings:item',
        parentId: 'level_1',
        itemKind: 'vent-grate-floor-brass',
        name: 'Brass Floor Register Grate',
        position: [2.5, 0, 2.5],
        rotation: 0,
      },
      frnitm_ret1: {
        id: 'frnitm_ret1',
        type: 'furnishings:item',
        parentId: 'level_1',
        itemKind: 'vent-grille-return-flush',
        name: 'Flush Architectural Return Grille',
        position: [4.5, 2.75, 4.5],
        rotation: 0,
      },
      sku_range1: {
        id: 'sku_range1',
        type: 'catalog:sku-item',
        parentId: 'level_1',
        sku: 'GE-PGS930YPFS',
        customTrade: 'fixtures',
        customRecipeId: 'appliance-range-30in',
        name: 'GE Profile 30" Gas Range',
        position: [1.5, 0, 6.8],
        rotation: 0,
      },
      sku_cond1: {
        id: 'sku_cond1',
        type: 'catalog:sku-item',
        parentId: 'level_1',
        sku: 'CAR-24ACC636',
        customTrade: 'hvac',
        customRecipeId: 'hvac-condenser-unit',
        name: 'Carrier 3-Ton Outdoor Condenser',
        position: [-0.95, 0, 3.0],
        rotation: Math.PI,
      },
    }

    const beforeStats = countDetectedFurnishingHvacItems(scene as never, 'level_1')
    expect(beforeStats.total).toBe(4)
    expect(beforeStats.unlinked).toBe(4)

    const plan = planHvacAutoPopulate(scene as never, { levelId: 'level_1', plenumLocation: 'attic' })
    const linkedFloor = plan.terminals.find((t) => t.furnishingSourceId === 'frnitm_grate1')
    const linkedRet = plan.terminals.find((t) => t.furnishingSourceId === 'frnitm_ret1')
    const linkedCond = plan.equipment.find((e) => e.furnishingSourceId === 'sku_cond1')
    const linkedHood = plan.equipment.find((e) => e.furnishingSourceId === 'sku_range1')
    expect(linkedFloor?.roughInOnly).toBe(true)
    expect(linkedRet?.roughInOnly).toBe(true)
    expect(linkedCond?.roughInOnly).toBe(true)
    expect(linkedCond?.catalogSku).toBe('CAR-24ACC636')
    expect(linkedHood?.equipmentKind).toBe('range-hood')
    expect(linkedHood?.position[0]).toBeCloseTo(1.5, 1)

    // Verify roughInOnly CAD builds lightweight boot/stub meshes
    expect(buildHvacTerminalCad({ terminalKind: 'supply-floor-register', roughInOnly: true }).children.length).toBe(1)
    expect(buildHvacEquipmentCad({ equipmentKind: 'heat-pump-condenser', roughInOnly: true }).children.length).toBe(2)

    // Apply plan + add a new Catalog Hart & Cooley register -> incremental syncOnly links only the new one
    const populated: Record<string, unknown> = { ...scene }
    for (const eq of plan.equipment) populated[eq.id] = { ...eq, type: 'hvac:equipment', parentId: 'level_1', visible: true }
    for (const pl of plan.plenums) populated[pl.id] = { ...pl, type: 'hvac:plenum', parentId: 'level_1', visible: true }
    for (const tm of plan.terminals) populated[tm.id] = { ...tm, type: 'hvac:terminal', parentId: 'level_1', visible: true }
    for (const dr of plan.ductRuns) populated[dr.id] = { ...dr, type: 'hvac:duct-run', parentId: 'level_1', visible: true }

    populated.sku_hc_new = {
      id: 'sku_hc_new',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      sku: 'HC-672-12X6',
      customTrade: 'hvac',
      customRecipeId: 'hvac-supply-register',
      name: 'Hart & Cooley 12"x6" Sidewall Supply Register',
      position: [6.0, 2.25, 0.15],
      rotation: 0,
    }
    const syncOutcome = hvacAgentOperations.hvac_autopopulate(
      populated as never,
      { levelId: 'level_1', syncOnly: true },
      { activeLevelId: 'level_1' },
    )
    expect(syncOutcome.changes.delete).toBeUndefined()
    expect(syncOutcome.result.terminalCount).toBe(1)
    expect(syncOutcome.result.ductRunCount).toBe(1)

    // BOM prices roughInOnly items as mechanical boot/rough-in without double-counting
    const bom = buildHvacBom(populated as never, { includeInsulation: false })
    expect(bom.lines.some((l) => l.item.includes('Rough-In Boot & Collar'))).toBe(true)

    // Manual autoConnect routes branch duct on place
    const placed = hvacAgentOperations.hvac_place_terminal(
      populated as never,
      { levelId: 'level_1', terminalKind: 'supply-ceiling-diffuser', position: [3.2, 2.75, 5.5], autoConnect: true },
      { activeLevelId: 'level_1' },
    )
    expect(placed.result.connectedDuctRunCount).toBe(1)
    expect(placed.changes.create?.length).toBe(2)
  })

  test('CON-01 & CON-02: shared constants match package version 0.2.1 and hvac_generate_schedule aligns includeInsulation=true', () => {
    expect(HVAC_PLUGIN_ID).toBe('krusch:hvac')
    expect(HVAC_SCHEDULE_VIEW_ID).toBe('krusch:hvac:schedule')
    expect(HVAC_PLUGIN_VERSION).toBe('0.2.1')
    expect(hvacAgentTools.version).toBe('0.2.1')

    const scene = makeHouseWithGarageAndOpenKitchen()
    const sched = hvacAgentOperations.hvac_generate_schedule(scene as never, {})
    expect(sched.result.bom.lines.some((l) => l.category === 'IECC Insulation')).toBe(true)
  })

  test('IRC R302.5.2: pathCrossesAnyPolygon2D catches segment crossings & audit flags non-metallic ducts penetrating garage', () => {
    const garagePoly: Array<readonly [number, number]> = [
      [8, 0],
      [12, 0],
      [12, 8],
      [8, 8],
    ]
    // Endpoints are outside [8..12], yet the segment passes straight through the garage!
    expect(
      pathCrossesAnyPolygon2D(
        [
          [7, 0.5, 4],
          [13, 0.5, 4],
        ],
        [garagePoly],
      ),
    ).toBe(true)
    expect(
      pathCrossesAnyPolygon2D(
        [
          [2, 2.5, 4],
          [6, 2.5, 4],
        ],
        [garagePoly],
      ),
    ).toBe(false)

    const base = makeHouseWithGarageAndOpenKitchen()
    const flexThroughGarage = {
      ...base,
      duct_bad_flex: {
        id: 'duct_bad_flex',
        type: 'hvac:duct-run',
        parentId: 'level_1',
        name: 'Flex Supply Through Garage',
        system: 'supply-branch',
        shape: 'round',
        material: 'flex-r8',
        width: 8,
        height: 8,
        diameter: 8,
        path: [
          [7.5, 2.4, 4],
          [12.2, 2.4, 4],
        ],
      },
    }
    const auditBad = auditSceneHvac(flexThroughGarage as never, { climateZone: '4A' })
    expect(auditBad.findings.some((f) => f.severity === 'error' && /IRC R302\.5\.2/i.test(f.codeRef))).toBe(true)

    const steelThroughGarage = {
      ...base,
      duct_ok_steel: {
        id: 'duct_ok_steel',
        type: 'hvac:duct-run',
        parentId: 'level_1',
        name: '26ga Galvanized Trunk Through Garage',
        system: 'supply-trunk',
        shape: 'rectangular',
        material: 'galvanized-sheet',
        width: 16,
        height: 8,
        diameter: 12,
        path: [
          [7.5, 2.4, 4],
          [12.2, 2.4, 4],
        ],
      },
    }
    const auditOk = auditSceneHvac(steelThroughGarage as never, { climateZone: '4A' })
    expect(auditOk.findings.some((f) => /Non-metallic air duct penetrates attached garage/i.test(f.title))).toBe(false)
  })

  test('Phase 4 Carbon Re-Audit Pass 1: wall-hosted Euler items, compound hood/transfer labels, syncOnly range/exhaust/prohibited return, & roomHasKitchenZone', () => {
    // Explicit HVAC compound labels must not be blocked by cabinet/door heuristics
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'hood_uc',
        type: 'cabinet',
        name: '30" Under-Cabinet Range Hood',
      })?.role,
    ).toBe('equipment')
    expect(
      inferCatalogOrFurnishingHvacRole({
        id: 'tg_door',
        type: 'item',
        name: 'Over-Door Transfer Grille',
      })?.role,
    ).toBe('terminal')

    // Wall-hosted node + Euler tuple rotation transforms to level XZ & preserves yaw
    const wallHostedScene = {
      level_1: { id: 'level_1', type: 'level', height: 2.8 },
      wall_a: { id: 'wall_a', type: 'wall', parentId: 'level_1', start: [2, 4], end: [6, 4], thickness: 0.15, height: 2.8 },
      grate_on_wall: {
        id: 'grate_on_wall',
        type: 'furnishings:item',
        parentId: 'wall_a',
        itemKind: 'vent-grate-wall-linear',
        name: 'Linear Wall Grate',
        position: [1.5, 2.2, 0.1],
        rotation: [0, 0.5, 0],
      },
    }
    const detected = detectFurnishingHvacItems(wallHostedScene as never, 'level_1')
    expect(detected).toHaveLength(1)
    expect(detected[0]!.position[0]).toBeCloseTo(3.5, 2)
    expect(detected[0]!.position[1]).toBeCloseTo(2.2, 2)
    expect(detected[0]!.position[2]).toBeCloseTo(4.1, 2)
    expect(detected[0]!.rotation).not.toBe(0)

    // roomHasKitchenZone & isOpenConceptLivingKitchenRoom handle rawCategory='living'
    expect(roomHasKitchenZone({ name: 'Open Living & Kitchen', category: 'living' })).toBe(true)
    expect(isOpenConceptLivingKitchenRoom('Open Living & Kitchen', 'living')).toBe(true)

    // syncOnly handles kitchen-range (synthesizes vented range-hood + exhaust-duct) and rejects return-grille in bathroom
    const syncScene: Record<string, unknown> = {
      ...makeHouseWithGarageAndOpenKitchen(),
      zone_bath: {
        id: 'zone_bath',
        type: 'zone',
        name: 'Guest Bath',
        parentId: 'level_1',
        polygon: [[6, 0], [8, 0], [8, 3], [6, 3]],
      },
      sku_range_sync: {
        id: 'sku_range_sync',
        type: 'catalog:sku-item',
        parentId: 'level_1',
        sku: 'GE-PGS930YPFS',
        customRecipeId: 'appliance-range-30in',
        name: 'GE Gas Range',
        position: [1.5, 0, 6.8],
        rotation: 0,
      },
      bad_bath_return: {
        id: 'bad_bath_return',
        type: 'furnishings:item',
        parentId: 'level_1',
        itemKind: 'vent-grille-return-flush',
        name: 'Bathroom Return Grille',
        position: [7, 2.75, 1.5],
        rotation: 0,
      },
    }
    const syncPlan = planHvacAutoPopulate(syncScene as never, { levelId: 'level_1', syncOnly: true })
    expect(syncPlan.equipment.some((e) => e.equipmentKind === 'range-hood')).toBe(true)
    expect(syncPlan.ductRuns.some((d) => d.system === 'exhaust-duct')).toBe(true)
    expect(syncPlan.terminals.some((t) => t.furnishingSourceId === 'bad_bath_return')).toBe(false)
  })

  test('Phase 4 Carbon Re-Audit Pass 2: minY sub-slab exclusion, Open Kitchen rejection, 10ft range-hood clearance, mini-split & mid-span autoConnect', () => {
    const garagePoly: Array<readonly [number, number]> = [[8, 0], [12, 0], [12, 8], [8, 8]]
    // Sub-slab crawlspace duct (y = -0.26) must not trigger garage air-space hit when minY = -0.05
    expect(pathCrossesAnyPolygon2D([[7, -0.26, 4], [13, -0.26, 4]], [garagePoly], 0.25, 2.85, -0.05)).toBe(false)
    // Standalone "Open Kitchen" without living/dining/family/great/studio token is NOT exempt
    expect(isOpenConceptLivingKitchenRoom('Open Kitchen', 'kitchen')).toBe(false)
    expect(isOpenConceptLivingKitchenRoom('Open Living, Dining & Kitchen', 'kitchen')).toBe(true)

    // Mid-span trunk projection + crawlspace elevation inheritance in hvac_place_terminal(autoConnect: true)
    const crawlScene: Record<string, unknown> = {
      level_1: { id: 'level_1', type: 'level', height: 2.8 },
      trunk_crawl: {
        id: 'trunk_crawl',
        type: 'hvac:duct-run',
        parentId: 'level_1',
        system: 'supply-trunk',
        shape: 'rectangular',
        material: 'galvanized-sheet',
        width: 18,
        height: 8,
        diameter: 12,
        path: [[0, -0.26, 4], [10, -0.26, 4]],
      },
    }
    const placedCrawl = hvacAgentOperations.hvac_place_terminal(
      crawlScene as never,
      { levelId: 'level_1', terminalKind: 'supply-floor-register', position: [5, 0, 6], autoConnect: true },
      { activeLevelId: 'level_1' },
    )
    const branchNode = placedCrawl.changes.create?.find((c) => (c.node as any).type === 'hvac:duct-run')?.node as any
    expect(branchNode).toBeDefined()
    expect(branchNode.path[0][0]).toBeCloseTo(5, 1) // projected onto mid-span x=5, not endpoint x=0 or x=10!
    expect(branchNode.path[0][1]).toBeCloseTo(-0.26, 2) // inherited crawlspace trunk Y!

    // mini-split-outdoor autoConnect pairs ONLY with mini-split-wall-head, never gas-furnace
    const msScene: Record<string, unknown> = {
      level_1: { id: 'level_1', type: 'level', height: 2.8 },
      furnace_1: { id: 'furnace_1', type: 'hvac:equipment', parentId: 'level_1', equipmentKind: 'gas-furnace-96', position: [2, 0, 2] },
      ms_head_1: { id: 'ms_head_1', type: 'hvac:terminal', parentId: 'level_1', terminalKind: 'mini-split-wall-head', position: [6, 2.2, 4] },
    }
    const placedMs = hvacAgentOperations.hvac_place_equipment(
      msScene as never,
      { levelId: 'level_1', equipmentKind: 'mini-split-outdoor', position: [10, 0, 4], autoConnect: true },
      { activeLevelId: 'level_1' },
    )
    const msLine = placedMs.changes.create?.find((c) => (c.node as any).type === 'hvac:duct-run')?.node as any
    expect(msLine?.sourceNodeId).toBe('ms_head_1')
    expect(msLine?.width).toBe(2)
  })

  test('Phase 4 Carbon Re-Audit Pass 3: gas-furnace-80 condensate BOM parity, compound kitchen-range exemption & unlinked range return clearance', () => {
    // 1. pricing.ts condensateUnitCount respects node.hasSecondaryDrainPan (gas-furnace-80 + AC coil vs heating-only air-handler)
    const furnaceWithCoilScene: Record<string, unknown> = {
      level_1: { id: 'level_1', type: 'level', height: 2.8 },
      eq_furnace80: {
        id: 'eq_furnace80',
        type: 'hvac:equipment',
        parentId: 'level_1',
        equipmentKind: 'gas-furnace-80',
        coolingTons: 3,
        hasSecondaryDrainPan: true,
        position: [2, 0, 2],
      },
      eq_heat_only_ahu: {
        id: 'eq_heat_only_ahu',
        type: 'hvac:equipment',
        parentId: 'level_1',
        equipmentKind: 'air-handler',
        coolingTons: 0,
        hasSecondaryDrainPan: false,
        position: [4, 0, 2],
      },
    }
    const bom = buildHvacBom(furnaceWithCoilScene as never, { includeInsulation: false })
    const panLine = bom.lines.find((l) => l.item.includes('Secondary Condensate Pan'))
    expect(panLine?.quantity).toBe(1)

    // 2. Compound kitchen-range items containing "cabinet" / "microwave" / "door" are not dropped by negative guard
    const slideIn = inferCatalogOrFurnishingHvacRole({
      id: 'item_slidein',
      type: 'cabinet',
      name: 'Slide-In Gas Range (Base Cabinet Cutout)',
      category: 'cabinet',
    })
    expect(slideIn?.role).toBe('kitchen-range')
    const comboRange = inferCatalogOrFurnishingHvacRole({
      id: 'item_combo',
      type: 'item',
      name: 'Double Oven Door Induction Range with Microwave',
    })
    expect(comboRange?.role).toBe('kitchen-range')

    // 3. IMC 601.5 Exception 5 flags return grille < 3.05 m from an unlinked placed kitchen-range even without hvac:equipment range-hood
    const unlinkedRangeScene: Record<string, unknown> = {
      level_1: { id: 'level_1', type: 'level', height: 2.8 },
      z_open: {
        id: 'z_open',
        type: 'zone',
        name: 'Open Living & Kitchen',
        parentId: 'level_1',
        polygon: [[0, 0], [10, 0], [10, 8], [0, 8]],
      },
      item_range: {
        id: 'item_range',
        type: 'item',
        parentId: 'level_1',
        name: '30in Gas Range',
        position: [2.0, 0, 2.0],
        rotation: 0,
      },
      ret_too_close: {
        id: 'ret_too_close',
        type: 'hvac:terminal',
        parentId: 'level_1',
        terminalKind: 'return-grille',
        name: 'Close Return Grille',
        position: [3.2, 2.4, 2.0],
      },
    }
    const auditClose = auditSceneHvac(unlinkedRangeScene as never)
    expect(auditClose.findings.some((f) => f.nodeIds.includes('ret_too_close') && f.codeRef.includes('601.5'))).toBe(true)
  })
})
