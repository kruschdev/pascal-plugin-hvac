import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Box3, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { hvacAgentOperations } from '../agent-operations'
import { buildDuctRunCad } from '../cad/ducts'
import { auditSceneHvac } from '../imc/audit'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import { extractSceneDuctNetwork, sizeManualDDuctNetwork } from '../imc/duct-network'
import {
  type SceneNodeLike,
  computeDuctFramingClearances,
  extractHvacFramingContext,
} from '../imc/framing-interop'
import { buildHvacBom, formatHvacBomCsv } from '../imc/pricing'
import {
  detectHvacClashes,
  extractHvacObstacles,
  measureCondensateSlope,
  routeCondensateDrain,
  segmentCrossesOutdoorVoid,
} from '../imc/routing'
import { buildHvacSchedule, formatHvacScheduleCsv } from '../imc/schedule'
import { INCHES_TO_METERS } from '../imc/tables'
import { HvacDuctRunNode, buildHvacDuctRunGeometry } from '../nodes/duct-run'
import { HvacEquipmentNode, hvacEquipmentRenderDefinition } from '../nodes/equipment'
import { hvacEquipmentParametrics } from '../nodes/parametrics'
import { summarizeNodeFindingPill } from '../ui/inspector-card'
import { clampBomInput, resolveCutawayBranchesForUnit } from '../ui/schedule-view'

const rootDir = fileURLToPath(new URL('../..', import.meta.url))

function applyPlanToScene(
  baseNodes: Record<string, SceneNodeLike>,
  plan: ReturnType<typeof planHvacAutoPopulate>,
): Record<string, SceneNodeLike> {
  const next: Record<string, SceneNodeLike> = { ...baseNodes }
  const lvl = plan.levelId
  for (const eq of plan.equipment) {
    next[eq.id] = { ...eq, type: 'hvac:equipment', parentId: lvl }
  }
  for (const pl of plan.plenums) {
    next[pl.id] = { ...pl, type: 'hvac:plenum', parentId: lvl }
  }
  for (const t of plan.terminals) {
    next[t.id] = { ...t, type: 'hvac:terminal', parentId: lvl }
  }
  for (const d of plan.ductRuns) {
    next[d.id] = { ...d, type: 'hvac:duct-run', parentId: lvl }
  }
  return next
}

