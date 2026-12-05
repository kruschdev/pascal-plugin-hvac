/**
 * Pure HVAC Load Schedule, Duct Summary, Cross-Trade Electrical/Gas Coordination,
 * and IECC Insulation Schedule (`src/imc/schedule.ts`).
 * WeakMap-memoized per scene nodes object reference.
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type ElectricalPowerDemand,
  type SceneNodeLike,
  getHvacEquipmentElectricalDemand,
  resolveNodeLevelId,
} from './framing-interop'
import {
  extractRoomPolygons,
  extractWallSegments,
  polylineLengthM,
  resolveLevelHeightM,
  resolveLowerWalledLevels,
} from './routing'
import {
  type InsulationTakeoffResult,
  type ManualJLoadResult,
  calculateAshrae622Ventilation,
  calculateDuctHydraulics,
  calculateIeccInsulationTakeoff,
  calculateManualJLoad,
  sizeHvacEquipment,
} from './sizing'
import {
  type ClimateZone,
  type CodeEdition,
  type DuctMaterial,
  type DuctShape,
  HVAC_EQUIPMENT_SPECS,
  type HvacDuctSystem,
  type HvacEquipmentKind,
  type HvacSystemType,
  METERS_TO_FEET,
  type OccupancyType,
  SQM_TO_SQFT,
  round2,
} from './tables'

export type DuctSystemSummaryRow = {
  system: HvacDuctSystem
  material: DuctMaterial
  shape: DuctShape
  sizeLabel: string
  runCount: number
  totalLengthFt: number
  maxVelocityFpm: number
}

export type HvacElectricalCoordinationRow = {
  sourceNodeId: string
  label: string
  voltage: number
  poles: 1 | 2 | 3
  breakerAmps: number
  loadVa: number
  dedicatedCircuit: boolean
  gfciRequired: boolean
  wired: boolean
  matchedElectricalDeviceId?: string
  matchedCircuitNumber?: number
}

export type HvacSchedule = {
  codeEdition: CodeEdition
  climateZone: ClimateZone
  occupancy: OccupancyType
  manualJ: ManualJLoadResult
  equipmentRec: ReturnType<typeof sizeHvacEquipment>
  ventilation: ReturnType<typeof calculateAshrae622Ventilation>
  insulation: InsulationTakeoffResult
  ductSummary: DuctSystemSummaryRow[]
  electricalCoordination: HvacElectricalCoordinationRow[]
  totalFurnaceGasBtuh: number
  installedCoolingTons: number
  installedSupplyCfm: number
  installedReturnCfm: number
  equipmentCount: number
  terminalCount: number
}

function readHvacElectricalDemand(n: SceneNodeLike): ElectricalPowerDemand | null {
  const raw = n.electricalDemand as Partial<ElectricalPowerDemand> | undefined
  const kind =
    n.type === 'hvac:equipment' && typeof n.equipmentKind === 'string'
      ? (n.equipmentKind as HvacEquipmentKind)
      : null

  if (kind && Object.hasOwn(HVAC_EQUIPMENT_SPECS, kind)) {
    const inferredOccupancy: OccupancyType =
      n.occupancy === 'commercial' || raw?.voltage === 208 || raw?.voltage === 480 || raw?.poles === 3
        ? 'commercial'
        : 'residential'
    const coolingTons = typeof n.coolingTons === 'number' ? n.coolingTons : 3
    const heatStripKw =
      typeof n.heatStripKw === 'number'
        ? n.heatStripKw
        : kind === 'air-handler'
          ? raw && raw.required === true && raw.voltage === 120 && raw.poles === 1 && raw.loadCategory === 'motor'
            ? 0
            : coolingTons <= 2.5
              ? 5
              : coolingTons <= 3.5
                ? 10
                : coolingTons <= 5.0
                  ? 15
                  : 20
          : undefined
    const expected = getHvacEquipmentElectricalDemand({
      kind,
      coolingTons,
      ...(heatStripKw !== undefined ? { heatStripKw } : {}),
      occupancy: inferredOccupancy,
    })

    if (!expected || !expected.required) return null

    if (raw && typeof raw === 'object' && raw.required === true) {
      const rawVoltage = raw.voltage === 240 || raw.voltage === 208 || raw.voltage === 480 ? raw.voltage : 120
      const rawPoles: 1 | 2 | 3 = raw.poles === 3 || raw.poles === 2 ? raw.poles : 1
      const rawAmps = typeof raw.breakerAmps === 'number' ? raw.breakerAmps : 0
      const rawVa = typeof raw.loadVa === 'number' ? raw.loadVa : 0
      const isValidCustomAirHandlerStrip =
        kind === 'air-handler' &&
        rawVoltage === 240 &&
        rawPoles === 2 &&
        rawAmps >= 30 &&
        rawVa >= 5600 &&
        raw.loadCategory === 'hvac-heating'
      const matchesExpected =
        isValidCustomAirHandlerStrip ||
        (rawVoltage === expected.voltage &&
          rawPoles === expected.poles &&
          rawAmps >= expected.breakerAmps &&
          rawVa > 0 &&
          raw.loadCategory === expected.loadCategory)
      if (matchesExpected) {
        return {
          required: true,
          voltage: rawVoltage,
          poles: rawPoles,
          breakerAmps: rawAmps,
          loadVa: rawVa,
          continuous: Boolean(raw.continuous),
          dedicatedCircuit: Boolean(raw.dedicatedCircuit),
          gfciRequired: Boolean(raw.gfciRequired),
          afciRequired: Boolean(raw.afciRequired),
          loadCategory: raw.loadCategory as ElectricalPowerDemand['loadCategory'],
          label: typeof raw.label === 'string' && raw.label ? raw.label : expected.label,
        }
      }
    }
    return expected
  }

  if (raw && typeof raw === 'object') {
    if (raw.required === false) return null
    if (raw.required === true) {
      return {
        required: true,
        voltage: raw.voltage === 240 || raw.voltage === 208 || raw.voltage === 480 ? raw.voltage : 120,
        poles: raw.poles === 3 || raw.poles === 2 ? raw.poles : 1,
        breakerAmps: typeof raw.breakerAmps === 'number' ? raw.breakerAmps : 20,
        loadVa: typeof raw.loadVa === 'number' ? raw.loadVa : 1200,
        continuous: Boolean(raw.continuous),
        dedicatedCircuit: Boolean(raw.dedicatedCircuit),
        gfciRequired: Boolean(raw.gfciRequired),
        afciRequired: Boolean(raw.afciRequired),
        loadCategory: (raw.loadCategory ?? 'heat-pump') as ElectricalPowerDemand['loadCategory'],
        label: typeof raw.label === 'string' && raw.label ? raw.label : (n.name ?? n.id),
      }
    }
  }
  return null
}

/**
 * Match powered `hvac:equipment` units against same-level `electrical:device` nodes in the scene.
 * Uses two passes (explicit `mepSourceNodeId` link first, then same-level proximity with exact
 * pole & voltage compatibility) and tracks `claimedDeviceIds` so one device never wires two units.
 */
