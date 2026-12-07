/**
 * Pure TypeScript interoperability helpers for:
 * 1. Priority #1 `@kruschdev/pascal-plugin-structural` (`structural:assembly`) & `@pascal-app/plugin-bones` (`bones:framing`)
 * 2. Cross-trade electrical power coordination (`electricalDemand` contract consumed by `@kruschdev/pascal-plugin-electrical`)
 * 3. Cross-trade fuel-gas coordination (`gasBtuh` consumed by `@kruschdev/pascal-plugin-plumbing`)
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type FramingMemberObstacle,
  type FramingRunSpec,
  type FramingSegmentObstacle,
  HVAC_FRAMING_CLASH_POLICY,
  type JoistGridSpec,
  type SceneNodeLike as KernelSceneNodeLike,
  type VaultedCeilingVolumeSpec,
  auditRunFramingClashes,
  belongsToLevel as kernelBelongsToLevel,
  buildSceneLevelElevationMap,
  extractVaultedCeilingVolumes,
  inferLevelCeilingJoistGrid,
  resolveNodeLevelId as kernelResolveNodeLevelId,
  snapRiserToJoistBay,
} from '@kruschdev/pascal-mep-kernel'

export {
  type FramingMemberObstacle,
  type FramingSegmentObstacle,
  type JoistGridSpec,
  type VaultedCeilingVolumeSpec,
  buildSceneLevelElevationMap,
  extractVaultedCeilingVolumes,
  inferLevelCeilingJoistGrid,
  snapRiserToJoistBay,
}
import {
  type DuctShape,
  type HvacEquipmentKind,
  INCHES_TO_METERS,
  type OccupancyType,
} from './tables'

export type Vec3 = readonly [number, number, number]

export type SceneNodeLike = {
  id: string
  type: string
  name?: string
  parentId?: string | null
  position?: readonly [number, number, number]
  rotation?: number | readonly [number, number, number]
  start?: readonly [number, number]
  end?: readonly [number, number]
  height?: number
  thickness?: number
  width?: number
  depth?: number
  polygon?: ReadonlyArray<readonly [number, number]>
  path?: ReadonlyArray<readonly [number, number, number]>
  children?: readonly string[]
  [key: string]: unknown
}

/**
 * Standardized cross-trade electrical power demand payload published by every powered
 * `hvac:equipment` node so `@kruschdev/pascal-plugin-electrical` automatically provisions
 * dedicated 240V/208V/120V breakers, NEC 220/440 loads, and 3D power runs with zero coupling.
 */
export type ElectricalPowerDemand = {
  required: boolean
  voltage: 120 | 208 | 240 | 480
  poles: 1 | 2 | 3
  breakerAmps: number
  loadVa: number
  continuous: boolean
  dedicatedCircuit: boolean
  gfciRequired: boolean
  afciRequired: boolean
  loadCategory: 'fixed' | 'appliance' | 'motor' | 'hvac-heating' | 'hvac-cooling' | 'heat-pump'
  label: string
}

const NEC_STANDARD_BREAKERS = [15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100, 125, 150, 175, 200] as const

function nextStandardBreaker(minAmps: number): number {
  if (!Number.isFinite(minAmps) || minAmps <= 0) return NEC_STANDARD_BREAKERS[0]
  for (const std of NEC_STANDARD_BREAKERS) {
    if (std >= minAmps) return std
  }
  return 200
}

/**
 * Compute NEC Article 440 / 424 compliant electrical demand payload for any HVAC equipment node.
 */
