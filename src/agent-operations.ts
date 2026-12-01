/**
 * Pure Agent Operations (`@kruschdev/pascal-plugin-hvac/agent-operations`).
 * Runs identically in Pascal's MCP server, detached scene runtime, or live editor tab
 * in a single undo step (`DECISIONS.md` E-016 & E-018).
 */

import type { AnyNode } from '@pascal-app/core'
import type { AgentContext, AgentOperations, SceneNodes } from '@pascal-app/core/agent-operations'
import { refuse } from '@pascal-app/core/agent-tools'
import { type HvacAuditResult, auditSceneHvac } from './imc/audit'
import { findExplicitBlueprintHvacNodes, planHvacAutoPopulate } from './imc/autopopulate'
import {
  type DuctFramingClearance,
  type ElectricalPowerDemand,
  type SceneNodeLike,
  type Vec3,
  belongsToLevel,
  computeDuctFramingClearances,
  extractHvacFramingContext,
  getHvacEquipmentElectricalDemand,
} from './imc/framing-interop'
import { type HvacBomResult, buildHvacBom, formatHvacBomCsv } from './imc/pricing'
import {
  type HvacObstacle,
  collectSceneFramingClearances,
  distancePointToSegment2D,
  extractHvacObstacles,
  extractWallSegments,
  resolveLevelHeightM,
  routeCondensateDrain,
  routeHvacDuctRun,
} from './imc/routing'
import { type HvacSchedule, buildHvacSchedule, formatHvacScheduleCsv } from './imc/schedule'
import {
  type DuctAirMaterial,
  DuctNetworkSizingError,
  type DuctResizePatchBatch,
  type ManualDFanStaticInput,
  type ManualDNetworkItem,
  type ManualDNetworkSizingResult,
  buildDuctResizePatches,
  extractSceneDuctNetwork,
  sizeManualDDuctNetwork,
} from './imc/duct-network'
import { calculateDuctHydraulics, sizeDuctForCfm } from './imc/sizing'
import {
  type ClimateZone,
  type CodeEdition,
  type DuctMaterial,
  type DuctPlenumLocation,
  type DuctShape,
  HVAC_EQUIPMENT_SPECS,
  HVAC_TERMINAL_SPECS,
  type HvacDuctSystem,
  type HvacEquipmentKind,
  type HvacPlenumKind,
  type HvacSystemType,
  type HvacSystemTypeInput,
  type HvacTerminalKind,
  type OccupancyType,
  type RefrigerantType,
  normalizeHvacSystemType,
} from './imc/tables'

function asRecord(nodes: SceneNodes): Readonly<Record<string, SceneNodeLike>> {
  return nodes as unknown as Readonly<Record<string, SceneNodeLike>>
}

function resolveLevelId(nodes: SceneNodes, requested: string | undefined, ctx: AgentContext): string | null {
  if (requested && nodes[requested]) return requested
  if (ctx.activeLevelId && nodes[ctx.activeLevelId]) return ctx.activeLevelId
  for (const n of Object.values(nodes)) {
    if ((n as { type?: string }).type === 'level') return (n as { id: string }).id
  }
  return null
}

function deterministicId(prefix: string, nodes: SceneNodes): string {
  let idx = 1
  while (nodes[`${prefix}_${idx}`]) idx += 1
  return `${prefix}_${idx}`
}

export type HvacOpChanges = {
  create?: Array<{ node: AnyNode; parentId: string }>
  delete?: string[]
}