export function buildHvacElectricalCoordination(
  nodes: Readonly<Record<string, SceneNodeLike>>,
): HvacElectricalCoordinationRow[] {
  const all = Object.values(nodes)
  const elecDevices = all.filter((n) => n.type === 'electrical:device')

  const circuitDeviceCounts = new Map<string, number>()
  for (const d of elecDevices) {
    if (typeof d.circuitNumber === 'number' && d.circuitNumber > 0) {
      const key = `${String(d.panelId ?? '')}:${d.circuitNumber}`
      circuitDeviceCounts.set(key, (circuitDeviceCounts.get(key) ?? 0) + 1)
    }
  }

  const poweredUnits: Array<{ node: SceneNodeLike; demand: ElectricalPowerDemand }> = []
  for (const n of all) {
    if (n.type !== 'hvac:equipment' || n.visible === false) continue
    const demand = readHvacElectricalDemand(n)
    if (!demand || !demand.required) continue
    poweredUnits.push({ node: n, demand })
  }

  const claimedDeviceIds = new Set<string>()
  const matchedByUnit = new Map<string, SceneNodeLike>()

  // Pass 1: Explicit `mepSourceNodeId` matches always claim their device first
  for (const { node: n } of poweredUnits) {
    for (const d of elecDevices) {
      if (claimedDeviceIds.has(d.id)) continue
      const meta = d.metadata as { mepSourceNodeId?: string } | undefined
      if (d.mepSourceNodeId === n.id || meta?.mepSourceNodeId === n.id) {
        matchedByUnit.set(n.id, d)
        claimedDeviceIds.add(d.id)
        break
      }
    }
  }

  // Pass 2: Same-level (and ground-level for upper-story grounded condensers) proximity fallback,
  // sorted by ascending distance so closer pairs claim first without order-dependent stealing.
  const groundLevelCache = new Map<string, string | null>()
  const getGroundLevelId = (lvlId: string | null): string | null => {
    const key = lvlId ?? '__all__'
    if (groundLevelCache.has(key)) return groundLevelCache.get(key) ?? null
    const gid = resolveLowerWalledLevels(nodes, lvlId).groundLevelId
    groundLevelCache.set(key, gid)
    return gid
  }

  const pass2Candidates: Array<{ unitId: string; dev: SceneNodeLike; dist: number }> = []
  for (const { node: n, demand } of poweredUnits) {
    if (matchedByUnit.has(n.id)) continue
    const nodeLevelId = resolveNodeLevelId(nodes, n)
    const pos = Array.isArray(n.position) && n.position.length >= 3 ? n.position : null
    if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1]) || !Number.isFinite(pos[2])) continue
    const allowedLevelIds = new Set<string | null>([nodeLevelId])
    if (pos[1] < -0.1) {
      const groundLevelId = getGroundLevelId(nodeLevelId)
      if (groundLevelId) allowedLevelIds.add(groundLevelId)
    }

    for (const d of elecDevices) {
      if (claimedDeviceIds.has(d.id)) continue
      if (!allowedLevelIds.has(resolveNodeLevelId(nodes, d))) continue
      const dPos = Array.isArray(d.position) && d.position.length >= 3 ? d.position : null
      if (!dPos || !Number.isFinite(dPos[0]) || !Number.isFinite(dPos[2])) continue
      const dist = Math.hypot(pos[0] - dPos[0], pos[2] - dPos[2])
      const dPoles = typeof d.poles === 'number' && Number.isFinite(d.poles) ? d.poles : 1
      const dAmps = typeof d.breakerAmps === 'number' && Number.isFinite(d.breakerAmps) ? d.breakerAmps : 15
      const panelNode = typeof d.panelId === 'string' ? nodes[d.panelId] : undefined
      const panelVS = typeof panelNode?.voltageSystem === 'string' ? panelNode.voltageSystem : undefined
      const derivedVoltage =
        panelVS === '120/208V-3P'
          ? dPoles >= 2
            ? 208
            : 120
          : panelVS === '277/480V-3P'
            ? dPoles >= 2
              ? 480
              : 277
            : panelVS === '120/240V-1P'
              ? dPoles >= 2
                ? 240
                : 120
              : dPoles >= 2
                ? 240
                : 120
      const dVoltage = typeof d.voltage === 'number' && Number.isFinite(d.voltage) ? d.voltage : derivedVoltage
      if (dist > 1.8 || dPoles !== demand.poles || dVoltage !== demand.voltage || dAmps < demand.breakerAmps) continue

      if (demand.dedicatedCircuit) {
        const isDedicatedKind = d.deviceKind === 'dedicated-240v' || dPoles >= 2
        const cktKey =
          typeof d.circuitNumber === 'number' && d.circuitNumber > 0
            ? `${String(d.panelId ?? '')}:${d.circuitNumber}`
            : null
        const isSingleLoadCircuit = cktKey !== null && (circuitDeviceCounts.get(cktKey) ?? 0) === 1
        if (!isDedicatedKind && !isSingleLoadCircuit) continue
      }

      pass2Candidates.push({ unitId: n.id, dev: d, dist })
    }
  }
  pass2Candidates.sort((a, b) => a.dist - b.dist || a.unitId.localeCompare(b.unitId) || a.dev.id.localeCompare(b.dev.id))
  for (const cand of pass2Candidates) {
    if (matchedByUnit.has(cand.unitId) || claimedDeviceIds.has(cand.dev.id)) continue
    matchedByUnit.set(cand.unitId, cand.dev)
    claimedDeviceIds.add(cand.dev.id)
  }

  return poweredUnits.map(({ node: n, demand }) => {
    const matched = matchedByUnit.get(n.id)
    return {
      sourceNodeId: n.id,
      label: demand.label,
      voltage: demand.voltage,
      poles: demand.poles,
      breakerAmps: demand.breakerAmps,
      loadVa: demand.loadVa,
      dedicatedCircuit: demand.dedicatedCircuit,
      gfciRequired: demand.gfciRequired,
      wired: Boolean(matched),
      matchedElectricalDeviceId: matched?.id,
      matchedCircuitNumber: typeof matched?.circuitNumber === 'number' ? matched.circuitNumber : undefined,
    }
  })
}