export function getHvacEquipmentElectricalDemand(params: {
  kind: HvacEquipmentKind
  coolingTons?: number
  heatStripKw?: number
  occupancy?: OccupancyType
}): ElectricalPowerDemand {
  const { kind, occupancy = 'residential' } = params
  const coolingTons =
    typeof params.coolingTons === 'number' && Number.isFinite(params.coolingTons) && params.coolingTons > 0
      ? params.coolingTons
      : 3
  const heatStripKw =
    typeof params.heatStripKw === 'number' && Number.isFinite(params.heatStripKw) && params.heatStripKw >= 0
      ? params.heatStripKw
      : 10
  const isCommercial3P = occupancy === 'commercial' && coolingTons >= 4

  switch (kind) {
    case 'heat-pump-condenser': {
      const loadVa = Math.round(coolingTons * 1450)
      const voltage = isCommercial3P ? 208 : 240
      const poles: 1 | 2 | 3 = isCommercial3P ? 3 : 2
      const amps = isCommercial3P
        ? nextStandardBreaker(Math.max(20, (loadVa / (208 * Math.sqrt(3))) * 1.45))
        : coolingTons <= 2.0
          ? 25
          : coolingTons <= 3.0
            ? 35
            : coolingTons <= 4.0
              ? 45
              : 60
      return {
        required: true,
        voltage,
        poles,
        breakerAmps: amps,
        loadVa,
        continuous: true,
        dedicatedCircuit: true,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'heat-pump',
        label: `${coolingTons}-Ton Heat Pump Condenser`,
      }
    }
    case 'ac-condenser': {
      const loadVa = Math.round(coolingTons * 1350)
      const voltage = isCommercial3P ? 208 : 240
      const poles: 1 | 2 | 3 = isCommercial3P ? 3 : 2
      const amps = isCommercial3P
        ? nextStandardBreaker(Math.max(20, (loadVa / (208 * Math.sqrt(3))) * 1.45))
        : coolingTons <= 2.0
          ? 25
          : coolingTons <= 3.0
            ? 30
            : coolingTons <= 4.0
              ? 40
              : 50
      return {
        required: true,
        voltage,
        poles,
        breakerAmps: amps,
        loadVa,
        continuous: true,
        dedicatedCircuit: true,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'hvac-cooling',
        label: `${coolingTons}-Ton AC Condenser`,
      }
    }
    case 'air-handler': {
      const kw = Math.max(0, heatStripKw)
      if (kw <= 0) {
        return {
          required: true,
          voltage: 120,
          poles: 1,
          breakerAmps: 15,
          loadVa: 600,
          continuous: false,
          dedicatedCircuit: true,
          gfciRequired: false,
          afciRequired: false,
          loadCategory: 'motor',
          label: 'Air Handler Blower (No Aux Heat Strip)',
        }
      }
      const loadVa = Math.round(kw * 1000 + 600) // Aux heat strips + ECM blower
      const amps = nextStandardBreaker((loadVa / 240) * 1.25)
      return {
        required: true,
        voltage: 240,
        poles: 2,
        breakerAmps: Math.max(30, amps),
        loadVa,
        continuous: true,
        dedicatedCircuit: true,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'hvac-heating',
        label: `Air Handler (${kw} kW Aux Heat)`,
      }
    }
    case 'gas-furnace-96':
    case 'gas-furnace-80':
      return {
        required: true,
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 850,
        continuous: false,
        dedicatedCircuit: true, // NEC 422.12 dedicated branch circuit for central heating equipment
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'hvac-heating',
        label: kind === 'gas-furnace-96' ? '96% Gas Furnace Blower/Controls' : '80% Gas Furnace Blower/Controls',
      }
    case 'rooftop-package-unit': {
      const loadVa = Math.round(coolingTons * 1850)
      const voltage = occupancy === 'commercial' ? 208 : 240
      const poles: 1 | 2 | 3 = occupancy === 'commercial' ? 3 : 2
      const amps = nextStandardBreaker(
        (loadVa / (poles === 3 ? voltage * Math.sqrt(3) : voltage)) * 1.35,
      )
      return {
        required: true,
        voltage,
        poles,
        breakerAmps: Math.max(30, amps),
        loadVa,
        continuous: true,
        dedicatedCircuit: true,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'heat-pump',
        label: `${coolingTons}-Ton Packaged RTU`,
      }
    }
    case 'mini-split-outdoor': {
      const loadVa = Math.round(Math.max(1.5, coolingTons) * 1250)
      const amps = coolingTons <= 2.0 ? 20 : coolingTons <= 3.0 ? 30 : 40
      return {
        required: true,
        voltage: 240,
        poles: 2,
        breakerAmps: amps,
        loadVa,
        continuous: true,
        dedicatedCircuit: true,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'heat-pump',
        label: `Inverter Mini-Split Outdoor (${coolingTons}-Ton)`,
      }
    }
    case 'mini-split-indoor':
      // Powered via 14/4 communication & power cable from outdoor unit; low control load
      return {
        required: false,
        voltage: 240,
        poles: 2,
        breakerAmps: 15,
        loadVa: 0,
        continuous: false,
        dedicatedCircuit: false,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'heat-pump',
        label: 'Mini-Split Wall Head (Fed from Outdoor Unit)',
      }
    case 'erv-ventilator':
      return {
        required: true,
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 180,
        continuous: true,
        dedicatedCircuit: false,
        gfciRequired: false,
        afciRequired: false,
        loadCategory: 'motor',
        label: 'Energy Recovery Ventilator (ERV)',
      }
    case 'dehumidifier-whole-house':
      return {
        required: true,
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 750,
        continuous: true,
        dedicatedCircuit: false,
        gfciRequired: true,
        afciRequired: false,
        loadCategory: 'appliance',
        label: 'Whole-House Dehumidifier',
      }
    case 'bath-exhaust-fan':
      return {
        required: true,
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 50,
        continuous: false,
        dedicatedCircuit: false,
        gfciRequired: true,
        afciRequired: false,
        loadCategory: 'motor',
        label: 'Bath Exhaust Fan',
      }
    case 'range-hood':
      return {
        required: true,
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 300,
        continuous: false,
        dedicatedCircuit: false,
        gfciRequired: false,
        afciRequired: true,
        loadCategory: 'appliance',
        label: 'Kitchen Range Exhaust Hood',
      }
  }
}

