import { describe, expect, test } from 'bun:test'
import { Box3, Mesh } from 'three'
import {
  buildDuctRunCad,
  buildHvacEquipmentCad,
  buildHvacPlenumCad,
  buildHvacTerminalCad,
  buildWiredAirHandlerCutawayCad,
} from '../cad'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import type { SceneNodeLike } from '../imc/framing-interop'
import {
  buildAtticRoofEnvelope,
  createHvacLegalCavityContext,
  detectHvacClashes,
  pathClearOfRoof,
  routeCondensateDrain,
  routeHvacDuctRun,
  type HvacObstacle,
} from '../imc/routing'
import { getHvacEquipmentPorts } from '../nodes/equipment'

function hasNonFiniteThreeState(root: { traverse: (fn: (obj: unknown) => void) => void }): boolean {
  let bad = false
  root.traverse((obj) => {
    const o = obj as {
      position?: { x: number; y: number; z: number }
      scale?: { x: number; y: number; z: number }
      rotation?: { x: number; y: number; z: number }
      geometry?: { attributes?: { position?: { array?: ArrayLike<number> } } }
    }
    if (
      o.position &&
      (!Number.isFinite(o.position.x) || !Number.isFinite(o.position.y) || !Number.isFinite(o.position.z))
    ) {
      bad = true
    }
    if (o.scale && (!Number.isFinite(o.scale.x) || !Number.isFinite(o.scale.y) || !Number.isFinite(o.scale.z))) {
      bad = true
    }
    if (
      o.rotation &&
      (!Number.isFinite(o.rotation.x) || !Number.isFinite(o.rotation.y) || !Number.isFinite(o.rotation.z))
    ) {
      bad = true
    }
    if (obj instanceof Mesh) {
      const arr = o.geometry?.attributes?.position?.array
      if (arr) {
        for (let i = 0; i < arr.length; i++) {
          if (!Number.isFinite(arr[i]!)) {
            bad = true
            break
          }
        }
      }
    }
  })
  return bad
}