export const hvacAgentOperations = {
  hvac_place_equipment: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      equipmentKind?: HvacEquipmentKind
      position: [number, number, number]
      rotation?: number
      roomName?: string
      coolingTons?: number
      gasBtuh?: number
      heatStripKw?: number
      refrigerant?: RefrigerantType
      occupancy?: OccupancyType
      useDefaultMountHeight?: boolean
      autoConnect?: boolean
    },
    ctx: AgentContext,
  ): {
    result: {
      nodeId: string
      name: string
      equipmentKind: HvacEquipmentKind
      levelId: string
      electricalDemand: ElectricalPowerDemand
      gasBtuh: number
      connectedDuctRunCount?: number
    }
    changes: HvacOpChanges
  } => {
    const levelId = resolveLevelId(nodes, input.levelId, ctx)
    if (!levelId) refuse('level_not_found', 'No level found in scene to host HVAC equipment.')
    const kind = input.equipmentKind ?? 'air-handler'
    const spec = HVAC_EQUIPMENT_SPECS[kind]
    const id = deterministicId('hvaceq', nodes)
    const tons = input.coolingTons ?? (kind === 'erv-ventilator' || kind === 'bath-exhaust-fan' || kind === 'range-hood' || kind === 'dehumidifier-whole-house' ? 0 : 3)
    const gasBtuh = input.gasBtuh ?? (spec.usesFuelGas ? 60000 : 0)
    const heatStripKw = input.heatStripKw ?? (kind === 'air-handler' ? 10 : 0)
    const electricalDemand = getHvacEquipmentElectricalDemand({
      kind,
      coolingTons: tons,
      heatStripKw,
      occupancy: input.occupancy ?? 'residential',
    })
    const pos: [number, number, number] = [
      input.position[0],
      input.useDefaultMountHeight === true && input.position[1] === 0 && spec.defaultMountY > 0
        ? spec.defaultMountY
        : input.position[1],
      input.position[2],
    ]
    const isHeatPump =
      kind === 'heat-pump-condenser' ||
      kind === 'mini-split-outdoor' ||
      kind === 'mini-split-indoor' ||
      kind === 'rooftop-package-unit'
    const heatingBtuh =
      kind === 'ac-condenser'
        ? 0
        : kind === 'gas-furnace-80'
          ? Math.round(gasBtuh * 0.8)
          : kind === 'gas-furnace-96'
            ? Math.round(gasBtuh * 0.96)
            : kind === 'air-handler'
              ? Math.round(heatStripKw * 3412)
              : tons > 0
                ? Math.round(tons * 12000)
                : 0
    const needsCondensate =
      !spec.isOutdoor && (kind === 'gas-furnace-80' || kind === 'air-handler' ? tons > 0 : spec.needsCondensate)
    const nodeName = input.name ?? spec.label
    const node = {
      object: 'node',
      id,
      type: 'hvac:equipment',
      name: nodeName,
      parentId: levelId,
      visible: true,
      metadata: {},
      position: pos,
      rotation: input.rotation ?? 0,
      equipmentKind: kind,
      roomName: input.roomName ?? 'Mechanical',
      coolingTons: tons,
      heatingBtuh,
      gasBtuh,
      ...(kind === 'air-handler' ? { heatStripKw } : {}),
      airflowCfm: tons > 0 ? Math.round(tons * 400) : kind === 'bath-exhaust-fan' ? 80 : kind === 'range-hood' ? 250 : 120,
      seer2: tons > 0 ? 15.2 : 0,
      hspf2: tons > 0 && isHeatPump ? 7.5 : 0,
      refrigerant: input.refrigerant ?? 'R-454B',
      hasSecondaryDrainPan: needsCondensate,
      hasFloatSwitch: needsCondensate,
      hasDisconnectWithinSight: true,
      electricalDemand,
    } as unknown as AnyNode

    const created: Array<{ node: AnyNode; parentId: string }> = [{ node, parentId: levelId }]
    let connectedDuctRunCount = 0

    if (
      input.autoConnect === true &&
      (kind === 'heat-pump-condenser' || kind === 'ac-condenser' || kind === 'mini-split-outdoor')
    ) {
      const record = asRecord(nodes)
      const linkedIndoorIds = new Set<string>()
      for (const n of Object.values(record)) {
        if (n.type === 'hvac:duct-run' && n.system === 'refrigerant-lineset' && belongsToLevel(record, n, levelId)) {
          if (typeof n.sourceNodeId === 'string') linkedIndoorIds.add(n.sourceNodeId)
          if (typeof n.targetNodeId === 'string') linkedIndoorIds.add(n.targetNodeId)
        }
      }
      const isMiniSplit = kind === 'mini-split-outdoor'
      const indoorCandidates = Object.values(record).filter((n) => {
        if (!belongsToLevel(record, n, levelId) || !Array.isArray(n.position) || n.position.length < 3) return false
        if (isMiniSplit) {
          return (
            (n.type === 'hvac:equipment' && n.equipmentKind === 'mini-split-indoor') ||
            (n.type === 'hvac:terminal' && n.terminalKind === 'mini-split-wall-head')
          )
        }
        return (
          n.type === 'hvac:equipment' &&
          (n.equipmentKind === 'air-handler' ||
            n.equipmentKind === 'gas-furnace-96' ||
            n.equipmentKind === 'gas-furnace-80')
        )
      })
      indoorCandidates.sort((a, b) => {
        const aLinked = linkedIndoorIds.has(a.id) ? 1 : 0
        const bLinked = linkedIndoorIds.has(b.id) ? 1 : 0
        if (aLinked !== bLinked) return aLinked - bLinked
        const da = Math.hypot(Number(a.position![0]) - pos[0], Number(a.position![2]) - pos[2])
        const db = Math.hypot(Number(b.position![0]) - pos[0], Number(b.position![2]) - pos[2])
        return da - db
      })
      const indoorMatch = indoorCandidates[0]
      if (indoorMatch && Array.isArray(indoorMatch.position)) {
        const obstacles = extractHvacObstacles(record, levelId)
        const levelH = resolveLevelHeightM(record, levelId)
        const isWallHead =
          indoorMatch.type === 'hvac:terminal' || indoorMatch.equipmentKind === 'mini-split-indoor'
        const fromPt: Vec3 = [
          Number(indoorMatch.position[0]),
          Number(indoorMatch.position[1]) + (isWallHead ? 0 : 0.95),
          Number(indoorMatch.position[2]),
        ]
        const toPt: Vec3 = [pos[0], pos[1] + 0.25, pos[2]]
        const r = routeHvacDuctRun({
          from: fromPt,
          to: toPt,
          plenumY: levelH + 0.25,
          ductHalfSpanM: 0.03,
          allowDiagonalBranch: false,
          obstacles,
        })
        const ductId = deterministicId('hvacduct', nodes)
        created.push({
          node: {
            object: 'node',
            id: ductId,
            type: 'hvac:duct-run',
            name: `Refrigerant Lineset (${input.refrigerant ?? 'R-454B'})`,
            parentId: levelId,
            visible: true,
            metadata: {},
            path: r.path,
            system: 'refrigerant-lineset',
            shape: 'round',
            material: 'insulated-copper',
            width: 2,
            height: 2,
            diameter: 2,
            airflowCfm: 0,
            velocityFpm: 0,
            frictionRateInWgPer100Ft: 0,
            insulationR: 4,
            sourceNodeId: indoorMatch.id,
            targetNodeId: id,
            showFramingClearances: true,
          } as unknown as AnyNode,
          parentId: levelId,
        })
        connectedDuctRunCount = 1
      }
    }

    return {
      result: {
        nodeId: id,
        name: nodeName,
        equipmentKind: kind,
        levelId,
        electricalDemand,
        gasBtuh,
        ...(input.autoConnect ? { connectedDuctRunCount } : {}),
      },
      changes: { create: created },
    }
  },

  hvac_place_plenum: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      plenumKind?: HvacPlenumKind
      position: [number, number, number]
      rotation?: number
      widthIn?: number
      heightIn?: number
      depthIn?: number
      airflowCfm?: number
    },
    ctx: AgentContext,
  ): {
    result: { nodeId: string; name: string; plenumKind: HvacPlenumKind; levelId: string }
    changes: HvacOpChanges
  } => {
    const levelId = resolveLevelId(nodes, input.levelId, ctx)
    if (!levelId) refuse('level_not_found', 'No level found in scene to host HVAC plenum.')
    const id = deterministicId('hvacpl', nodes)
    const kind = input.plenumKind ?? 'supply-plenum'
    const widthIn = input.widthIn ?? 18
    const heightIn = input.heightIn ?? 10
    const depthIn = input.depthIn ?? 24
    const nodeName = input.name ?? `${kind} (${widthIn}"x${heightIn}")`
    const node = {
      object: 'node',
      id,
      type: 'hvac:plenum',
      name: nodeName,
      parentId: levelId,
      visible: true,
      metadata: {},
      position: input.position,
      rotation: input.rotation ?? 0,
      plenumKind: kind,
      widthIn,
      heightIn,
      depthIn,
      airflowCfm: input.airflowCfm ?? 1200,
      staticPressureInWg: kind === 'return-plenum' ? -0.2 : 0.25,
      insulationR: 8,
    } as unknown as AnyNode

    return {
      result: { nodeId: id, name: nodeName, plenumKind: kind, levelId },
      changes: { create: [{ node, parentId: levelId }] },
    }
  },

  hvac_place_terminal: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      terminalKind?: HvacTerminalKind
      position: [number, number, number]
      rotation?: number
      roomName?: string
      designCfm?: number
      neckSizeIn?: number
      useDefaultMountHeight?: boolean
      autoConnect?: boolean
      occupancy?: OccupancyType
      plenumLocation?: DuctPlenumLocation
    },
    ctx: AgentContext,
  ): {
    result: {
      nodeId: string
      name: string
      terminalKind: HvacTerminalKind
      designCfm: number
      neckSizeIn: number
      connectedDuctRunCount?: number
    }
    changes: HvacOpChanges
  } => {
    const levelId = resolveLevelId(nodes, input.levelId, ctx)
    if (!levelId) refuse('level_not_found', 'No level found in scene to host HVAC terminal.')
    const kind = input.terminalKind ?? 'supply-ceiling-diffuser'
    const spec = HVAC_TERMINAL_SPECS[kind]
    const id = deterministicId('hvacterm', nodes)
    const pos: [number, number, number] = [
      input.position[0],
      input.useDefaultMountHeight === true && input.position[1] === 0 && spec.defaultMountY > 0
        ? spec.defaultMountY
        : input.position[1],
      input.position[2],
    ]
    const cfm = input.designCfm ?? spec.defaultCfm
    const neckSizeIn = input.neckSizeIn ?? spec.defaultNeckIn
    const nodeName = input.name ?? spec.label
    const node = {
      object: 'node',
      id,
      type: 'hvac:terminal',
      name: nodeName,
      parentId: levelId,
      visible: true,
      metadata: {},
      position: pos,
      rotation: input.rotation ?? 0,
      terminalKind: kind,
      roomName: input.roomName ?? 'Living Room',
      designCfm: cfm,
      neckSizeIn,
      throwFt: cfm > 0 ? Math.min(18, Math.max(6, Math.round(cfm / 12))) : 0,
    } as unknown as AnyNode

    const created: Array<{ node: AnyNode; parentId: string }> = [{ node, parentId: levelId }]
    let connectedDuctRunCount = 0

    const isSupply =
      kind === 'supply-floor-register' || kind === 'supply-wall-register' || kind === 'supply-ceiling-diffuser'
    const isReturn = kind === 'return-grille'
    const isMiniSplitHead = kind === 'mini-split-wall-head'
    if (input.autoConnect === true && isMiniSplitHead) {
      const record = asRecord(nodes)
      const outdoorUnits = Object.values(record)
        .filter(
          (n) =>
            n.type === 'hvac:equipment' &&
            n.equipmentKind === 'mini-split-outdoor' &&
            belongsToLevel(record, n, levelId) &&
            Array.isArray(n.position) &&
            n.position.length >= 3,
        )
        .sort(
          (a, b) =>
            Math.hypot(Number(a.position![0]) - pos[0], Number(a.position![2]) - pos[2]) -
            Math.hypot(Number(b.position![0]) - pos[0], Number(b.position![2]) - pos[2]),
        )
      const outdoor = outdoorUnits[0]
      if (outdoor && Array.isArray(outdoor.position)) {
        const obstacles = extractHvacObstacles(record, levelId)
        const levelH = resolveLevelHeightM(record, levelId)
        const r = routeHvacDuctRun({
          from: [Number(outdoor.position[0]), Number(outdoor.position[1]) + 0.25, Number(outdoor.position[2])],
          to: pos,
          plenumY: Math.min(levelH - 0.18, pos[1] + 0.15),
          ductHalfSpanM: 0.03,
          allowDiagonalBranch: false,
          obstacles,
        })
        const ductId = deterministicId('hvacduct', nodes)
        created.push({
          node: {
            object: 'node',
            id: ductId,
            type: 'hvac:duct-run',
            name: `Mini-Split Lineset (${input.roomName ?? 'Room'})`,
            parentId: levelId,
            visible: true,
            metadata: {},
            path: r.path,
            system: 'refrigerant-lineset',
            shape: 'round',
            material: 'insulated-copper',
            width: 2,
            height: 2,
            diameter: 2,
            airflowCfm: 0,
            velocityFpm: 0,
            frictionRateInWgPer100Ft: 0,
            insulationR: 4,
            sourceNodeId: outdoor.id,
            targetNodeId: id,
            showFramingClearances: true,
          } as unknown as AnyNode,
          parentId: levelId,
        })
        connectedDuctRunCount = 1
      }
    } else if (input.autoConnect === true && (isSupply || isReturn)) {
      const record = asRecord(nodes)
      const levelH = resolveLevelHeightM(record, levelId)
      const explicitPlenumLoc = input.plenumLocation
      const plenumLoc = explicitPlenumLoc ?? 'attic'
      const defaultPlenumY = plenumLoc === 'attic' ? levelH + 0.28 : plenumLoc === 'conditioned-soffit' ? levelH - 0.22 : -0.26
      const targetSys = isSupply ? 'supply-trunk' : 'return-trunk'
      let bestTap: Vec3 | null = null
      let bestSourceId: string | undefined
      let bestDist = Infinity
      let tappedExistingTrunk = false
      for (const n of Object.values(record)) {
        if (!belongsToLevel(record, n, levelId)) continue
        if (n.type === 'hvac:duct-run' && n.system === targetSys && Array.isArray(n.path) && n.path.length >= 2) {
          const pts = n.path as Vec3[]
          for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1]!
            const b = pts[i]!
            const proj = distancePointToSegment2D(pos[0], pos[2], a[0], a[2], b[0], b[2])
            if (proj.dist < bestDist) {
              bestDist = proj.dist
              const tapY = Math.round((a[1] + (b[1] - a[1]) * proj.t) * 100) / 100
              bestTap = [Math.round(proj.closestX * 100) / 100, tapY, Math.round(proj.closestZ * 100) / 100]
              bestSourceId = n.id
              tappedExistingTrunk = true
            }
          }
        }
      }
      if (!bestTap) {
        const ahu = Object.values(record).find(
          (n) =>
            n.type === 'hvac:equipment' &&
            belongsToLevel(record, n, levelId) &&
            (n.equipmentKind === 'air-handler' ||
              n.equipmentKind === 'gas-furnace-96' ||
              n.equipmentKind === 'gas-furnace-80') &&
            Array.isArray(n.position) &&
            n.position.length >= 3,
        )
        if (ahu && Array.isArray(ahu.position)) {
          bestTap = [Number(ahu.position[0]), defaultPlenumY, Number(ahu.position[2])]
          bestSourceId = ahu.id
        }
      }
      if (bestTap) {
        const effPlenumY = tappedExistingTrunk ? bestTap[1] : defaultPlenumY
        const inAttic = effPlenumY >= levelH + 0.05
        const effCfm = Math.max(40, cfm)
        const occ = input.occupancy ?? 'residential'
        const mat: DuctMaterial = inAttic ? 'flex-r8' : 'flex-r6'
        const sized = sizeDuctForCfm({ cfm: effCfm, shape: 'round', material: mat, isTrunk: false, isReturn, occupancy: occ })
        const obstacles = extractHvacObstacles(record, levelId)
        const r = routeHvacDuctRun({
          from: isSupply ? bestTap : pos,
          to: isSupply ? pos : bestTap,
          plenumY: effPlenumY,
          ductHalfSpanM: Math.max(0.08, (sized.diameterIn * 0.0254) / 2),
          allowDiagonalBranch: false,
          obstacles,
        })
        const ductId = deterministicId('hvacduct', nodes)
        created.push({
          node: {
            object: 'node',
            id: ductId,
            type: 'hvac:duct-run',
            name: `${sized.diameterIn}" ${isReturn ? 'Return' : 'Supply'} Branch (${input.roomName ?? 'Room'}, ${effCfm} CFM)`,
            parentId: levelId,
            visible: true,
            metadata: {},
            path: r.path,
            system: isReturn ? 'return-branch' : 'supply-branch',
            shape: 'round',
            material: mat,
            width: Math.max(2, sized.diameterIn),
            height: Math.max(2, sized.diameterIn),
            diameter: sized.diameterIn,
            airflowCfm: effCfm,
            velocityFpm: sized.velocityFpm,
            frictionRateInWgPer100Ft: sized.frictionRateInWgPer100Ft,
            insulationR: inAttic ? 8 : 6,
            sourceNodeId: isSupply ? bestSourceId : id,
            targetNodeId: isSupply ? id : bestSourceId,
            showFramingClearances: true,
          } as unknown as AnyNode,
          parentId: levelId,
        })
        connectedDuctRunCount = 1
      }
    }

    return {
      result: {
        nodeId: id,
        name: nodeName,
        terminalKind: kind,
        designCfm: cfm,
        neckSizeIn,
        ...(input.autoConnect ? { connectedDuctRunCount } : {}),
      },
      changes: { create: created },
    }
  },

  hvac_route_duct: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      from: [number, number, number]
      to: [number, number, number]
      system?: HvacDuctSystem
      shape?: DuctShape
      material?: DuctMaterial
      width?: number
      height?: number
      diameter?: number
      airflowCfm?: number
      insulationR?: number
      occupancy?: OccupancyType
      plenumLocation?: DuctPlenumLocation
    },
    ctx: AgentContext,
  ): {
    result: {
      nodeId: string
      lengthFt: number
      velocityFpm: number
      detoured: boolean
      clashes: HvacObstacle[]
      clearances: DuctFramingClearance[]
      warnings?: string[]
    }
    changes: HvacOpChanges
  } => {
    const levelId = resolveLevelId(nodes, input.levelId, ctx)
    if (!levelId) refuse('level_not_found', 'No level found in scene to route HVAC duct.')
    const record = asRecord(nodes)
    const system = input.system ?? 'supply-branch'
    const isTrunk = system === 'supply-trunk' || system === 'return-trunk'
    const isReturn = system === 'return-trunk' || system === 'return-branch'
    const shape: DuctShape = input.shape ?? (isTrunk ? 'rectangular' : 'round')
    const material: DuctMaterial =
      input.material ??
      (system === 'refrigerant-lineset'
        ? 'insulated-copper'
        : system === 'condensate-drain'
          ? 'pvc-condensate'
          : isTrunk || system === 'exhaust-duct' || system === 'fresh-air-erv'
            ? 'galvanized-sheet'
            : 'flex-r8')

    const occupancy: OccupancyType = input.occupancy ?? 'residential'
    const cfm = input.airflowCfm ?? (system === 'refrigerant-lineset' || system === 'condensate-drain' ? 0 : isTrunk ? 1000 : 120)
    const autoSized = cfm > 0 ? sizeDuctForCfm({ cfm, shape, material, system, isTrunk, isReturn, occupancy }) : null
    const defaultRoundIn = system === 'condensate-drain' ? 0.75 : system === 'refrigerant-lineset' ? 2 : 6
    const diameter = input.diameter ?? (shape === 'round' ? (autoSized?.diameterIn ?? defaultRoundIn) : (autoSized?.diameterIn ?? 12))
    const width =
      input.width ??
      (shape === 'rectangular' ? (autoSized?.widthIn ?? 16) : Math.max(2, diameter))
    const height =
      input.height ??
      (shape === 'rectangular' ? (autoSized?.heightIn ?? 8) : Math.max(2, diameter))

    const hyd =
      cfm > 0
        ? calculateDuctHydraulics({
            cfm,
            shape,
            diameterIn: diameter,
            widthIn: width,
            heightIn: height,
            material,
            system,
            isTrunk,
            isReturn,
            occupancy,
          })
        : null

    const obstacles = extractHvacObstacles(record, levelId)
    const levelH = resolveLevelHeightM(record, levelId)
    const plenumLoc = input.plenumLocation ?? 'attic'
    const plenumY = plenumLoc === 'attic' ? levelH + 0.28 : plenumLoc === 'conditioned-soffit' ? levelH - 0.22 : -0.26

    let path: Vec3[]
    let lengthFt: number
    let detoured: boolean
    let clashes: HvacObstacle[]
    let routeWarnings: string[] = []

    if (system === 'condensate-drain') {
      const r = routeCondensateDrain({ from: input.from, to: input.to, obstacles })
      path = r.path
      lengthFt = r.lengthFt
      detoured = r.detoured
      clashes = r.clashes
      routeWarnings = r.warnings
    } else {
      const halfSpan =
        shape === 'round'
          ? Math.max(0.03, (diameter * 0.0254) / 2)
          : {
              horizontal: Math.max(0.08, (width * 0.0254) / 2),
              vertical: Math.max(0.04, (height * 0.0254) / 2),
            }
      const r = routeHvacDuctRun({
        from: input.from,
        to: input.to,
        plenumY,
        ductHalfSpanM: halfSpan,
        allowDiagonalBranch: false,
        obstacles,
      })
      path = r.path
      lengthFt = r.lengthFt
      detoured = r.detoured
      clashes = r.clashes
    }

    const id = deterministicId('hvacduct', nodes)
    const walls = extractWallSegments(record, levelId)
    const framingContext = extractHvacFramingContext(record, levelId)
    const clearances = computeDuctFramingClearances({
      ductRunId: id,
      path,
      shape,
      widthIn: width,
      heightIn: height,
      diameterIn: diameter,
      walls,
      framingContext,
    })

    const insulationR =
      input.insulationR ??
      (system === 'condensate-drain' ? 0 : system === 'refrigerant-lineset' ? 4 : plenumLoc === 'attic' ? 8 : 6)

    const node = {
      object: 'node',
      id,
      type: 'hvac:duct-run',
      name: input.name ?? `${shape === 'rectangular' ? `${width}"x${height}"` : `${diameter}"`} ${system}`,
      parentId: levelId,
      visible: true,
      metadata: {},
      path,
      system,
      shape,
      material,
      width,
      height,
      diameter,
      airflowCfm: cfm,
      velocityFpm: hyd?.velocityFpm ?? 0,
      frictionRateInWgPer100Ft: hyd?.frictionRateInWgPer100Ft ?? 0,
      insulationR,
      showFramingClearances: true,
    } as unknown as AnyNode

    return {
      result: {
        nodeId: id,
        lengthFt,
        velocityFpm: hyd?.velocityFpm ?? 0,
        detoured,
        clashes,
        clearances,
        ...(routeWarnings.length > 0 ? { warnings: routeWarnings } : {}),
      },
      changes: { create: [{ node, parentId: levelId }] },
    }
  },

  hvac_autopopulate: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      codeEdition?: CodeEdition
      occupancy?: OccupancyType
      climateZone?: ClimateZone
      systemType?: HvacSystemTypeInput
      plenumLocation?: DuctPlenumLocation
      refrigerant?: RefrigerantType
      includeErv?: boolean
      includeExhaustFans?: boolean
      clearExisting?: boolean
      syncOnly?: boolean
      preserveBlueprintLayout?: boolean
    },
    ctx: AgentContext,
  ): {
    result: {
      levelId: string
      summary: string
      recommendedTons: number
      designTotalCfm: number
      equipmentCount: number
      plenumCount: number
      terminalCount: number
      ductRunCount: number
      audit: HvacAuditResult
    }
    changes: HvacOpChanges
  } => {
    const levelId = resolveLevelId(nodes, input.levelId, ctx)
    if (!levelId) refuse('level_not_found', 'No level found in scene to auto-populate HVAC.')

    const syncOnly = input.syncOnly === true
    const preserveBlueprintLayout = input.preserveBlueprintLayout ?? (input.clearExisting === false)
    const deleteIds: string[] = []
    const baseNodes: Record<string, SceneNodeLike> = { ...asRecord(nodes) }
    const shouldPreserveExisting =
      !syncOnly && preserveBlueprintLayout && findExplicitBlueprintHvacNodes(baseNodes, levelId).length > 0
    if (!syncOnly && input.clearExisting !== false && !shouldPreserveExisting) {
      for (const [id, n] of Object.entries(baseNodes)) {
        if (n.type.startsWith('hvac:') && belongsToLevel(baseNodes, n, levelId)) {
          deleteIds.push(id)
          delete baseNodes[id]
        }
      }
    }

    const plan = planHvacAutoPopulate(baseNodes, {
      levelId,
      codeEdition: input.codeEdition,
      occupancy: input.occupancy,
      climateZone: input.climateZone,
      systemType: input.systemType ? normalizeHvacSystemType(input.systemType) : undefined,
      plenumLocation: input.plenumLocation,
      refrigerant: input.refrigerant,
      includeErv: input.includeErv,
      includeExhaustFans: input.includeExhaustFans,
      syncOnly,
      preserveBlueprintLayout,
    })

    const created: Array<{ node: AnyNode; parentId: string }> = []
    const simulated: Record<string, SceneNodeLike> = { ...baseNodes }

    for (const eq of plan.equipment) {
      const node = { object: 'node', ...eq, type: 'hvac:equipment', parentId: levelId, visible: true, metadata: {} }
      created.push({ node: node as unknown as AnyNode, parentId: levelId })
      simulated[eq.id] = node as unknown as SceneNodeLike
    }
    for (const pl of plan.plenums) {
      const node = { object: 'node', ...pl, type: 'hvac:plenum', parentId: levelId, visible: true, metadata: {} }
      created.push({ node: node as unknown as AnyNode, parentId: levelId })
      simulated[pl.id] = node as unknown as SceneNodeLike
    }
    for (const t of plan.terminals) {
      const node = { object: 'node', ...t, type: 'hvac:terminal', parentId: levelId, visible: true, metadata: {} }
      created.push({ node: node as unknown as AnyNode, parentId: levelId })
      simulated[t.id] = node as unknown as SceneNodeLike
    }
    for (const d of plan.ductRuns) {
      const node = { object: 'node', ...d, type: 'hvac:duct-run', parentId: levelId, visible: true, metadata: {} }
      created.push({ node: node as unknown as AnyNode, parentId: levelId })
      simulated[d.id] = node as unknown as SceneNodeLike
    }

    const audit = auditSceneHvac(simulated, {
      codeEdition: plan.codeEdition,
      climateZone: plan.climateZone,
      occupancy: input.occupancy,
    })

    return {
      result: {
        levelId,
        summary: plan.summary,
        recommendedTons: plan.load.recommendedTons,
        designTotalCfm: plan.load.designTotalCfm,
        equipmentCount: plan.equipment.length,
        plenumCount: plan.plenums.length,
        terminalCount: plan.terminals.length,
        ductRunCount: plan.ductRuns.length,
        audit,
      },
      changes: {
        ...(deleteIds.length > 0 ? { delete: deleteIds } : {}),
        create: created,
      },
    }
  },

  hvac_calculate_loads: (
    nodes: SceneNodes,
    input: {
      codeEdition?: CodeEdition
      climateZone?: ClimateZone
      occupancy?: OccupancyType
      systemType?: HvacSystemTypeInput
    },
  ): {
    result: {
      manualJ: HvacSchedule['manualJ']
      equipmentRec: HvacSchedule['equipmentRec']
      ventilation: HvacSchedule['ventilation']
      insulation: HvacSchedule['insulation']
      electricalCoordination: HvacSchedule['electricalCoordination']
      totalFurnaceGasBtuh: number
    }
  } => {
    const schedule = buildHvacSchedule(asRecord(nodes), {
      codeEdition: input.codeEdition ?? 'IMC-2021',
      climateZone: input.climateZone ?? '4A',
      occupancy: input.occupancy ?? 'residential',
      systemType: normalizeHvacSystemType(input.systemType),
    })
    return {
      result: {
        manualJ: schedule.manualJ,
        equipmentRec: schedule.equipmentRec,
        ventilation: schedule.ventilation,
        insulation: schedule.insulation,
        electricalCoordination: schedule.electricalCoordination,
        totalFurnaceGasBtuh: schedule.totalFurnaceGasBtuh,
      },
    }
  },

  hvac_generate_schedule: (
    nodes: SceneNodes,
    input: {
      codeEdition?: CodeEdition
      climateZone?: ClimateZone
      occupancy?: OccupancyType
      laborRateUsd?: number
      materialMarkupPct?: number
      salesTaxPct?: number
      includeInsulation?: boolean
    },
  ): {
    result: {
      schedule: HvacSchedule
      bom: HvacBomResult
      clearances: DuctFramingClearance[]
      scheduleCsv: string
      bomCsv: string
    }
  } => {
    const record = asRecord(nodes)
    const schedule = buildHvacSchedule(record, {
      codeEdition: input.codeEdition ?? 'IMC-2021',
      climateZone: input.climateZone ?? '4A',
      occupancy: input.occupancy ?? 'residential',
    })
    const bom = buildHvacBom(record, {
      codeEdition: input.codeEdition ?? 'IMC-2021',
      climateZone: input.climateZone ?? '4A',
      occupancy: input.occupancy ?? 'residential',
      laborRateUsd: input.laborRateUsd ?? 120,
      materialMarkupPct: input.materialMarkupPct ?? 0,
      salesTaxPct: input.salesTaxPct ?? 0,
      includeInsulation: input.includeInsulation ?? true,
      schedule,
    })
    const clearances = collectSceneFramingClearances(record)
    return {
      result: {
        schedule,
        bom,
        clearances,
        scheduleCsv: formatHvacScheduleCsv(schedule),
        bomCsv: formatHvacBomCsv(bom),
      },
    }
  },

  hvac_audit_imc: (
    nodes: SceneNodes,
    input: { codeEdition?: CodeEdition; climateZone?: ClimateZone; occupancy?: OccupancyType },
  ): { result: HvacAuditResult } => {
    const audit = auditSceneHvac(asRecord(nodes), {
      codeEdition: input.codeEdition ?? 'IMC-2021',
      climateZone: input.climateZone ?? '4A',
      occupancy: input.occupancy,
    })
    return { result: audit }
  },

  hvac_size_duct_network: (
    nodes: SceneNodes,
    input: {
      items?: ManualDNetworkItem[]
      fan?: ManualDFanStaticInput
      occupancy?: OccupancyType
      defaultMaterial?: DuctAirMaterial
      frictionRateInWgPer100Ft?: number
      toleranceM?: number
      includePatches?: boolean
      metadataKey?: string
    },
  ): {
    result: ManualDNetworkSizingResult & {
      source: 'explicit' | 'scene'
      patchBatch?: DuctResizePatchBatch
    }
  } => {
    const source = input.items ? 'explicit' : 'scene'
    const sceneRecord = asRecord(nodes)
    try {
      const items =
        input.items ??
        extractSceneDuctNetwork(sceneRecord, {
          toleranceM: input.toleranceM ?? 0.15,
        })
      const sizing = sizeManualDDuctNetwork(items, {
        fan: input.fan ?? null,
        occupancy: input.occupancy ?? 'residential',
        defaultMaterial: input.defaultMaterial ?? 'galvanized-sheet',
        frictionRateInWgPer100Ft: input.frictionRateInWgPer100Ft,
      })
      const patchBatch =
        input.includePatches && source === 'scene'
          ? buildDuctResizePatches(sceneRecord, sizing, { metadataKey: input.metadataKey ?? 'manualD' })
          : undefined
      return { result: { ...sizing, source, ...(patchBatch ? { patchBatch } : {}) } }
    } catch (error) {
      if (error instanceof DuctNetworkSizingError) {
        refuse(error.code, error.message)
      }
      throw error
    }
  },
} satisfies AgentOperations