export function belongsToLevel(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  node: SceneNodeLike,
  levelId: string | null,
): boolean {
  return kernelBelongsToLevel(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    node as KernelSceneNodeLike,
    levelId,
  )
}

export function resolveNodeLevelId(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  node: SceneNodeLike,
): string | null {
  return kernelResolveNodeLevelId(
    nodes as Readonly<Record<string, KernelSceneNodeLike>>,
    node as KernelSceneNodeLike,
  )
}

export type HvacFramingContext = {
  framingPresent: boolean
  source: 'structural' | 'bones' | 'default'
  studSpacingIn: 12 | 16 | 24
  joistDepthIn: number
  floorSystem: 'dimensional' | 'tji-ijoist' | 'open-web-truss' | 'slab-on-grade'
  wallRules: ReadonlyMap<string, { construction: string; spacingIn: 12 | 16 | 24; isLoadBearing: boolean }>
}

const framingCtxCache = new WeakMap<
  Readonly<Record<string, SceneNodeLike>>,
  Map<string, HvacFramingContext>
>()

/**
 * Extract Priority #1 `structural:assembly` or `@pascal-app/plugin-bones` `bones:framing` rules.
 * WeakMap-memoized per scene nodes object reference.
 */
export function extractHvacFramingContext(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): HvacFramingContext {
  const key = levelId ?? '__all__'
  let byLevel = framingCtxCache.get(nodes)
  if (!byLevel) {
    byLevel = new Map()
    framingCtxCache.set(nodes, byLevel)
  }
  const cached = byLevel.get(key)
  if (cached) return cached

  const all = Object.values(nodes)
  const structuralNode = all.find(
    (n) => n.type === 'structural:assembly' && belongsToLevel(nodes, n, levelId),
  )
  const bonesNode = all.find(
    (n) => n.type === 'bones:framing' && belongsToLevel(nodes, n, levelId),
  )
  const framingNode = structuralNode ?? bonesNode
  const source: 'structural' | 'bones' | 'default' = structuralNode
    ? 'structural'
    : bonesNode
      ? 'bones'
      : 'default'

  const studSpacingIn: 12 | 16 | 24 =
    framingNode?.studSpacingIn === 12 ? 12 : framingNode?.studSpacingIn === 24 ? 24 : 16
  const rawFloorSystem = structuralNode?.floorSystem ?? bonesNode?.floorSystem
  const floorSystem: 'dimensional' | 'tji-ijoist' | 'open-web-truss' | 'slab-on-grade' =
    rawFloorSystem === 'open-web-truss'
      ? 'open-web-truss'
      : rawFloorSystem === 'tji-ijoist'
        ? 'tji-ijoist'
        : rawFloorSystem === 'slab-on-grade'
          ? 'slab-on-grade'
          : 'dimensional'
  const rawJoistDepth =
    typeof structuralNode?.joistDepthIn === 'number'
      ? structuralNode.joistDepthIn
      : typeof bonesNode?.joistDepthIn === 'number'
        ? bonesNode.joistDepthIn
        : undefined
  const joistDepthIn =
    rawJoistDepth !== undefined
      ? rawJoistDepth
      : floorSystem === 'slab-on-grade'
        ? 0
        : floorSystem === 'open-web-truss'
          ? 16
          : floorSystem === 'tji-ijoist'
            ? 11.875
            : 9.25

  const wallRules = new Map<string, { construction: string; spacingIn: 12 | 16 | 24; isLoadBearing: boolean }>()
  const applyWallOverrides = (rawOverrides: unknown, fallbackSpacing: 12 | 16 | 24) => {
    if (!rawOverrides || typeof rawOverrides !== 'object') return
    for (const [wallId, rawRule] of Object.entries(rawOverrides as Record<string, unknown>)) {
      if (!rawRule || typeof rawRule !== 'object') continue
      const r = rawRule as Record<string, unknown>
      const prev = wallRules.get(wallId)
      const rawSpacing = r.studSpacingIn ?? r.spacingIn
      const spacingIn: 12 | 16 | 24 =
        rawSpacing === 12
          ? 12
          : rawSpacing === 16
            ? 16
            : rawSpacing === 24
              ? 24
              : (prev?.spacingIn ?? fallbackSpacing)
      const construction =
        typeof r.construction === 'string' ? r.construction : (prev?.construction ?? 'framed')
      const hasExplicitBearing = 'isLoadBearing' in r || 'isShearWall' in r || r.construction === 'shear-wall'
      const isLoadBearing = hasExplicitBearing
        ? Boolean(r.isLoadBearing || r.isShearWall || r.construction === 'shear-wall')
        : (prev?.isLoadBearing ?? false)
      wallRules.set(wallId, { construction, spacingIn, isLoadBearing })
    }
  }
  const bonesSpacingIn: 12 | 16 | 24 =
    bonesNode?.studSpacingIn === 12 ? 12 : bonesNode?.studSpacingIn === 24 ? 24 : 16
  applyWallOverrides(bonesNode?.wallOverrides, bonesSpacingIn)
  applyWallOverrides(structuralNode?.wallOverrides, studSpacingIn)

  const ctx: HvacFramingContext = {
    framingPresent: Boolean(framingNode),
    source,
    studSpacingIn,
    joistDepthIn,
    floorSystem,
    wallRules,
  }
  byLevel.set(key, ctx)
  return ctx
}