const scheduleCache = new WeakMap<
  Readonly<Record<string, SceneNodeLike>>,
  Map<string, HvacSchedule>
>()

export function buildHvacSchedule(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  options: {
    codeEdition?: CodeEdition
    climateZone?: ClimateZone
    occupancy?: OccupancyType
    systemType?: HvacSystemType
  } = {},
): HvacSchedule {
  const {
    codeEdition = 'IMC-2021',
    climateZone = '4A',
    occupancy = 'residential',
    systemType = 'split-heat-pump',
  } = options
  const cacheKey = `${codeEdition}|${climateZone}|${occupancy}|${systemType}`
  let byKey = scheduleCache.get(nodes)
  if (!byKey) {
    byKey = new Map()
    scheduleCache.set(nodes, byKey)
  }
  const cached = byKey.get(cacheKey)
  if (cached) return cached

  const all = Object.values(nodes)
  const rawRooms = extractRoomPolygons(nodes, null)
  const walls = extractWallSegments(nodes, null)
  const levelH = resolveLevelHeightM(nodes, null)

  // Walls-only fallback: synthesize a conditioned footprint room from wall bounds when no room polygons exist
  let rooms = rawRooms
  if (rooms.length === 0 && walls.length > 0) {
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    for (const w of walls) {
      minX = Math.min(minX, w.start[0], w.end[0])
      maxX = Math.max(maxX, w.start[0], w.end[0])
      minZ = Math.min(minZ, w.start[1], w.end[1])
      maxZ = Math.max(maxZ, w.start[1], w.end[1])
    }
    if (Number.isFinite(minX)) {
      const areaSqm = Math.max(0, (maxX - minX) * (maxZ - minZ))
      if (areaSqm > 1) {
        rooms = [
          {
            id: 'room_walls_fallback',
            name: 'Main Conditioned Zone',
            category: 'living',
            polygon: [
              [minX, minZ],
              [maxX, minZ],
              [maxX, maxZ],
              [minX, maxZ],
            ],
            centroid: [(minX + maxX) / 2, (minZ + maxZ) / 2],
            areaSqm: round2(areaSqm),
            areaSqft: round2(areaSqm * SQM_TO_SQFT),
          },
        ]
      }
    }
  }

  const manualJ = calculateManualJLoad({
    rooms: rooms.map((r) => {
      const roomNode = nodes[r.id]
      const roomLevelH = roomNode
        ? resolveLevelHeightM(nodes, resolveNodeLevelId(nodes, roomNode))
        : levelH
      return {
        id: r.id,
        name: r.name,
        category: r.category,
        areaSqft: r.areaSqft,
        ceilingHeightFt: round2(roomLevelH * METERS_TO_FEET),
      }
    }),
    climateZone,
    occupancy,
  })

  const equipmentRec = sizeHvacEquipment({
    coolingTons: manualJ.recommendedTons,
    heatingBtuh: manualJ.totalHeatingBtuh,
    systemType,
    climateZone,
  })

  const bedrooms = Math.max(1, rooms.filter((r) => r.category === 'bedroom').length)
  const bathrooms = rooms.filter((r) => r.category === 'bathroom').length
  const hasKitchen = rooms.some((r) => r.category === 'kitchen')
  const ventilation = calculateAshrae622Ventilation({
    conditionedSqft: Math.max(400, manualJ.conditionedSqft),
    bedrooms,
    bathrooms,
    hasKitchen,
  })

  // Estimate true exterior envelope footprint per level sorted by elevation ascending
  // (avoid summing interior partition walls, double-counting attic across stories, or counting unconditioned spaces)
  const levelNodes = all
    .filter((n) => n.type === 'level')
    .map((n, idx) => ({
      id: n.id,
      order:
        typeof n.elevation === 'number'
          ? n.elevation
          : typeof n.level === 'number'
            ? n.level
            : typeof n.index === 'number'
              ? n.index
              : idx,
    }))
    .sort((a, b) => a.order - b.order)
  const levelIds = [...new Set(levelNodes.map((l) => l.id))]
  const activeLevelIds = levelIds.length > 0 ? levelIds : [null]
  let exteriorPerimeterLf = 0
  let exteriorWallSqftAccum = 0
  let topLevelFootprintSqft = 0
  let levelsWithGeometry = 0

  for (const lvlId of activeLevelIds) {
    const lvlRooms = extractRoomPolygons(nodes, lvlId)
    const lvlWalls = extractWallSegments(nodes, lvlId)
    if (lvlRooms.length === 0 && lvlWalls.length === 0) continue
    levelsWithGeometry += 1
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    for (const w of lvlWalls) {
      minX = Math.min(minX, w.start[0], w.end[0])
      maxX = Math.max(maxX, w.start[0], w.end[0])
      minZ = Math.min(minZ, w.start[1], w.end[1])
      maxZ = Math.max(maxZ, w.start[1], w.end[1])
    }
    const conditionedLvlRooms = lvlRooms.filter((r) => !/garage|exterior|attic/.test(r.category))
    const footprintRooms = conditionedLvlRooms.length > 0 ? conditionedLvlRooms : lvlRooms
    for (const r of footprintRooms) {
      for (const [x, z] of r.polygon) {
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minZ = Math.min(minZ, z)
        maxZ = Math.max(maxZ, z)
      }
    }
    if (Number.isFinite(minX)) {
      const perimLf = 2 * ((maxX - minX) + (maxZ - minZ)) * METERS_TO_FEET
      const lvlH = resolveLevelHeightM(nodes, lvlId)
      exteriorPerimeterLf += perimLf
      exteriorWallSqftAccum += perimLf * (lvlH * METERS_TO_FEET)
      const lvlSqft = conditionedLvlRooms.reduce((s, r) => s + r.areaSqft, 0)
      if (lvlSqft > 0) {
        topLevelFootprintSqft = lvlSqft
      } else if (lvlRooms.length === 0) {
        topLevelFootprintSqft = round2((maxX - minX) * (maxZ - minZ) * SQM_TO_SQFT)
      }
    }
  }
  const perimeterLf = round2(exteriorPerimeterLf)
  const exteriorWallSqft = round2(exteriorWallSqftAccum)
  const atticFootprintSqft =
    topLevelFootprintSqft > 0
      ? round2(topLevelFootprintSqft)
      : round2(manualJ.conditionedSqft / Math.max(1, levelsWithGeometry))
  const insulation = calculateIeccInsulationTakeoff({
    conditionedSqft: atticFootprintSqft,
    exteriorWallSqft,
    perimeterLf,
    climateZone,
  })

  const ductMap = new Map<string, DuctSystemSummaryRow>()
  let totalFurnaceGasBtuh = 0
  let installedCoolingTons = 0
  let installedSupplyCfm = 0
  let installedReturnCfm = 0
  let equipmentCount = 0
  let terminalCount = 0

  for (const n of all) {
    if (n.visible === false) continue
    if (n.type === 'hvac:equipment') {
      equipmentCount += 1
      const k = String(n.equipmentKind ?? '')
      if (
        (!Object.hasOwn(HVAC_EQUIPMENT_SPECS, k) || HVAC_EQUIPMENT_SPECS[k as HvacEquipmentKind]?.usesFuelGas !== false) &&
        typeof n.gasBtuh === 'number' &&
        Number.isFinite(n.gasBtuh) &&
        n.gasBtuh > 0
      ) {
        totalFurnaceGasBtuh += n.gasBtuh
      }
      if (
        (k === 'heat-pump-condenser' || k === 'ac-condenser' || k === 'rooftop-package-unit' || k === 'mini-split-outdoor') &&
        typeof n.coolingTons === 'number' &&
        Number.isFinite(n.coolingTons) &&
        n.coolingTons > 0
      ) {
        installedCoolingTons += n.coolingTons
      }
    } else if (n.type === 'hvac:terminal') {
      terminalCount += 1
      const tk = String(n.terminalKind ?? '')
      const cfm = typeof n.designCfm === 'number' && Number.isFinite(n.designCfm) && n.designCfm > 0 ? n.designCfm : 0
      if (tk.startsWith('supply-') || tk === 'mini-split-wall-head') installedSupplyCfm += cfm
      if (tk === 'return-grille') installedReturnCfm += cfm
    } else if (n.type === 'hvac:duct-run') {
      const system = (n.system as HvacDuctSystem) || 'supply-branch'
      const material = (n.material as DuctMaterial) || 'galvanized-sheet'
      const shape = (n.shape as DuctShape) || 'round'
      const widthIn = typeof n.width === 'number' && Number.isFinite(n.width) && n.width > 0 ? n.width : 14
      const heightIn = typeof n.height === 'number' && Number.isFinite(n.height) && n.height > 0 ? n.height : 8
      const diameterIn = typeof n.diameter === 'number' && Number.isFinite(n.diameter) && n.diameter > 0 ? n.diameter : 6
      const sizeLabel =
        shape === 'rectangular'
          ? `${widthIn}"x${heightIn}"`
          : `${diameterIn}" dia`
      const path = Array.isArray(n.path) ? (n.path as ReadonlyArray<readonly [number, number, number]>) : []
      const lengthFt = polylineLengthM(path) * METERS_TO_FEET
      const cfm = typeof n.airflowCfm === 'number' && Number.isFinite(n.airflowCfm) && n.airflowCfm > 0 ? n.airflowCfm : 0
      const isAirDuct =
        system === 'supply-trunk' ||
        system === 'supply-branch' ||
        system === 'return-trunk' ||
        system === 'return-branch' ||
        system === 'exhaust-duct' ||
        system === 'fresh-air-erv'
      const vel =
        cfm > 0 && isAirDuct
          ? calculateDuctHydraulics({
              cfm,
              shape,
              diameterIn,
              widthIn,
              heightIn,
              material,
              system,
              isTrunk: system === 'supply-trunk' || system === 'return-trunk',
              isReturn: system === 'return-trunk' || system === 'return-branch',
              occupancy,
            }).velocityFpm
          : 0
      const key = `${system}|${material}|${shape}|${sizeLabel}`
      const existing = ductMap.get(key)
      if (existing) {
        existing.runCount += 1
        existing.totalLengthFt = round2(existing.totalLengthFt + lengthFt)
        existing.maxVelocityFpm = Math.max(existing.maxVelocityFpm, vel)
      } else {
        ductMap.set(key, {
          system,
          material,
          shape,
          sizeLabel,
          runCount: 1,
          totalLengthFt: round2(lengthFt),
          maxVelocityFpm: vel,
        })
      }
    }
  }

  const result: HvacSchedule = {
    codeEdition,
    climateZone,
    occupancy,
    manualJ,
    equipmentRec,
    ventilation,
    insulation,
    ductSummary: [...ductMap.values()].sort((a, b) => a.system.localeCompare(b.system)),
    electricalCoordination: buildHvacElectricalCoordination(nodes),
    totalFurnaceGasBtuh,
    installedCoolingTons: round2(installedCoolingTons),
    installedSupplyCfm,
    installedReturnCfm,
    equipmentCount,
    terminalCount,
  }
  byKey.set(cacheKey, result)
  return result
}