describe('Round 8 Deep Adversarial Audit Regressions (HVC-B1..B6, HVC-O1..O7, HVC-C1..C4)', () => {
  test('HVC-B1: extractSceneDuctNetwork partitions ports & segment tap-snapping by level while preserving explicit cross-level links', () => {
    const nodes: Record<string, SceneNodeLike> = {
      lvl1: { id: 'lvl1', type: 'level', elevation: 0, height: 2.8 },
      lvl2: { id: 'lvl2', type: 'level', elevation: 3.0, height: 2.8 },
      // Floor 1 network at level-local [2, *, 2] -> [6, *, 2] (200 CFM)
      ahu1: { id: 'ahu1', type: 'hvac:equipment', equipmentKind: 'air-handler', parentId: 'lvl1', position: [2, 0, 2] },
      pl1: { id: 'pl1', type: 'hvac:plenum', plenumKind: 'supply-plenum', parentId: 'lvl1', position: [2, 1.48, 2], widthIn: 18, heightIn: 10, depthIn: 24 },
      trk1: {
        id: 'trk1',
        type: 'hvac:duct-run',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 12,
        height: 8,
        parentId: 'lvl1',
        path: [
          [2, 1.48, 2],
          [6, 1.48, 2],
        ],
      },
      br1: {
        id: 'br1',
        type: 'hvac:duct-run',
        system: 'supply-branch',
        shape: 'round',
        diameter: 8,
        parentId: 'lvl1',
        path: [
          [4, 1.48, 2],
          [4, 2.7, 4],
        ],
      },
      term1: { id: 'term1', type: 'hvac:terminal', terminalKind: 'supply-ceiling-diffuser', parentId: 'lvl1', position: [4, 2.7, 4], designCfm: 200 },

      // Floor 2 network at IDENTICAL level-local [2, *, 2] -> [6, *, 2] (350 CFM)
      ahu2: { id: 'ahu2', type: 'hvac:equipment', equipmentKind: 'air-handler', parentId: 'lvl2', position: [2, 0, 2] },
      pl2: { id: 'pl2', type: 'hvac:plenum', plenumKind: 'supply-plenum', parentId: 'lvl2', position: [2, 1.48, 2], widthIn: 18, heightIn: 10, depthIn: 24 },
      trk2: {
        id: 'trk2',
        type: 'hvac:duct-run',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 14,
        height: 8,
        parentId: 'lvl2',
        path: [
          [2, 1.48, 2],
          [6, 1.48, 2],
        ],
      },
      br2: {
        id: 'br2',
        type: 'hvac:duct-run',
        system: 'supply-branch',
        shape: 'round',
        diameter: 10,
        parentId: 'lvl2',
        path: [
          [4, 1.48, 2],
          [4, 2.7, 4],
        ],
      },
      term2: { id: 'term2', type: 'hvac:terminal', terminalKind: 'supply-ceiling-diffuser', parentId: 'lvl2', position: [4, 2.7, 4], designCfm: 350 },
    }

    const items = extractSceneDuctNetwork(nodes)
    const byId = new Map(items.map((it) => [it.id, it]))
    expect(byId.get('trk1')?.connectedItemRefs).not.toContain('trk2')
    expect(byId.get('trk1')?.connectedItemRefs).not.toContain('br2')
    expect(byId.get('pl1')?.connectedItemRefs).not.toContain('ahu2')

    const sized = sizeManualDDuctNetwork(items)
    const trk1Sized = sized.segments.find((s) => s.elementRef === 'trk1')!
    const trk2Sized = sized.segments.find((s) => s.elementRef === 'trk2')!
    expect(trk1Sized.cfm).toBe(200)
    expect(trk2Sized.cfm).toBe(350)

    // Explicit sourceNodeId / targetNodeId riser links across levels still connect cleanly
    const withExplicitRiser: Record<string, SceneNodeLike> = {
      ...nodes,
      riser: {
        id: 'riser',
        type: 'hvac:duct-run',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 12,
        height: 8,
        parentId: 'lvl1',
        sourceNodeId: 'pl1',
        targetNodeId: 'trk2',
        path: [
          [2, 1.48, 2],
          [2, 3.0, 2],
        ],
      },
    }
    const itemsWithRiser = extractSceneDuctNetwork(withExplicitRiser)
    const riserItem = itemsWithRiser.find((i) => i.id === 'riser')!
    expect(riserItem.connectedItemRefs).toContain('pl1')
    expect(riserItem.connectedItemRefs).toContain('trk2')
  })

  test('HVC-B2: extractSceneDuctNetwork connects tall (>= 20") vertical plenums via ±halfH ports and structural-framed RTU curb drops', () => {
    // 1. Tall 24" vertical supply plenum above vertical AHU
    const tallH = 24 * INCHES_TO_METERS
    const tallPlenumY = 1.38 + 0.05 + tallH / 2 // 1.7348m (center > 0.23m from AHU top, but bottom face at 1.43m)
    const tallTopY = tallPlenumY + tallH / 2 // 2.0396m
    const tallNodes: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 3.2 },
      ahu: { id: 'ahu', type: 'hvac:equipment', equipmentKind: 'air-handler', parentId: 'lvl', position: [2, 0, 2] },
      plenum: {
        id: 'plenum',
        type: 'hvac:plenum',
        plenumKind: 'supply-plenum',
        parentId: 'lvl',
        position: [2, tallPlenumY, 2],
        widthIn: 20,
        heightIn: 24,
        depthIn: 24,
      },
      trunk: {
        id: 'trunk',
        type: 'hvac:duct-run',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 18,
        height: 10,
        parentId: 'lvl',
        path: [
          [2, tallTopY, 2],
          [7, tallTopY, 2],
        ],
      },
      term: {
        id: 'term',
        type: 'hvac:terminal',
        terminalKind: 'supply-ceiling-diffuser',
        parentId: 'lvl',
        position: [7, tallTopY, 2],
        designCfm: 1200,
      },
    }
    const tallNet = sizeManualDDuctNetwork(extractSceneDuctNetwork(tallNodes))
    expect(tallNet.findings.filter((f) => f.code === 'no-equipment-path')).toHaveLength(0)
    expect(tallNet.segments.find((s) => s.elementRef === 'trunk')?.cfm).toBe(1200)

    // 2. Structural-framed commercial RTU with open-web-truss ceiling joists (curb drop ~0.82m below RTU)
    const commScene: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 3.4 },
      framing: { id: 'framing', type: 'structural:assembly', parentId: 'lvl', floorSystem: 'open-web-truss', joistDepthIn: 16 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl', start: [0, 0], end: [12, 0], height: 3.4, thickness: 0.2 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl', start: [12, 0], end: [12, 10], height: 3.4, thickness: 0.2 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl', start: [12, 10], end: [0, 10], height: 3.4, thickness: 0.2 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl', start: [0, 10], end: [0, 0], height: 3.4, thickness: 0.2 },
      office: {
        id: 'office',
        type: 'zone',
        name: 'Open Office',
        parentId: 'lvl',
        polygon: [
          [0, 0],
          [12, 0],
          [12, 10],
          [0, 10],
        ],
      },
    }
    const rtuPlan = planHvacAutoPopulate(commScene, {
      levelId: 'lvl',
      occupancy: 'commercial',
      systemType: 'rooftop-package',
      includeErv: false,
      includeExhaustFans: false,
    })
    const populatedRtu = applyPlanToScene(commScene, rtuPlan)
    const rtuSized = sizeManualDDuctNetwork(extractSceneDuctNetwork(populatedRtu))
    expect(rtuSized.findings.filter((f) => f.code === 'no-equipment-path')).toHaveLength(0)
    expect(rtuSized.segments.some((s) => s.airflowType === 'supply' && s.cfm > 0)).toBe(true)
    expect(rtuSized.segments.some((s) => s.airflowType === 'return' && s.cfm > 0)).toBe(true)
  })

  test('HVC-B3: auditSceneHvac emits zero false IMC 307.2.3 findings on heating-only 0-ton gas-furnace-80 and air-handler', () => {
    const base: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.8 },
    }
    const f80Op = hvacAgentOperations.hvac_place_equipment(
      base as never,
      { levelId: 'lvl', equipmentKind: 'gas-furnace-80', position: [2, 0, 2], coolingTons: 0, gasBtuh: 80000 },
      { activeLevelId: 'lvl' },
    )
    const f80Node = f80Op.changes.create![0]!.node as unknown as SceneNodeLike
    const sceneWithF80 = { ...base, [f80Node.id]: f80Node }
    const ahuOp = hvacAgentOperations.hvac_place_equipment(
      sceneWithF80 as never,
      { levelId: 'lvl', equipmentKind: 'air-handler', position: [4, 0, 2], coolingTons: 0, heatStripKw: 15 },
      { activeLevelId: 'lvl' },
    )
    const ahuNode = ahuOp.changes.create![0]!.node as unknown as SceneNodeLike
    expect(ahuNode.hasSecondaryDrainPan).toBe(false)
    expect(ahuNode.hasFloatSwitch).toBe(false)

    const auditHeatOnly = auditSceneHvac({ ...sceneWithF80, [ahuNode.id]: ahuNode })
    const condFindings = auditHeatOnly.findings.filter((f) => f.codeRef.startsWith('IMC 307.2.3'))
    expect(condFindings).toHaveLength(0)

    // Cooling-capable 3-ton air-handler without pan/float switch MUST still trigger IMC 307.2.3 & 307.2.3(3)
    const auditCooling = auditSceneHvac({
      ...base,
      ahuCool: {
        id: 'ahuCool',
        type: 'hvac:equipment',
        parentId: 'lvl',
        equipmentKind: 'air-handler',
        position: [2, 0, 2],
        coolingTons: 3,
        hasSecondaryDrainPan: false,
        hasFloatSwitch: false,
        hasDisconnectWithinSight: true,
      },
    })
    expect(auditCooling.findings.some((f) => f.codeRef === 'IMC 307.2.3')).toBe(true)
    expect(auditCooling.findings.some((f) => f.codeRef === 'IMC 307.2.3(3)')).toBe(true)
  })

  test('HVC-B4: Section 4 ERV and Section 5 bath/kitchen exhausts avoid planned AHUs, plenums, trunks, ERVs, and sibling exhausts', () => {
    const tightHouse: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl', start: [0, 0], end: [10, 0], height: 2.7, thickness: 0.16 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl', start: [10, 0], end: [10, 8], height: 2.7, thickness: 0.16 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl', start: [10, 8], end: [0, 8], height: 2.7, thickness: 0.16 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl', start: [0, 8], end: [0, 0], height: 2.7, thickness: 0.16 },
      mech: { id: 'mech', type: 'zone', name: 'Mechanical Closet', parentId: 'lvl', polygon: [[0, 0], [3, 0], [3, 3], [0, 3]] },
      bath1: { id: 'bath1', type: 'zone', name: 'Bath 1', parentId: 'lvl', polygon: [[3, 0], [6, 0], [6, 3], [3, 3]] },
      bath2: { id: 'bath2', type: 'zone', name: 'Bath 2', parentId: 'lvl', polygon: [[6, 0], [10, 0], [10, 3], [6, 3]] },
      kit: { id: 'kit', type: 'zone', name: 'Kitchen', parentId: 'lvl', polygon: [[0, 3], [5, 3], [5, 8], [0, 8]] },
      liv: { id: 'liv', type: 'zone', name: 'Living Room', parentId: 'lvl', polygon: [[5, 3], [10, 3], [10, 8], [5, 8]] },
    }
    const plan = planHvacAutoPopulate(tightHouse, {
      levelId: 'lvl',
      plenumLocation: 'conditioned-soffit',
      includeErv: true,
      includeExhaustFans: true,
    })
    const exhaustDucts = plan.ductRuns.filter((d) => d.system === 'exhaust-duct')
    expect(exhaustDucts.length).toBe(3) // 2 bathrooms + 1 kitchen range hood

    // Verify no exhaust duct collides with the primary AHU cabinet or ERV cabinet
    const nonExhaustEqBoxes = plan.equipment
      .filter((e) => e.equipmentKind === 'air-handler' || e.equipmentKind === 'erv-ventilator')
      .map((e) => ({
        id: e.id,
        nodeId: e.id,
        category: 'structural' as const,
        label: e.name,
        box: {
          minX: e.position[0] - 0.28,
          maxX: e.position[0] + 0.28,
          minY: e.position[1],
          maxY: e.position[1] + (e.heightM ?? 1.35),
          minZ: e.position[2] - 0.28,
          maxZ: e.position[2] + 0.28,
        },
      }))
    for (const ex of exhaustDucts) {
      const hits = detectHvacClashes(ex.path, nonExhaustEqBoxes, 0.06)
      expect(hits).toHaveLength(0)
    }

    const fullScene = applyPlanToScene(tightHouse, plan)
    const audit = auditSceneHvac(fullScene)
    expect(audit.errorCount).toBe(0)
  })

  test('HVC-B5: syncOnly routes header-safe/courtyard-safe exhausts and sets needsPan accurately on synced equipment', () => {
    // U-shaped courtyard building with a window + structural header on the nearest wall and unlinked items
    const uPoly: Array<[number, number]> = [
      [0, 0],
      [12, 0],
      [12, 10],
      [8, 10],
      [8, 4],
      [4, 4],
      [4, 10],
      [0, 10],
    ]
    const scene: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.7 },
      lvl2: { id: 'lvl2', type: 'level', elevation: 2.9, height: 2.7 }, // Floor above -> capped below slab
      wSouth: { id: 'wSouth', type: 'wall', parentId: 'lvl', start: [0, 0], end: [12, 0], height: 2.7, thickness: 0.2 },
      wEast: { id: 'wEast', type: 'wall', parentId: 'lvl', start: [12, 0], end: [12, 10], height: 2.7, thickness: 0.2 },
      wNE: { id: 'wNE', type: 'wall', parentId: 'lvl', start: [12, 10], end: [8, 10], height: 2.7, thickness: 0.2 },
      wCourtE: { id: 'wCourtE', type: 'wall', parentId: 'lvl', start: [8, 10], end: [8, 4], height: 2.7, thickness: 0.2 },
      wCourtS: { id: 'wCourtS', type: 'wall', parentId: 'lvl', start: [8, 4], end: [4, 4], height: 2.7, thickness: 0.2 },
      wCourtW: { id: 'wCourtW', type: 'wall', parentId: 'lvl', start: [4, 4], end: [4, 10], height: 2.7, thickness: 0.2 },
      wNW: { id: 'wNW', type: 'wall', parentId: 'lvl', start: [4, 10], end: [0, 10], height: 2.7, thickness: 0.2 },
      wWest: { id: 'wWest', type: 'wall', parentId: 'lvl', start: [0, 10], end: [0, 0], height: 2.7, thickness: 0.2 },
      wUp: { id: 'wUp', type: 'wall', parentId: 'lvl2', start: [0, 0], end: [12, 0], height: 2.7, thickness: 0.2 },
      // Structural LVL header right at [0, 5.8..8.2] on West wall (y: 2.12..2.68)
      hdrBeam: {
        id: 'hdrBeam',
        type: 'structural:beam',
        name: 'West Window Header',
        parentId: 'lvl',
        start: [0, 5.8],
        end: [0, 8.2],
        widthIn: 5.5,
        depthIn: 22,
        elevationY: 2.68,
      },
      kit: { id: 'kit', type: 'zone', name: 'West Wing Kitchen', parentId: 'lvl', polygon: uPoly },
      // Unlinked placed items: kitchen gas range, indoor 3-ton air handler SKU, and 0-ton 80% furnace
      rangeItem: {
        id: 'rangeItem',
        type: 'item',
        name: '30" Gas Range Stove',
        parentId: 'lvl',
        position: [1.0, 0, 7.0],
      },
      ahuItem: {
        id: 'ahuItem',
        type: 'item',
        name: 'Variable Speed Air Handler 3 Ton',
        parentId: 'lvl',
        position: [2.0, 0, 2.0],
      },
    }

    const syncPlan = planHvacAutoPopulate(scene, { levelId: 'lvl', syncOnly: true })
    const syncedAhu = syncPlan.equipment.find((e) => e.equipmentKind === 'air-handler')!
    expect(syncedAhu).toBeDefined()
    expect(syncedAhu.hasSecondaryDrainPan).toBe(true)
    expect(syncedAhu.hasFloatSwitch).toBe(true)

    const syncedHoodDuct = syncPlan.ductRuns.find((d) => d.system === 'exhaust-duct')!
    expect(syncedHoodDuct).toBeDefined()
    // Must not collide with the West wall structural header beam or cross the courtyard void (x: 4..8, z: 4..10)
    const sceneObstacles = extractHvacObstacles(scene, 'lvl')
    expect(sceneObstacles.some((o) => o.nodeId === 'hdrBeam')).toBe(true)
    expect(detectHvacClashes(syncedHoodDuct.path, sceneObstacles, 0.08)).toHaveLength(0)
    const isOutOfCourtyard = (x: number, z: number) => !(x > 4.05 && x < 7.95 && z > 4.05 && z <= 10.05)
    for (let i = 1; i < syncedHoodDuct.path.length; i++) {
      expect(segmentCrossesOutdoorVoid(syncedHoodDuct.path[i - 1]!, syncedHoodDuct.path[i]!, isOutOfCourtyard, 0.5)).toBe(
        false,
      )
    }

    const syncedScene = applyPlanToScene(scene, syncPlan)
    const audit = auditSceneHvac(syncedScene)
    expect(audit.findings.filter((f) => f.codeRef.startsWith('IMC 307.2.3'))).toHaveLength(0)
  })

  test('HVC-B6: buildDuctRunCad keeps rectangular duct width aligned across X-to-vertical elbows and sizes heightIn > widthIn joints without clipping', () => {
    // 1. Wide 20"x8" trunk along +X turning vertically UP (+Y): Z span must stay ~20" on BOTH segments (zero 90° twist)
    const wideGroup = buildDuctRunCad({
      id: 'wide_elbow',
      path: [
        [0, 0.5, 0],
        [2, 0.5, 0],
        [2, 2.5, 0],
      ],
      system: 'supply-trunk',
      shape: 'rectangular',
      material: 'galvanized-sheet',
      widthIn: 20,
      heightIn: 8,
      diameterIn: 14,
    })
    wideGroup.updateMatrixWorld(true)
    const meshes = wideGroup.children.filter((c): c is Mesh => c instanceof Mesh)
    expect(meshes).toHaveLength(3) // meshes[0] = horiz seg, meshes[1] = interior elbow joint, meshes[2] = vert seg
    const horizBox = new Box3().setFromObject(meshes[0]!)
    const jointBox = new Box3().setFromObject(meshes[1]!)
    const vertBox = new Box3().setFromObject(meshes[2]!)
    const expectedW = 20 * INCHES_TO_METERS
    const expectedH = 8 * INCHES_TO_METERS
    expect(horizBox.max.z - horizBox.min.z).toBeCloseTo(expectedW, 3)
    expect(vertBox.max.z - vertBox.min.z).toBeCloseTo(expectedW, 3)
    expect(vertBox.max.x - vertBox.min.x).toBeCloseTo(expectedH, 3)
    expect(jointBox.max.z - jointBox.min.z).toBeCloseTo(expectedW * 1.04, 3)

    // 2. Tall 8"x18" (heightIn > widthIn) section turning from +X to +Y: joint X span must cover 18" * 1.04 (no horizontal clip)
    const tallGroup = buildDuctRunCad({
      id: 'tall_elbow',
      path: [
        [0, 0.5, 0],
        [2, 0.5, 0],
        [2, 2.5, 0],
      ],
      system: 'supply-trunk',
      shape: 'rectangular',
      material: 'galvanized-sheet',
      widthIn: 8,
      heightIn: 18,
      diameterIn: 14,
    })
    tallGroup.updateMatrixWorld(true)
    const tallMeshes = tallGroup.children.filter((c): c is Mesh => c instanceof Mesh)
    const tallJointBox = new Box3().setFromObject(tallMeshes[1]!)
    const tallVertBox = new Box3().setFromObject(tallMeshes[2]!)
    const tallW = 8 * INCHES_TO_METERS
    const tallH = 18 * INCHES_TO_METERS
    expect(tallJointBox.max.x - tallJointBox.min.x).toBeGreaterThanOrEqual(tallVertBox.max.x - tallVertBox.min.x)
    expect(tallJointBox.max.x - tallJointBox.min.x).toBeCloseTo(tallH * 1.04, 3)
    expect(tallJointBox.max.z - tallJointBox.min.z).toBeCloseTo(tallW * 1.04, 3)
  })

  test('HVC-O1: planHvacAutoPopulate reconciles BOTH primary and secondary supply trunk CFM/dimensions when T-trunk splits load', () => {
    const longHouse: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.8 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl', start: [0, 0], end: [16, 0], height: 2.8, thickness: 0.18 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl', start: [16, 0], end: [16, 7], height: 2.8, thickness: 0.18 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl', start: [16, 7], end: [0, 7], height: 2.8, thickness: 0.18 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl', start: [0, 7], end: [0, 0], height: 2.8, thickness: 0.18 },
      westBed: { id: 'westBed', type: 'zone', name: 'West Bedroom', parentId: 'lvl', polygon: [[0, 0], [5, 0], [5, 7], [0, 7]] },
      mechMid: { id: 'mechMid', type: 'zone', name: 'Mechanical Room', parentId: 'lvl', polygon: [[7, 0], [9, 0], [9, 3.5], [7, 3.5]] },
      midHall: { id: 'midHall', type: 'zone', name: 'Central Living', parentId: 'lvl', polygon: [[5, 3.5], [11, 3.5], [11, 7], [5, 7]] },
      eastSuite: { id: 'eastSuite', type: 'zone', name: 'East Primary Bedroom', parentId: 'lvl', polygon: [[11, 0], [16, 0], [16, 7], [11, 7]] },
    }
    const plan = planHvacAutoPopulate(longHouse, {
      levelId: 'lvl',
      plenumLocation: 'conditioned-soffit',
      includeErv: false,
      includeExhaustFans: false,
    })
    const supplyTrunks = plan.ductRuns.filter((d) => d.system === 'supply-trunk')
    expect(supplyTrunks.length).toBe(2)

    for (const trk of supplyTrunks) {
      const branches = plan.ductRuns.filter((d) => d.system === 'supply-branch' && d.sourceNodeId === trk.id)
      const branchSum = Math.max(100, Math.round(branches.reduce((s, b) => s + b.airflowCfm, 0)))
      expect(trk.airflowCfm).toBe(branchSum)
      expect(trk.name).toContain(`(${branchSum} CFM)`)
    }
  })

  test('HVC-O2 & HVC-O3: buildHvacSchedule resolves per-room level ceiling height, gates totalFurnaceGasBtuh on usesFuelGas, and neutralizes CSV formulas', () => {
    const twoStory: Record<string, SceneNodeLike> = {
      lvl1: { id: 'lvl1', type: 'level', elevation: 0, height: 3.6 },
      lvl2: { id: 'lvl2', type: 'level', elevation: 3.8, height: 2.4 },
      r1: { id: 'r1', type: 'zone', name: '=SUM(A1:A2)', parentId: 'lvl1', polygon: [[0, 0], [5, 0], [5, 4], [0, 4]] },
      r2: { id: 'r2', type: 'zone', name: 'Living\rRoom', parentId: 'lvl2', polygon: [[0, 0], [5, 0], [5, 4], [0, 4]] },
      // Bogus gasBtuh on electric air-handler must NOT count, while real gas-furnace-96 MUST count
      ahuBogusGas: {
        id: 'ahuBogusGas',
        type: 'hvac:equipment',
        parentId: 'lvl1',
        equipmentKind: 'air-handler',
        position: [1, 0, 1],
        gasBtuh: 55000,
      },
      furnaceReal: {
        id: 'furnaceReal',
        type: 'hvac:equipment',
        parentId: 'lvl1',
        equipmentKind: 'gas-furnace-96',
        position: [3, 0, 1],
        gasBtuh: 80000,
      },
    }
    const sched = buildHvacSchedule(twoStory)
    const r1Load = sched.manualJ.rooms.find((r) => r.roomId === 'r1')!
    const r2Load = sched.manualJ.rooms.find((r) => r.roomId === 'r2')!
    // Same 20 m² area, same 'living' category, but lvl1 is 3.6m tall vs lvl2 2.4m tall -> r1 load strictly greater
    expect(r1Load.heatingBtuh).toBeGreaterThan(r2Load.heatingBtuh)
    expect(sched.totalFurnaceGasBtuh).toBe(80000)

    const csv = formatHvacScheduleCsv(sched)
    expect(csv).toContain("'=SUM(A1:A2)")
    expect(csv).toContain('"Living\rRoom"') // R7-CON-02 preserved!

    const bom = buildHvacBom(twoStory, { schedule: sched })
    bom.lines.push({
      category: 'Equipment',
      item: '@HYPERLINK("http://evil.invalid","click")',
      unit: 'ea',
      quantity: 1,
      unitMaterialUsd: 10,
      materialUsd: 10,
      laborHours: 1,
      laborUsd: 120,
      totalUsd: 130,
    })
    const bomCsv = formatHvacBomCsv(bom)
    expect(bomCsv).toContain('"\'@HYPERLINK(""http://evil.invalid"",""click"")"')
  })

  test('HVC-O4: routeCondensateDrain returns measured overallSlopeInPerFt and emits IMC 307.2.1 warning on uphill target', () => {
    const steep = routeCondensateDrain({ from: [0, 1.2, 0], to: [2, 0.2, 0] })
    const expectedSlope = measureCondensateSlope(steep.path).overallSlopeInPerFt
    expect(steep.slopeInPerFt).toBe(expectedSlope)
    expect(steep.warnings).toHaveLength(0)

    const uphill = routeCondensateDrain({ from: [0, 0.2, 0], to: [3, 1.1, 0] })
    expect(uphill.warnings.length).toBeGreaterThan(0)
    expect(uphill.warnings[0]).toContain('IMC 307.2.1')

    const opRes = hvacAgentOperations.hvac_route_duct(
      { lvl: { object: 'node', id: 'lvl', type: 'level', visible: true, metadata: {} } } as never,
      { levelId: 'lvl', system: 'condensate-drain', from: [0, 0.2, 0], to: [3, 1.1, 0] },
      { activeLevelId: 'lvl' },
    )
    expect(opRes.result.warnings?.some((w) => w.includes('IMC 307.2.1'))).toBe(true)
  })

  test('HVC-O5..O7 & HVC-C1..C4: xrayDuct material dedup/dispose, parametrics derive, slab-on-grade + layered wallOverrides, and zero host-user path leaks', () => {
    // 1. xrayDuct deduplicates cloned materials across multi-segment runs and disposes replaced pool materials
    const disposedIds: number[] = []
    const origDispose = MeshStandardMaterial.prototype.dispose
    MeshStandardMaterial.prototype.dispose = function (this: MeshStandardMaterial) {
      disposedIds.push(this.id)
      return origDispose.call(this)
    }
    try {
      const ductNode = HvacDuctRunNode.parse({
        id: 'hvacduct_xray_dedup',
        type: 'hvac:duct-run',
        path: [
          [0, 1, 0],
          [2, 1, 0],
          [2, 1, 3],
          [5, 1, 3],
        ],
        system: 'supply-trunk',
        shape: 'rectangular',
        material: 'galvanized-sheet',
        width: 16,
        height: 8,
        diameter: 12,
        xrayDuct: true,
      })
      const grp = buildHvacDuctRunGeometry(ductNode, {} as never)
      const uniqueMats = new Set<MeshStandardMaterial>()
      let meshCount = 0
      grp.traverse((obj) => {
        if (obj instanceof Mesh && obj.material instanceof MeshStandardMaterial) {
          meshCount += 1
          uniqueMats.add(obj.material)
        }
      })
      expect(meshCount).toBe(5) // 3 segments + 2 interior joints
      expect(uniqueMats.size).toBe(1) // All 5 meshes share 1 cloned xray material!
      expect(disposedIds.length).toBe(1) // Replaced pool material was disposed!
    } finally {
      MeshStandardMaterial.prototype.dispose = origDispose
    }

    // 2. hvacEquipmentParametrics.derive recomputes electricalDemand on equipmentKind / coolingTons / heatStripKw edits
    const baseEq = HvacEquipmentNode.parse({
      ...hvacEquipmentRenderDefinition.defaults(),
      id: 'hvaceq_param_1',
      type: 'hvac:equipment',
    })
    const derive = hvacEquipmentParametrics.derive!
    const as5TonHp = derive(
      { ...baseEq, equipmentKind: 'heat-pump-condenser', coolingTons: 5 },
      { equipmentKind: 'heat-pump-condenser', coolingTons: 5 },
      baseEq,
    )
    expect(as5TonHp.electricalDemand?.breakerAmps).toBe(60)
    expect(as5TonHp.electricalDemand?.loadCategory).toBe('heat-pump')

    const asBlowerOnly = derive(
      { ...baseEq, heatStripKw: 0 },
      { heatStripKw: 0 },
      baseEq,
    )
    expect(asBlowerOnly.electricalDemand?.voltage).toBe(120)
    expect(asBlowerOnly.electricalDemand?.breakerAmps).toBe(15)

    // 3. slab-on-grade floorSystem + layered bones:framing -> structural:assembly wallOverrides
    const framingScene: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.8 },
      bones: {
        id: 'bones',
        type: 'bones:framing',
        parentId: 'lvl',
        studSpacingIn: 16,
        wallOverrides: {
          wBonesOnly: { construction: 'shear-wall', studSpacingIn: 12 },
          wShared: { construction: 'framed', studSpacingIn: 24, isLoadBearing: false },
        },
      },
      struct: {
        id: 'struct',
        type: 'structural:assembly',
        parentId: 'lvl',
        studSpacingIn: 16,
        floorSystem: 'slab-on-grade',
        wallOverrides: {
          wShared: { studSpacingIn: 12, isLoadBearing: true },
        },
      },
    }
    const fCtx = extractHvacFramingContext(framingScene, 'lvl')
    expect(fCtx.floorSystem).toBe('slab-on-grade')
    expect(fCtx.joistDepthIn).toBe(0)
    expect(fCtx.wallRules.get('wBonesOnly')).toEqual({
      construction: 'shear-wall',
      spacingIn: 12,
      isLoadBearing: true,
    })
    expect(fCtx.wallRules.get('wShared')).toEqual({
      construction: 'framed',
      spacingIn: 12,
      isLoadBearing: true,
    })

    const subSlabClearances = computeDuctFramingClearances({
      ductRunId: 'd_subslab',
      path: [
        [0, -0.25, 0],
        [3, -0.25, 0],
      ],
      shape: 'rectangular',
      widthIn: 14,
      heightIn: 8,
      diameterIn: 10,
      walls: [],
      framingContext: fCtx,
    })
    expect(subSlabClearances).toHaveLength(1)
    expect(subSlabClearances[0]?.codeCompliant).toBe(false)
    expect(subSlabClearances[0]?.codeRef).toContain('IMC 603.8')

    // 4. Zero hardcoded host-user directory paths in scripts/render-walkthrough-video.ts
    const walkthroughSrc = fs.readFileSync(path.join(rootDir, 'scripts', 'render-walkthrough-video.ts'), 'utf8')
    expect(walkthroughSrc).not.toMatch(/\/ho[m]e\//)
  })

  test('HVC-O5 & HVC-O6 UI: resolveCutawayBranchesForUnit scopes per dual-wing unit, clampBomInput bounds rates, and summarizeNodeFindingPill shows severity-matched count', () => {
    const dualWingScene: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', elevation: 0, height: 2.8 },
      westAhu: {
        id: 'westAhu',
        type: 'hvac:equipment',
        parentId: 'lvl',
        name: 'West Air Handler',
        equipmentKind: 'gas-furnace-96',
        position: [2, 0, 2],
        coolingTons: 3,
        gasBtuh: 80000,
        hasSecondaryDrainPan: false,
        hasFloatSwitch: false,
        hasDisconnectWithinSight: true,
      },
      westPlenum: {
        id: 'westPlenum',
        type: 'hvac:plenum',
        parentId: 'lvl',
        plenumKind: 'supply-plenum',
        position: [2, 1.5, 2],
      },
      westTrunk: {
        id: 'westTrunk',
        type: 'hvac:duct-run',
        parentId: 'lvl',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 14,
        height: 8,
        sourceNodeId: 'westPlenum',
        path: [
          [2, 2.5, 2],
          [5, 2.5, 2],
        ],
      },
      westBranch: {
        id: 'westBranch',
        type: 'hvac:duct-run',
        parentId: 'lvl',
        name: 'West Suite Supply Branch',
        system: 'supply-branch',
        shape: 'round',
        diameter: 6,
        airflowCfm: 140,
        sourceNodeId: 'westTrunk',
        path: [
          [4, 2.5, 2],
          [4, 2.7, 4],
        ],
      },
      eastAhu: {
        id: 'eastAhu',
        type: 'hvac:equipment',
        parentId: 'lvl',
        name: 'East Air Handler',
        equipmentKind: 'air-handler',
        position: [18, 0, 2],
        coolingTons: 2,
        hasSecondaryDrainPan: true,
        hasFloatSwitch: true,
        hasDisconnectWithinSight: true,
      },
      eastPlenum: {
        id: 'eastPlenum',
        type: 'hvac:plenum',
        parentId: 'lvl',
        plenumKind: 'supply-plenum',
        position: [18, 1.5, 2],
      },
      eastTrunk: {
        id: 'eastTrunk',
        type: 'hvac:duct-run',
        parentId: 'lvl',
        system: 'supply-trunk',
        shape: 'rectangular',
        width: 12,
        height: 8,
        sourceNodeId: 'eastPlenum',
        path: [
          [18, 2.5, 2],
          [22, 2.5, 2],
        ],
      },
      eastBranch: {
        id: 'eastBranch',
        type: 'hvac:duct-run',
        parentId: 'lvl',
        name: 'East Suite Supply Branch',
        system: 'supply-branch',
        shape: 'round',
        diameter: 6,
        airflowCfm: 110,
        sourceNodeId: 'eastTrunk',
        path: [
          [20, 2.5, 2],
          [20, 2.7, 4],
        ],
      },
    }
    const indoorUnits = [dualWingScene.westAhu!, dualWingScene.eastAhu!]
    const westBranches = resolveCutawayBranchesForUnit(dualWingScene, dualWingScene.westAhu!, indoorUnits)
    expect(westBranches.map((b) => b.label)).toEqual(['West Suite Supply Branch'])

    const eastBranches = resolveCutawayBranchesForUnit(dualWingScene, dualWingScene.eastAhu!, indoorUnits)
    expect(eastBranches.map((b) => b.label)).toEqual(['East Suite Supply Branch'])

    // Finite BOM input clamping
    expect(clampBomInput('250', 0, 100)).toBe(100)
    expect(clampBomInput('-15', 0, 100)).toBe(0)
    expect(clampBomInput('NaN', 0, 100)).toBe(0)
    expect(clampBomInput('Infinity', 0, 1000)).toBe(0)
    expect(clampBomInput('18.5', 0, 100)).toBe(18.5)

    // Severity-matched Inspector pill count (1 error + 2 warnings + 1 info -> NOT TO CODE (1), not 4!)
    const audit = auditSceneHvac(dualWingScene)
    const westFindings = audit.findings.filter((f) => f.nodeIds.includes('westAhu'))
    expect(westFindings.length).toBeGreaterThan(1)
    const errPill = summarizeNodeFindingPill(westFindings, 'IMC-2021')
    expect(errPill.label).toBe('NOT TO CODE (1)')

    const warnPill = summarizeNodeFindingPill(
      [
        { severity: 'warning' },
        { severity: 'info' },
        { severity: 'info' },
      ],
      'IMC-2021',
    )
    expect(warnPill.label).toBe('WARNINGS (1)')
  })

  test('Phase 4 delta: syncOnly exhaust avoids self-clash, synced gas furnaces populate gasBtuh/heatingBtuh/airflowCfm, and near-vertical rectangular risers stay orthonormal', () => {
    // 1. Synced range-hood & gas-furnace-80 / gas-furnace-96
    const syncScene: Record<string, SceneNodeLike> = {
      lvl: { object: 'node', id: 'lvl', type: 'level', name: 'Level 1', level: 0, elevation: 0 },
      wN: { object: 'node', id: 'wN', type: 'wall', parentId: 'lvl', start: [0, 0], end: [10, 0], thickness: 0.2, height: 2.8 },
      wE: { object: 'node', id: 'wE', type: 'wall', parentId: 'lvl', start: [10, 0], end: [10, 8], thickness: 0.2, height: 2.8 },
      wS: { object: 'node', id: 'wS', type: 'wall', parentId: 'lvl', start: [10, 8], end: [0, 8], thickness: 0.2, height: 2.8 },
      wW: { object: 'node', id: 'wW', type: 'wall', parentId: 'lvl', start: [0, 8], end: [0, 0], thickness: 0.2, height: 2.8 },
      hoodItem: {
        object: 'node',
        id: 'hoodItem',
        type: 'item',
        name: 'Under-Cabinet Range Hood',
        parentId: 'lvl',
        position: [0.35, 1.95, 4.0],
      },
      f80Item: {
        object: 'node',
        id: 'f80Item',
        type: 'item',
        name: '80% Gas Furnace',
        parentId: 'lvl',
        position: [7.0, 0, 6.0],
      },
      f96Item: {
        object: 'node',
        id: 'f96Item',
        type: 'item',
        name: '96% Gas Furnace',
        parentId: 'lvl',
        position: [8.5, 0, 6.0],
      },
    }
    const syncPlan = planHvacAutoPopulate(syncScene, {
      levelId: 'lvl',
      syncOnly: true,
      plenumLocation: 'conditioned-soffit',
    })
    // Range hood exits straight out West wall at z = 4.0 without self-clashing dogleg
    const hoodRun = syncPlan.ductRuns.find((r) => r.system === 'exhaust-duct')!
    expect(hoodRun).toBeDefined()
    const endPt = hoodRun.path[hoodRun.path.length - 1]!
    expect(Math.abs(endPt[2] - 4.0)).toBeLessThan(0.05)

    // Synced furnaces carry gasBtuh, heatingBtuh, and airflowCfm
    const f80 = syncPlan.equipment.find((e) => e.equipmentKind === 'gas-furnace-80')!
    const f96 = syncPlan.equipment.find((e) => e.equipmentKind === 'gas-furnace-96')!
    expect(f80.gasBtuh).toBe(60000)
    expect(f80.heatingBtuh).toBe(48000)
    expect(f80.airflowCfm).toBe(1200)
    expect(f96.gasBtuh).toBe(60000)
    expect(f96.heatingBtuh).toBe(57600)
    const syncedScene = applyPlanToScene(syncScene, syncPlan)
    expect(buildHvacSchedule(syncedScene).totalFurnaceGasBtuh).toBe(120000)

    // 2. Near-vertical rectangular riser (0.99 <= |dir.y| < 1) preserves unit quaternion and exact endpoint alignment
    const nearVertCad = buildDuctRunCad({
      id: 'near_vert',
      path: [
        [0, 0.5, 0],
        [2, 0.5, 0],
        [2, 2.5, 0.25],
      ],
      system: 'supply-trunk',
      shape: 'rectangular',
      material: 'galvanized-sheet',
      widthIn: 20,
      heightIn: 8,
      diameterIn: 14,
    })
    const meshes: Mesh[] = []
    nearVertCad.traverse((o) => {
      if (o instanceof Mesh) meshes.push(o)
    })
    const riserMesh = meshes[meshes.length - 1]!
    expect(riserMesh.quaternion.length()).toBeCloseTo(1, 6)
    riserMesh.updateMatrixWorld(true)
    const topCenter = new Vector3(0, 0.5, 0).applyMatrix4(riserMesh.matrixWorld)
    expect(topCenter.distanceTo(new Vector3(2, 2.5, 0.25))).toBeLessThan(0.01)
  })
})