export type DuctFramingClearance = {
  id: string
  ductRunId: string
  wallId?: string
  memberKind: 'stud' | 'top-plate' | 'sole-plate' | 'joist-bay' | 'dropped-soffit'
  memberLabel: string
  position: Vec3
  ductDirection: Vec3
  wallNormal: readonly [number, number]
  openingWidthIn: number
  openingHeightIn: number
  codeCompliant: boolean
  needsSoffitOrChase: boolean
  codeRef: string
  note?: string
}

/**
 * Evaluate exact 3D framing penetrations & joist-bay clearances where an HVAC duct or lineset
 * crosses walls, top/sole plates, or floor/ceiling framing cavities (IRC R502.8 / R602.6 / R302.11).
 */
export function computeDuctFramingClearances(params: {
  ductRunId: string
  path: ReadonlyArray<Vec3>
  shape: DuctShape
  widthIn: number
  heightIn: number
  diameterIn: number
  walls: ReadonlyArray<{
    id: string
    start: readonly [number, number]
    end: readonly [number, number]
    lengthM: number
    thicknessM: number
    heightM: number
    ux: number
    uz: number
    nx: number
    nz: number
  }>
  framingContext?: HvacFramingContext | null
}): DuctFramingClearance[] {
  const { ductRunId, path, shape, widthIn, heightIn, diameterIn, walls, framingContext } = params
  if (path.length < 2) return []

  const ductWIn = shape === 'round' ? diameterIn : widthIn
  const ductHIn = shape === 'round' ? diameterIn : heightIn
  const out: DuctFramingClearance[] = []
  const joistDepthIn = framingContext?.joistDepthIn ?? 9.25
  const floorSystem = framingContext?.floorSystem ?? 'dimensional'
  let seq = 1

  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!
    const b = path[i]!
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const dz = b[2] - a[2]
    const segLen = Math.hypot(dx, dy, dz)
    if (segLen < 0.05) continue
    const dir: Vec3 = [dx / segLen, dy / segLen, dz / segLen]

    // Check floor/ceiling joist bay clearance for horizontal trunks below floor (y < 0)
    const midY = (a[1] + b[1]) / 2
    if (Math.hypot(dx, dz) > 0.6 && midY < -0.02 && midY > -0.6) {
      const maxJoistHoleIn =
        floorSystem === 'slab-on-grade'
          ? 0
          : floorSystem === 'open-web-truss'
            ? joistDepthIn - 4.0
            : joistDepthIn / 3
      const fitsInJoistWeb = floorSystem !== 'slab-on-grade' && ductHIn <= maxJoistHoleIn
      if (!fitsInJoistWeb && ductHIn >= 6) {
        const horizLen = Math.hypot(dx, dz) || 1
        out.push({
          id: `${ductRunId}_clr_${seq++}`,
          ductRunId,
          memberKind: 'dropped-soffit',
          memberLabel:
            floorSystem === 'slab-on-grade'
              ? 'Sub-Slab Trench / Encased Duct (slab-on-grade)'
              : `Under-Joist Chase / Dropped Soffit (${floorSystem})`,
          position: [(a[0] + b[0]) / 2, midY, (a[2] + b[2]) / 2],
          ductDirection: dir,
          wallNormal: [dx / horizLen, dz / horizLen],
          openingWidthIn: Math.ceil(ductWIn + 2),
          openingHeightIn: Math.ceil(ductHIn + 2),
          codeCompliant: floorSystem !== 'slab-on-grade',
          needsSoffitOrChase: true,
          codeRef: floorSystem === 'slab-on-grade' ? 'IMC 603.8 / IRC M1601.1.2' : 'IRC R502.8 / IMC 603',
          note:
            floorSystem === 'slab-on-grade'
              ? `${ductWIn}"x${ductHIn}" duct runs below slab-on-grade floor; requires IMC 603.8 concrete encasement / vapor barrier or overhead soffit reroute.`
              : `${ductWIn}"x${ductHIn}" trunk runs below ${joistDepthIn}" ${floorSystem} joists (never notch/bore > 1/3 joist depth); enclose in drywall soffit if finished ceiling.`,
        })
      }
    }

    // Check wall crossings (top plate / sole plate / through-wall chases)
    for (const wall of walls) {
      const rule = framingContext?.wallRules.get(wall.id)
      if (rule?.construction === 'skip') continue
      const halfThick = wall.thicknessM / 2 + 0.05
      const ua = (a[0] - wall.start[0]) * wall.ux + (a[2] - wall.start[1]) * wall.uz
      const na = (a[0] - wall.start[0]) * wall.nx + (a[2] - wall.start[1]) * wall.nz
      const ub = (b[0] - wall.start[0]) * wall.ux + (b[2] - wall.start[1]) * wall.uz
      const nb = (b[0] - wall.start[0]) * wall.nx + (b[2] - wall.start[1]) * wall.nz

      const crossesWallPlane = na * nb < 0
      if (crossesWallPlane) {
        const t = Math.abs(na) / (Math.abs(na) + Math.abs(nb) + 1e-9)
        const pu = ua + (ub - ua) * t
        const py = a[1] + dy * t
        if (pu >= 0.05 && pu <= wall.lengthM - 0.05 && py > 0.08 && py < wall.heightM - 0.05) {
          const px = a[0] + dx * t
          const pz = a[2] + dz * t
          const isBearing = rule?.isLoadBearing ?? false
          const studBayClearIn = (rule?.spacingIn ?? framingContext?.studSpacingIn ?? 16) - 1.5
          const fitsBetweenStuds = ductWIn + 0.5 <= studBayClearIn
          out.push({
            id: `${ductRunId}_clr_${seq++}`,
            ductRunId,
            wallId: wall.id,
            memberKind: 'stud',
            memberLabel: `Wall Penetration (${wall.id})`,
            position: [px, py, pz],
            ductDirection: dir,
            wallNormal: [wall.nx, wall.nz],
            openingWidthIn: Math.ceil(ductWIn + 1),
            openingHeightIn: Math.ceil(ductHIn + 1),
            codeCompliant: fitsBetweenStuds || !isBearing,
            needsSoffitOrChase: !fitsBetweenStuds,
            codeRef: isBearing ? 'IRC R602.6 / R602.7 Header Required' : 'IRC R602.6 / R302.11(5)',
            note: !fitsBetweenStuds
              ? `Duct (${ductWIn}" wide) exceeds ${studBayClearIn}" stud bay clear width; frame box header / firestop collar around penetration.`
              : 'Frame clear within stud bay and seal perimeter with IRC R302.11(5) fireblocking.',
          })
        }
      }

      // Vertical crossing of top plate or sole plate inside wall cavity
      const minAbsN = Math.min(Math.abs(na), Math.abs(nb))
      if (Math.abs(dy) > 0.1 && minAbsN <= halfThick && Math.max(ua, ub) >= 0 && Math.min(ua, ub) <= wall.lengthM) {
        const cavityIn = Math.max(3.5, (wall.thicknessM - 0.0254) / INCHES_TO_METERS)
        const plates: Array<{ kind: 'sole-plate' | 'top-plate'; label: string; y: number }> = [
          { kind: 'sole-plate', label: `Sole Plate (${wall.id})`, y: 0.02 },
          { kind: 'top-plate', label: `Double Top Plate (${wall.id})`, y: wall.heightM - 0.04 },
        ]
        const yMin = Math.min(a[1], b[1])
        const yMax = Math.max(a[1], b[1])
        for (const pl of plates) {
          if (yMin <= pl.y && yMax >= pl.y) {
            const t = (pl.y - a[1]) / dy
            const px = a[0] + dx * t
            const pz = a[2] + dz * t
            const pu = (px - wall.start[0]) * wall.ux + (pz - wall.start[1]) * wall.uz
            const pn = (px - wall.start[0]) * wall.nx + (pz - wall.start[1]) * wall.nz
            if (pu >= 0 && pu <= wall.lengthM && Math.abs(pn) <= halfThick) {
              const fitsCavity = Math.min(ductWIn, ductHIn) <= cavityIn + 0.1
              out.push({
                id: `${ductRunId}_clr_${seq++}`,
                ductRunId,
                wallId: wall.id,
                memberKind: pl.kind,
                memberLabel: pl.label,
                position: [px, pl.y, pz],
                ductDirection: dir,
                wallNormal: [wall.nx, wall.nz],
                openingWidthIn: Math.ceil(ductWIn + 0.5),
                openingHeightIn: Math.ceil(ductHIn + 0.5),
                codeCompliant: fitsCavity,
                needsSoffitOrChase: !fitsCavity,
                codeRef: 'IRC R602.6.1 / R302.11(5)',
                note: fitsCavity
                  ? 'Install IRC R602.6.1 16-ga steel tie strap across notched/cut top plate + firestop.'
                  : `${ductWIn}"x${ductHIn}" duct exceeds ${cavityIn.toFixed(1)}" stud cavity; use 3-1/4"x10" wall stack boot or chase.`,
              })
            }
          }
        }
      }
    }
  }

  return out
}