function csvEscape(v: string | number): string {
  const raw = String(v)
  const s = typeof v === 'string' && /^[=+\-@\t]/.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function formatHvacScheduleCsv(schedule: HvacSchedule): string {
  const header = ['Room', 'Area (sq ft)', 'Heating (BTU/h)', 'Cooling Sensible', 'Cooling Latent', 'Cooling Total', 'Design CFM', 'Registers']
  const rows = schedule.manualJ.rooms.map((r) =>
    [r.roomName, r.areaSqft, r.heatingBtuh, r.coolingSensibleBtuh, r.coolingLatentBtuh, r.coolingTotalBtuh, r.designCfm, r.recommendedRegisters]
      .map(csvEscape)
      .join(','),
  )
  const totalSensible = schedule.manualJ.rooms.reduce((s, r) => s + r.coolingSensibleBtuh, 0)
  const totalLatent = schedule.manualJ.rooms.reduce((s, r) => s + r.coolingLatentBtuh, 0)
  const totalRegisters = schedule.manualJ.rooms.reduce((s, r) => s + r.recommendedRegisters, 0)
  rows.push(
    [
      `TOTAL (${schedule.manualJ.recommendedTons}-Ton System)`,
      schedule.manualJ.conditionedSqft,
      schedule.manualJ.totalHeatingBtuh,
      totalSensible,
      totalLatent,
      schedule.manualJ.totalCoolingBtuh,
      schedule.manualJ.designTotalCfm,
      totalRegisters,
    ]
      .map(csvEscape)
      .join(','),
  )
  return [header.join(','), ...rows].join('\n')
}