describe('Round 6 Deep Adversarial Audit Regressions (R6-BUG-01..06, R6-OPT-01, R6-CON-01..02)', () => {
  test('R6-BUG-01 & R6-BUG-06: Crawlspace/basement plans under a pitched roof clamp exhaust ducts below roof eaves and snap thermostats to interior walls', () => {
    const pitchedHouse: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'level_0', start: [0, 0], end: [10, 0], height: 2.7, thickness: 0.15 },
      w2: { id: 'w2', type: 'wall', parentId: 'level_0', start: [10, 0], end: [10, 8], height: 2.7, thickness: 0.15 },
      w3: { id: 'w3', type: 'wall', parentId: 'level_0', start: [10, 8], end: [0, 8], height: 2.7, thickness: 0.15 },
      w4: { id: 'w4', type: 'wall', parentId: 'level_0', start: [0, 8], end: [0, 0], height: 2.7, thickness: 0.15 },
      w_int: { id: 'w_int', type: 'wall', parentId: 'level_0', start: [5, 0], end: [5, 8], height: 2.7, thickness: 0.12 },
      r_bath: { id: 'r_bath', type: 'zone', parentId: 'level_0', name: 'Master Bath', polygon: [[0, 0], [5, 0], [5, 4], [0, 4]] },
      r_kit: { id: 'r_kit', type: 'zone', parentId: 'level_0', name: 'Kitchen', polygon: [[0, 4], [5, 4], [5, 8], [0, 8]] },
      r_liv: { id: 'r_liv', type: 'zone', parentId: 'level_0', name: 'Living Room', polygon: [[5, 0], [10, 0], [10, 8], [5, 8]] },
      roof_1: { id: 'roof_1', type: 'roof', parentId: 'level_0', position: [5, 2.7, 4], width: 10, depth: 8, height: 2.2, roofType: 'gable', rotation: 0 },
    }

    const roofEnv = buildAtticRoofEnvelope(
      pitchedHouse,
      'level_0',
      { minX: 0, maxX: 10, minZ: 0, maxZ: 8 },
      2.7,
    )
    expect(roofEnv.hasRoofAbove).toBe(true)

    for (const plenumLocation of ['crawlspace', 'basement'] as const) {
      const plan = planHvacAutoPopulate(pitchedHouse, {
        levelId: 'level_0',
        plenumLocation,
        includeExhaustFans: true,
        includeErv: true,
      })

      const exhausts = plan.ductRuns.filter((d) => d.system === 'exhaust-duct')
      expect(exhausts.length).toBe(2)
      for (const duct of exhausts) {
        const half = Math.max(0.06, (duct.diameter * 0.0254) / 2)
        expect(pathClearOfRoof(duct.path, roofEnv, half, 0.14, half)).toBe(true)
        const exitPt = duct.path[duct.path.length - 1]!
        expect(exitPt[1]).toBeLessThanOrEqual(2.7 - half)
      }

      // R6-BUG-06: Living Room (x=5..10) has interior partition at x=5 and exterior wall at x=10;
      // thermostat must snap to the interior partition wall near x=5, not the exterior wall near x=10.
      const stat = plan.terminals.find((t) => t.terminalKind === 'smart-thermostat')!
      expect(stat).toBeDefined()
      expect(Math.abs(stat.position[0] - 5)).toBeLessThan(0.3)
    }
  })

  test('R6-BUG-02 & R6-CON-02: Layer 2 cavity rescue avoids custom extraObstacles > 4.5m away and allocates monotonic runIds', () => {
    const uShape: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      r_left: { id: 'r_left', type: 'zone', parentId: 'level_0', name: 'Left Wing', polygon: [[0, 0], [4, 0], [4, 14], [0, 14]] },
      r_bridge: { id: 'r_bridge', type: 'zone', parentId: 'level_0', name: 'Bridge', polygon: [[4, 0], [10, 0], [10, 4], [4, 4]] },
      r_right: { id: 'r_right', type: 'zone', parentId: 'level_0', name: 'Right Wing', polygon: [[10, 0], [14, 0], [14, 14], [10, 14]] },
      w1: { id: 'w1', type: 'wall', parentId: 'level_0', start: [0, 0], end: [14, 0], height: 2.7, thickness: 0.15 },
      w2: { id: 'w2', type: 'wall', parentId: 'level_0', start: [14, 0], end: [14, 14], height: 2.7, thickness: 0.15 },
      w3: { id: 'w3', type: 'wall', parentId: 'level_0', start: [14, 14], end: [10, 14], height: 2.7, thickness: 0.15 },
      w4: { id: 'w4', type: 'wall', parentId: 'level_0', start: [10, 14], end: [10, 4], height: 2.7, thickness: 0.15 },
      w5: { id: 'w5', type: 'wall', parentId: 'level_0', start: [10, 4], end: [4, 4], height: 2.7, thickness: 0.15 },
      w6: { id: 'w6', type: 'wall', parentId: 'level_0', start: [4, 4], end: [4, 14], height: 2.7, thickness: 0.15 },
      w7: { id: 'w7', type: 'wall', parentId: 'level_0', start: [4, 14], end: [0, 14], height: 2.7, thickness: 0.15 },
      w8: { id: 'w8', type: 'wall', parentId: 'level_0', start: [0, 14], end: [0, 0], height: 2.7, thickness: 0.15 },
    }
    const cavCtx = createHvacLegalCavityContext(uShape, 'level_0')
    const customBridgeObs: HvacObstacle[] = [
      {
        id: 'custom_beam_in_bridge',
        nodeId: 'custom_beam_in_bridge',
        category: 'structural',
        label: 'Custom Bridge Beam',
        box: { minX: 6.5, maxX: 7.5, minY: 2.0, maxY: 2.7, minZ: 3.2, maxZ: 4.0 },
      },
    ]
    const footprintContains = (x: number, z: number) =>
      (x >= 0 && x <= 4 && z >= 0 && z <= 14) ||
      (x >= 10 && x <= 14 && z >= 0 && z <= 14) ||
      (x >= 0 && x <= 14 && z >= 0 && z <= 4)

    const ductRes = routeHvacDuctRun({
      from: [2, 2.4, 12],
      to: [12, 2.4, 12],
      plenumY: 2.5,
      ductHalfSpanM: 0.1,
      obstacles: customBridgeObs,
      footprintContains,
      cavityContext: cavCtx,
      plenumLocation: 'conditioned-soffit',
    })
    expect(ductRes.clashes).toHaveLength(0)
    expect(detectHvacClashes(ductRes.path, customBridgeObs, 0.1)).toHaveLength(0)

    // R6-CON-02: Two Z-aligned runs sharing identical X coordinates get distinct monotonic runId labels
    const resCtx = createHvacLegalCavityContext(uShape, 'level_0')
    routeHvacDuctRun({
      from: [2, 2.4, 2],
      to: [2, 2.4, 6],
      plenumY: 2.5,
      ductHalfSpanM: 0.08,
      cavityContext: resCtx,
      plenumLocation: 'conditioned-soffit',
      reserveOnCommit: true,
    })
    routeHvacDuctRun({
      from: [2, 2.4, 8],
      to: [2, 2.4, 12],
      plenumY: 2.5,
      ductHalfSpanM: 0.08,
      cavityContext: resCtx,
      plenumLocation: 'conditioned-soffit',
      reserveOnCommit: true,
    })
    routeCondensateDrain({
      from: [2, 1.5, 2],
      to: [2, 0.1, 6],
      cavityContext: resCtx,
      reserveOnCommit: true,
    })
    routeCondensateDrain({
      from: [2, 1.5, 8],
      to: [2, 0.1, 12],
      cavityContext: resCtx,
      reserveOnCommit: true,
    })
    const ductLabels = new Set(
      resCtx.occupancy.obstacles
        .filter((o) => o.label.includes('hvac-duct-'))
        .map((o) => o.label),
    )
    const condLabels = new Set(
      resCtx.occupancy.obstacles
        .filter((o) => o.label.includes('hvac-condensate-'))
        .map((o) => o.label),
    )
    expect(ductLabels.size).toBe(2)
    expect(condLabels.size).toBe(2)
  })

  test('R6-BUG-03: ERV fresh-air duct avoids planned AHU cabinet and prior HVAC duct/lineset runs in single-zone plans', () => {
    const scene: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'level_0', start: [0, 0], end: [12, 0], height: 2.7, thickness: 0.15 },
      w2: { id: 'w2', type: 'wall', parentId: 'level_0', start: [12, 0], end: [12, 8], height: 2.7, thickness: 0.15 },
      w3: { id: 'w3', type: 'wall', parentId: 'level_0', start: [12, 8], end: [0, 8], height: 2.7, thickness: 0.15 },
      w4: { id: 'w4', type: 'wall', parentId: 'level_0', start: [0, 8], end: [0, 0], height: 2.7, thickness: 0.15 },
      r_util: { id: 'r_util', type: 'zone', parentId: 'level_0', name: 'Utility', polygon: [[0, 0], [3.2, 0], [3.2, 3.2], [0, 3.2]] },
      r_liv: { id: 'r_liv', type: 'zone', parentId: 'level_0', name: 'Living', polygon: [[3.2, 0], [12, 0], [12, 8], [3.2, 8]] },
      r_bed: { id: 'r_bed', type: 'zone', parentId: 'level_0', name: 'Bedroom', polygon: [[0, 3.2], [3.2, 3.2], [3.2, 8], [0, 8]] },
      wh_1: { id: 'wh_1', type: 'plumbing:equipment', equipmentKind: 'water-heater-tank-electric', parentId: 'level_0', position: [2.7, 0, 2.7] },
    }

    for (const plenumLocation of ['conditioned-soffit', 'crawlspace'] as const) {
      const plan = planHvacAutoPopulate(scene, { levelId: 'level_0', plenumLocation, includeErv: true })
      const ahu = plan.equipment.find((e) => e.equipmentKind === 'air-handler')!
      const ervDuct = plan.ductRuns.find((d) => d.system === 'fresh-air-erv')!
      const half = Math.max(0.08, (ervDuct.diameter * 0.0254) / 2)

      const priorObs: HvacObstacle[] = [
        {
          id: ahu.id,
          nodeId: ahu.id,
          category: 'structural',
          label: ahu.name,
          box: {
            minX: ahu.position[0] - 0.34,
            maxX: ahu.position[0] + 0.34,
            minY: ahu.position[1],
            maxY: ahu.position[1] + 1.85,
            minZ: ahu.position[2] - 0.38,
            maxZ: ahu.position[2] + 0.38,
          },
        },
        ...plan.ductRuns
          .filter((d) => d.id !== ervDuct.id)
          .flatMap((d) => {
            const hH =
              d.shape === 'rectangular'
                ? Math.max(0.06, (d.width * 0.0254) / 2)
                : Math.max(0.03, (d.diameter * 0.0254) / 2)
            const hV =
              d.shape === 'rectangular'
                ? Math.max(0.05, (d.height * 0.0254) / 2)
                : Math.max(0.03, (d.diameter * 0.0254) / 2)
            const out: HvacObstacle[] = []
            for (let i = 1; i < d.path.length; i++) {
              const a = d.path[i - 1]!
              const b = d.path[i]!
              out.push({
                id: `${d.id}_s${i}`,
                nodeId: d.id,
                category: 'structural',
                label: d.name,
                box: {
                  minX: Math.min(a[0], b[0]) - hH,
                  maxX: Math.max(a[0], b[0]) + hH,
                  minY: Math.min(a[1], b[1]) - hV,
                  maxY: Math.max(a[1], b[1]) + hV,
                  minZ: Math.min(a[2], b[2]) - hH,
                  maxZ: Math.max(a[2], b[2]) + hH,
                },
              })
            }
            return out
          }),
      ]
      expect(detectHvacClashes(ervDuct.path, priorObs, half)).toHaveLength(0)
    }
  })

  test('R6-BUG-04 & R6-CON-01: Z-ridge rotated horizontal attic AHU keeps rotated Z-ends clear of ERV and sibling equipment', () => {
    const lowGableZ: Record<string, SceneNodeLike> = {
      level_0: { id: 'level_0', type: 'level', level: 0, height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'level_0', start: [0, 0], end: [8, 0], height: 2.7, thickness: 0.15 },
      w2: { id: 'w2', type: 'wall', parentId: 'level_0', start: [8, 0], end: [8, 16], height: 2.7, thickness: 0.15 },
      w3: { id: 'w3', type: 'wall', parentId: 'level_0', start: [8, 16], end: [0, 16], height: 2.7, thickness: 0.15 },
      w4: { id: 'w4', type: 'wall', parentId: 'level_0', start: [0, 16], end: [0, 0], height: 2.7, thickness: 0.15 },
      r1: { id: 'r1', type: 'zone', parentId: 'level_0', name: 'Living', polygon: [[0, 0], [8, 0], [8, 6], [0, 6]] },
      r2: { id: 'r2', type: 'zone', parentId: 'level_0', name: 'Bed 1', polygon: [[0, 6], [8, 6], [8, 11], [0, 11]] },
      r3: { id: 'r3', type: 'zone', parentId: 'level_0', name: 'Bed 2', polygon: [[0, 11], [8, 11], [8, 16], [0, 16]] },
      roof_1: { id: 'roof_1', type: 'roof', parentId: 'level_0', position: [4, 2.7, 8], roofType: 'gable', leftWidth: 4, rightWidth: 4, length: 16, height: 1.4, rotation: 0 },
    }
    const plan = planHvacAutoPopulate(lowGableZ, { levelId: 'level_0', plenumLocation: 'attic', includeErv: true })
    const ahu = plan.equipment.find((e) => e.equipmentKind === 'air-handler')!
    const erv = plan.equipment.find((e) => e.equipmentKind === 'erv-ventilator')!
    expect(ahu.orientation).toBe('horizontal')
    expect(Math.abs(Math.abs(ahu.rotation) - Math.PI / 2)).toBeLessThan(0.05)

    // Rotated horizontal AHU spans +-0.66m along Z and +-0.28m along X; ERV (+-0.32m X, +-0.22m Z) must not overlap it
    const overlapX = Math.abs(erv.position[0] - ahu.position[0]) < 0.28 + 0.32
    const overlapZ = Math.abs(erv.position[2] - ahu.position[2]) < 0.66 + 0.22
    expect(overlapX && overlapZ).toBe(false)
  })

  test('R6-BUG-05: ERV and dehumidifier 3D CAD meshes are bottom-anchored (minY === 0) and align collars with ports', () => {
    for (const [kind, expectedPortY] of [
      ['erv-ventilator', 0.26],
      ['dehumidifier-whole-house', 0.21],
    ] as const) {
      const cad = buildHvacEquipmentCad({ equipmentKind: kind })
      const box = new Box3().setFromObject(cad)
      expect(box.min.y).toBeCloseTo(0, 3)
      expect(box.max.y).toBeCloseTo(0.46, 3)

      const ports = getHvacEquipmentPorts({
        object: 'node',
        id: 'hvaceq_test',
        type: 'hvac:equipment',
        name: kind,
        parentId: 'level_0',
        visible: true,
        metadata: {},
        roomName: 'Attic Mechanical Platform',
        equipmentKind: kind,
        position: [0, 2.82, 0],
        rotation: 0,
        coolingTons: 0,
        heatingBtuh: 0,
        gasBtuh: 0,
        airflowCfm: 100,
        seer2: 0,
        hspf2: 0,
        refrigerant: 'R-454B',
        hasSecondaryDrainPan: false,
        hasFloatSwitch: false,
        hasDisconnectWithinSight: true,
      })
      expect(ports[0]!.position[1] - 2.82).toBeCloseTo(expectedPortY, 3)

      // Attic ERV at y = 2.82 above a 2.70m ceiling must stay strictly above ceiling plane (minWorldY >= 2.70)
      expect(2.82 + box.min.y).toBeGreaterThanOrEqual(2.7)
    }
  })

  test('R6-OPT-01: Non-finite (NaN/Infinity) dimensions and waypoints never produce NaN Three.js geometry in src/cad', () => {
    const duct = buildDuctRunCad({
      id: 'nan_duct',
      path: [
        [0, 2.5, 0],
        [Number.NaN, 2.5, 0],
        [2, 2.5, 0],
        [4, 2.5, 0],
      ],
      system: 'supply-trunk',
      shape: 'rectangular',
      material: 'galvanized-sheet',
      widthIn: Number.NaN,
      heightIn: Number.POSITIVE_INFINITY,
      diameterIn: Number.NaN,
      clearances: [
        {
          position: [3, 2.5, 0],
          wallNormal: [Number.NaN, 0],
          openingWidthIn: Number.NaN,
          openingHeightIn: Number.NEGATIVE_INFINITY,
          codeCompliant: true,
        },
        {
          position: [Number.NaN, 2.5, 0],
          wallNormal: [1, 0],
          openingWidthIn: 10,
          openingHeightIn: 8,
          codeCompliant: false,
        },
      ],
    })
    const plenum = buildHvacPlenumCad({
      plenumKind: 'supply-plenum',
      widthIn: Number.NaN,
      heightIn: Number.POSITIVE_INFINITY,
      depthIn: Number.NaN,
    })
    const cutaway = buildWiredAirHandlerCutawayCad({
      coolingTons: Number.NaN,
      viewMode: 'joist-bay-cutaway',
      branches: [{ index: 0, label: 'Bad Branch', cfm: 100, diameterIn: Number.NaN, side: 'supply' }],
    })
    const terminal = buildHvacTerminalCad({
      terminalKind: 'supply-ceiling-diffuser',
      neckSizeIn: Number.NaN,
    })

    expect(hasNonFiniteThreeState(duct)).toBe(false)
    expect(hasNonFiniteThreeState(plenum)).toBe(false)
    expect(hasNonFiniteThreeState(cutaway)).toBe(false)
    expect(hasNonFiniteThreeState(terminal)).toBe(false)
  })
})