export type DuctFramingClash = {
  id: string
  ductRunId: string
  segmentIndex: number
  framingMemberId: string
  framingMemberKind: string
  position: Vec3
  overlapM: number
  ductRadiusOrHalfWidthM: number
  ductHalfHeightM: number
  codeRef: string
  detail: string
}

function finiteNum(val: unknown): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function positiveNum(val: unknown): number | undefined {
  const n = finiteNum(val)
  return n !== undefined && n > 0 ? n : undefined
}

function resolveDuctOuterDimsM(duct: SceneNodeLike): { widthM: number; heightM: number; isRound: boolean } {
  const rec = duct as Record<string, unknown>
  const rawShape = typeof rec.shape === 'string' ? rec.shape.toLowerCase().replace(/_/g, '-') : ''
  const shape =
    rawShape === 'rectangular' || rawShape === 'flat-oval' || rawShape === 'flatoval' ? rawShape : 'round'
  const diamIn = positiveNum(rec.diameter) ?? positiveNum(rec.diameterIn) ?? 8
  const widthIn = positiveNum(rec.width) ?? positiveNum(rec.widthIn) ?? 12
  const heightIn = positiveNum(rec.height) ?? positiveNum(rec.heightIn) ?? 8

  const mat = typeof rec.material === 'string' ? rec.material.toLowerCase() : ''
  const isFlex = mat.startsWith('flex') || rec.ductType === 'flex' || rec.isFlex === true
  const rVal = finiteNum(rec.insulationR) ?? finiteNum(rec.insulationRValue) ?? (isFlex ? 6 : 0)
  const padPerSideM =
    mat.includes('copper') || mat.includes('lineset')
      ? 0.010
      : rVal >= 8
        ? 0.020
        : rVal > 0 || isFlex
          ? 0.014
          : 0

  if (shape === 'round') {
    const outerM = Math.max(1.5, diamIn) * INCHES_TO_METERS + padPerSideM * 2
    return { widthM: outerM, heightM: outerM, isRound: true }
  }
  return {
    widthM: Math.max(2, widthIn) * INCHES_TO_METERS + padPerSideM * 2,
    heightM: Math.max(2, heightIn) * INCHES_TO_METERS + padPerSideM * 2,
    isRound: false,
  }
}

function extractDuctPath(duct: SceneNodeLike): Vec3[] {
  const rec = duct as Record<string, unknown>
  const raw =
    (Array.isArray(rec.path) && rec.path.length > 0 ? rec.path : undefined) ??
    (Array.isArray(rec.points) && rec.points.length > 0 ? rec.points : undefined) ??
    rec.waypoints
  if (!Array.isArray(raw)) return []
  const out: Vec3[] = []
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 3) {
      const x = finiteNum(pt[0])
      const y = finiteNum(pt[1])
      const z = finiteNum(pt[2])
      if (x === undefined || y === undefined || z === undefined) return []
      out.push([x, y, z])
    } else if (pt && typeof pt === 'object') {
      const p = pt as Record<string, unknown>
      const x = finiteNum(p.x)
      const y = finiteNum(p.y)
      const z = finiteNum(p.z)
      if (x === undefined || y === undefined || z === undefined) return []
      out.push([x, y, z])
    } else {
      return []
    }
  }
  return out
}

/**
 * Compute exact 3D OBB / capsule-vs-OBB clashes between `hvac:duct-run` nodes
 * (accounting for outer duct dimensions + insulation thickness + multi-story level elevation)
 * and `FramingSegmentObstacle[]`. Delegates to `@kruschdev/pascal-mep-kernel/framing`.
 */
export function auditDuctFramingClashes(
  ductRuns: ReadonlyArray<SceneNodeLike>,
  framingObstacles: ReadonlyArray<FramingSegmentObstacle>,
  toleranceM = 0.008,
  sceneNodes?: Record<string, SceneNodeLike> | null,
): DuctFramingClash[] {
  if (ductRuns.length === 0 || framingObstacles.length === 0) return []

  const framingRuns: FramingRunSpec[] = []
  for (const duct of ductRuns) {
    if (!duct || duct.visible === false) continue
    const path = extractDuctPath(duct)
    if (path.length < 2) continue
    const { widthM, heightM, isRound } = resolveDuctOuterDimsM(duct)
    const rec = duct as Record<string, unknown>
    const resolvedLevelId =
      (sceneNodes ? resolveNodeLevelId(sceneNodes, duct) : null) ??
      (typeof rec.levelId === 'string' && rec.levelId.length > 0
        ? rec.levelId
        : typeof duct.parentId === 'string' && duct.parentId.length > 0
          ? duct.parentId
          : null)
    framingRuns.push({
      id: duct.id,
      name: typeof duct.name === 'string' && duct.name.trim().length > 0 ? duct.name : duct.id,
      trade: 'hvac',
      levelId: resolvedLevelId,
      nodeId: duct.id,
      path,
      outerWidthM: widthM,
      outerHeightM: heightM,
      isRound,
    })
  }

  if (framingRuns.length === 0) return []

  const safeToleranceM = Number.isFinite(toleranceM) && toleranceM >= 0 ? toleranceM : 0.008
  const findings = auditRunFramingClashes(
    framingRuns,
    framingObstacles,
    { ...HVAC_FRAMING_CLASH_POLICY, toleranceM: safeToleranceM },
    sceneNodes as Readonly<Record<string, KernelSceneNodeLike>> | null | undefined,
  )

  return findings.map((f) => ({
    id: f.id,
    ductRunId: f.runId,
    segmentIndex: f.segmentIndex,
    framingMemberId: f.framingMemberId,
    framingMemberKind: f.framingMemberKind,
    position: f.position,
    overlapM: f.overlapM,
    ductRadiusOrHalfWidthM: f.runHalfWidthM,
    ductHalfHeightM: f.runHalfHeightM,
    codeRef: f.codeRef,
    detail: f.detail,
  }))
}
