/**
 * Pure TypeScript interoperability helpers for:
 * 1. Priority #1 `@kruschdev/pascal-plugin-structural` (`structural:assembly`) & `@pascal-app/plugin-bones` (`bones:framing`)
 * 2. Cross-trade electrical power coordination (`electricalDemand` contract consumed by `@kruschdev/pascal-plugin-electrical`)
 * 3. Cross-trade fuel-gas coordination (`gasBtuh` consumed by `@kruschdev/pascal-plugin-plumbing`)
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type SceneNodeLike as KernelSceneNodeLike,
  belongsToLevel as kernelBelongsToLevel,
  resolveNodeLevelId as kernelResolveNodeLevelId,
} from '@kruschdev/pascal-mep-kernel'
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

export type FramingSegmentObstacle = {
  id: string
  kind?: string
  role?: string
  geomKind?: 'segment' | 'box'
  label?: string
  nominalSize?: string
  levelId?: string | null
  start?: Vec3
  end?: Vec3
  widthM?: number
  heightM?: number
  depthM?: number
  center?: Vec3
  size?: Vec3
  rotY?: number
  upAxis?: Vec3
  upHint?: Vec3
}

export type FramingMemberObstacle = FramingSegmentObstacle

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

export type JoistGridSpec = {
  levelId: string | null
  roofId?: string
  spanAxis: 'x' | 'z'
  stepAxis: 'x' | 'z'
  stepStartM: number
  stepEndM: number
  spanMinM: number
  spanMaxM: number
  spacingM: number
  thicknessM: number
  joistDepthM: number
  bottomElevationM: number
}

export type VaultedCeilingVolumeSpec = {
  ceilingId: string
  levelId: string | null
  roomName?: string
  spanAxis: 'x' | 'z'
  runAxis: 'x' | 'z'
  spanMin: number
  spanMax: number
  runMin: number
  runMax: number
  polygon: ReadonlyArray<readonly [number, number]>
  baseWallHeightM: number
  plateHeightM: number
  interiorSpringlineM: number
  peakHeightM: number
  collarTieTopY: number
  flatStripWidthM: number
  ridgeCenterCoord: number
}

function finiteNum(val: unknown): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function extractPolygonBoundsXZ(
  rawPoly: unknown,
  offsetXZ: readonly [number, number] = [0, 0],
): {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  pts: Array<readonly [number, number]>
} | null {
  if (!Array.isArray(rawPoly) || rawPoly.length < 3) return null
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  const pts: Array<readonly [number, number]> = []
  for (const pt of rawPoly) {
    let x: number | undefined
    let z: number | undefined
    if (Array.isArray(pt) && pt.length >= 2) {
      x = finiteNum(pt[0])
      z = finiteNum(pt.length >= 3 ? pt[2] : pt[1])
    } else if (pt && typeof pt === 'object') {
      const rec = pt as Record<string, unknown>
      x = finiteNum(rec.x)
      z = finiteNum(rec.z ?? rec.y)
    }
    if (x !== undefined && z !== undefined) {
      const wx = x + offsetXZ[0]
      const wz = z + offsetXZ[1]
      if (wx < minX) minX = wx
      if (wx > maxX) maxX = wx
      if (wz < minZ) minZ = wz
      if (wz > maxZ) maxZ = wz
      pts.push([wx, wz])
    }
  }
  return pts.length >= 3 ? { minX, maxX, minZ, maxZ, pts } : null
}

/**
 * Extract vaulted ceiling volumes (`metadata?.vaulted === true`) on the target level.
 */
export function extractVaultedCeilingVolumes(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): VaultedCeilingVolumeSpec[] {
  const out: VaultedCeilingVolumeSpec[] = []
  for (const node of Object.values(nodes)) {
    if (!node || node.visible === false) continue
    if (node.type !== 'ceiling' && node.type !== 'architecture:ceiling') continue
    if (!belongsToLevel(nodes, node, levelId)) continue

    const rec = node as Record<string, unknown>
    const meta =
      rec.metadata && typeof rec.metadata === 'object'
        ? (rec.metadata as Record<string, unknown>)
        : null
    if (!meta || meta.vaulted !== true) continue

    const pos = Array.isArray(node.position) ? node.position : [0, 0, 0]
    const ox = finiteNum(pos[0]) ?? 0
    const oz = finiteNum(pos[2]) ?? 0
    const polyBounds = extractPolygonBoundsXZ(
      rec.polygon ?? rec.points ?? rec.vertices ?? meta.polygon,
      [ox, oz],
    )

    const spanAxis: 'x' | 'z' =
      meta.spanAxis === 'z' || meta.ridgeAxis === 'x' ? 'z' : 'x'
    const runAxis: 'x' | 'z' = spanAxis === 'x' ? 'z' : 'x'

    const defaultSpanMin = spanAxis === 'x' ? (polyBounds?.minX ?? ox - 2) : (polyBounds?.minZ ?? oz - 2)
    const defaultSpanMax = spanAxis === 'x' ? (polyBounds?.maxX ?? ox + 2) : (polyBounds?.maxZ ?? oz + 2)
    const defaultRunMin = runAxis === 'z' ? (polyBounds?.minZ ?? oz - 2) : (polyBounds?.minX ?? ox - 2)
    const defaultRunMax = runAxis === 'z' ? (polyBounds?.maxZ ?? oz + 2) : (polyBounds?.maxX ?? ox + 2)

    const sMin = finiteNum(meta.spanMin) ?? defaultSpanMin
    const sMax = finiteNum(meta.spanMax) ?? defaultSpanMax
    const rMin = finiteNum(meta.runMin) ?? defaultRunMin
    const rMax = finiteNum(meta.runMax) ?? defaultRunMax
    const spanMin = Math.min(sMin, sMax)
    const spanMax = Math.max(sMin, sMax)
    const runMin = Math.min(rMin, rMax)
    const runMax = Math.max(rMin, rMax)

    const xMin = spanAxis === 'x' ? spanMin : runMin
    const xMax = spanAxis === 'x' ? spanMax : runMax
    const zMin = spanAxis === 'x' ? runMin : spanMin
    const zMax = spanAxis === 'x' ? runMax : spanMax
    const polygon: ReadonlyArray<readonly [number, number]> =
      polyBounds && polyBounds.pts.length >= 3
        ? polyBounds.pts
        : [
            [xMin, zMin],
            [xMax, zMin],
            [xMax, zMax],
            [xMin, zMax],
          ]

    const baseWallHeightM = finiteNum(meta.baseWallHeightM ?? rec.height) ?? 2.4384
    const plateHeightM = finiteNum(meta.plateHeightM) ?? baseWallHeightM
    const interiorSpringlineM = finiteNum(meta.interiorSpringlineM) ?? plateHeightM
    const peakHeightM =
      finiteNum(meta.peakHeightM) ?? Math.max(interiorSpringlineM + 0.6, plateHeightM + 0.9)
    // 2x8 collar tie sits at peakHeightM + 0.115 with half-depth 0.092 -> top is peakHeightM + 0.207
    const collarTieTopY = peakHeightM + 0.21
    const flatStripWidthM = Math.max(0, finiteNum(meta.flatStripWidthM) ?? 0)
    const ridgeCenterCoord = finiteNum(meta.ridgeCenterCoord) ?? (spanMin + spanMax) * 0.5

    out.push({
      ceilingId: node.id,
      levelId: resolveNodeLevelId(nodes, node) ?? levelId,
      roomName: typeof node.name === 'string' ? node.name : undefined,
      spanAxis,
      runAxis,
      spanMin,
      spanMax,
      runMin,
      runMax,
      polygon,
      baseWallHeightM,
      plateHeightM,
      interiorSpringlineM,
      peakHeightM,
      collarTieTopY,
      flatStripWidthM,
      ridgeCenterCoord,
    })
  }
  return out
}

/**
 * Infer ceiling/rafter tie joist grid matching `framing-graph.ts` gable roof layout:
 * `xStart = px - w / 2 + 0.08`, `spacingM = 0.4064` (16" o.c.), `thicknessM = 0.0381` (1.5" nominal).
 */
export function inferLevelCeilingJoistGrid(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null = null,
): JoistGridSpec | null {
  const all = Object.values(nodes)
  const framingCtx = extractHvacFramingContext(nodes, levelId)
  const spacingM = 0.4064
  const thicknessM = 0.0381
  const joistDepthM = (framingCtx.joistDepthIn > 0 ? framingCtx.joistDepthIn : 7.25) * INCHES_TO_METERS

  const roofSegs = all.filter(
    (n) =>
      n &&
      n.visible !== false &&
      n.type === 'roof-segment' &&
      belongsToLevel(nodes, n, levelId),
  )
  // Prefer the primary standard gable roof segment (non-valleyClip, largest area)
  const gableSegs = roofSegs
    .filter((r) => {
      const rec = r as Record<string, unknown>
      const meta = rec.metadata && typeof rec.metadata === 'object' ? (rec.metadata as Record<string, unknown>) : null
      return rec.roofType === 'gable' && !meta?.valleyClip && !meta?.openSides
    })
    .sort((a, b) => {
      const aArea = (finiteNum(a.width) ?? 4) * (finiteNum(a.depth) ?? 4)
      const bArea = (finiteNum(b.width) ?? 4) * (finiteNum(b.depth) ?? 4)
      return bArea - aArea
    })
  const roofCandidate = gableSegs[0] ?? roofSegs[0]

  if (roofCandidate) {
    const rec = roofCandidate as Record<string, unknown>
    const pos = Array.isArray(roofCandidate.position) ? roofCandidate.position : [0, 2.4384, 0]
    const px = finiteNum(pos[0]) ?? 0
    const py = finiteNum(pos[1]) ?? 2.4384
    const pz = finiteNum(pos[2]) ?? 0
    const w = finiteNum(rec.width) ?? 8.0
    const d = finiteNum(rec.depth) ?? 6.0
    const rotY = Array.isArray(rec.rotation) ? (finiteNum(rec.rotation[1]) ?? 0) : (finiteNum(rec.rotation) ?? 0)
    const rotated90 = Math.abs(Math.sin(rotY)) > Math.SQRT1_2

    if (!rotated90) {
      return {
        levelId,
        roofId: roofCandidate.id,
        spanAxis: 'z',
        stepAxis: 'x',
        stepStartM: px - w / 2 + 0.08,
        stepEndM: px + w / 2 - 0.08,
        spanMinM: pz - d / 2,
        spanMaxM: pz + d / 2,
        spacingM,
        thicknessM,
        joistDepthM,
        bottomElevationM: py,
      }
    }
    return {
      levelId,
      roofId: roofCandidate.id,
      spanAxis: 'x',
      stepAxis: 'z',
      stepStartM: pz - w / 2 + 0.08,
      stepEndM: pz + w / 2 - 0.08,
      spanMinM: px - d / 2,
      spanMaxM: px + d / 2,
      spacingM,
      thicknessM,
      joistDepthM,
      bottomElevationM: py,
    }
  }

  return null
}

function pointInPoly2DLocal(
  pt: readonly [number, number],
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (poly.length < 3) return true
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0]
    const zi = poly[i]![1]
    const xj = poly[j]![0]
    const zj = poly[j]![1]
    const intersect =
      zi > pt[1] !== zj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - zi)) / (zj - zi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/**
 * Snap a vertical riser XZ coordinate cleanly into the nearest clear 16" OC ceiling-joist bay
 * across all non-vaulted gable roof segments covering `posXZ` on the level, while staying inside `roomPolygon`.
 */
export function snapRiserToJoistBay(
  posXZ: readonly [number, number],
  riserOuterWidthM: number,
  grid: JoistGridSpec | null | undefined,
  roomPolygon?: ReadonlyArray<readonly [number, number]> | null,
  clearanceM = 0.02,
): {
  positionXZ: [number, number]
  bayIndex: number
  shiftedM: number
  fitsInBay: boolean
} {
  const base: [number, number] = [posXZ[0], posXZ[1]]
  if (!grid || grid.spacingM <= grid.thicknessM) {
    return { positionXZ: base, bayIndex: -1, shiftedM: 0, fitsInBay: true }
  }

  const coord = grid.stepAxis === 'x' ? posXZ[0] : posXZ[1]
  const otherCoord = grid.stepAxis === 'x' ? posXZ[1] : posXZ[0]
  const halfRiser = Math.max(0, riserOuterWidthM) * 0.5
  const halfJoist = grid.thicknessM * 0.5
  const clearBayWidthM = grid.spacingM - grid.thicknessM
  const requiredBayWidthM = riserOuterWidthM + 2 * Math.max(0, clearanceM)
  const fitsInBay = requiredBayWidthM <= clearBayWidthM + 1e-6

  const rawIdx = Math.floor((coord - grid.stepStartM) / grid.spacingM)
  const maxIdx = Math.max(
    0,
    Math.ceil((grid.stepEndM - grid.stepStartM) / grid.spacingM),
  )

  const candidateIndices: number[] = []
  for (let delta = 0; delta <= 4; delta++) {
    const k1 = rawIdx + delta
    if (k1 >= -2 && k1 <= maxIdx + 1) candidateIndices.push(k1)
    if (delta > 0) {
      const k2 = rawIdx - delta
      if (k2 >= -2 && k2 <= maxIdx + 1) candidateIndices.push(k2)
    }
  }

  let bestPos: [number, number] = base
  let bestBay = rawIdx
  let bestDist = Infinity
  let foundValid = false

  for (const k of candidateIndices) {
    const leftJoistCenter = grid.stepStartM + k * grid.spacingM
    const rightJoistCenter = leftJoistCenter + grid.spacingM
    const minAllowed = leftJoistCenter + halfJoist + halfRiser + clearanceM
    const maxAllowed = rightJoistCenter - halfJoist - halfRiser - clearanceM
    const bayCenter = (leftJoistCenter + rightJoistCenter) * 0.5
    const snappedCoord =
      minAllowed <= maxAllowed
        ? Math.min(maxAllowed, Math.max(minAllowed, coord))
        : bayCenter
    const roundedSnapped = Math.round(snappedCoord * 1000) / 1000

    const candidateXZ: [number, number] =
      grid.stepAxis === 'x' ? [roundedSnapped, otherCoord] : [otherCoord, roundedSnapped]

    if (roomPolygon && roomPolygon.length >= 3 && !pointInPoly2DLocal(candidateXZ, roomPolygon)) {
      const roundedCenter = Math.round(bayCenter * 1000) / 1000
      const centerXZ: [number, number] =
        grid.stepAxis === 'x' ? [roundedCenter, otherCoord] : [otherCoord, roundedCenter]
      if (!pointInPoly2DLocal(centerXZ, roomPolygon)) continue
      const centerDist = Math.abs(roundedCenter - coord)
      if (centerDist < bestDist) {
        bestDist = centerDist
        bestPos = centerXZ
        bestBay = k
        foundValid = true
      }
      continue
    }

    const dist = Math.abs(roundedSnapped - coord)
    if (dist < bestDist) {
      bestDist = dist
      bestPos = candidateXZ
      bestBay = k
      foundValid = true
    }
  }

  if (!foundValid) {
    return { positionXZ: base, bayIndex: rawIdx, shiftedM: 0, fitsInBay }
  }

  return {
    positionXZ: bestPos,
    bayIndex: bestBay,
    shiftedM: Math.hypot(bestPos[0] - base[0], bestPos[1] - base[1]),
    fitsInBay,
  }
}

type Obb3D = {
  center: Vec3
  axes: readonly [Vec3, Vec3, Vec3]
  halfExtents: readonly [number, number, number]
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

function normalize3(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2])
  return len > 1e-8 ? [v[0] / len, v[1] / len, v[2] / len] : fallback
}

function buildSegmentObb(
  start: Vec3,
  end: Vec3,
  widthM: number,
  heightM: number,
  upHint?: Vec3,
): Obb3D | null {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const dz = end[2] - start[2]
  const len = Math.hypot(dx, dy, dz)
  if (!(len >= 1e-5)) return null

  const u0: Vec3 = [dx / len, dy / len, dz / len]
  let refUp: Vec3 =
    upHint && Math.hypot(upHint[0], upHint[1], upHint[2]) > 1e-6
      ? normalize3(upHint, [0, 1, 0])
      : Math.abs(u0[1]) > 0.92
        ? [0, 0, 1]
        : [0, 1, 0]
  if (Math.abs(dot3(refUp, u0)) > 0.98) {
    refUp = Math.abs(u0[1]) > 0.92 ? [0, 0, 1] : [0, 1, 0]
  }
  const u1 = normalize3(cross3(refUp, u0), Math.abs(u0[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1])
  const u2 = normalize3(cross3(u0, u1), [0, 1, 0])

  return {
    center: [(start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5, (start[2] + end[2]) * 0.5],
    axes: [u0, u1, u2],
    halfExtents: [len * 0.5, Math.max(0.001, widthM * 0.5), Math.max(0.001, heightM * 0.5)],
  }
}

function obbOverlapDepthM(a: Obb3D, b: Obb3D): number {
  const diff: Vec3 = [
    b.center[0] - a.center[0],
    b.center[1] - a.center[1],
    b.center[2] - a.center[2],
  ]
  let minOverlap = Infinity

  const testAxis = (rawAxis: Vec3): boolean => {
    const len = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2])
    if (len < 1e-6) return true
    const axis: Vec3 = [rawAxis[0] / len, rawAxis[1] / len, rawAxis[2] / len]
    const ra =
      a.halfExtents[0] * Math.abs(dot3(a.axes[0], axis)) +
      a.halfExtents[1] * Math.abs(dot3(a.axes[1], axis)) +
      a.halfExtents[2] * Math.abs(dot3(a.axes[2], axis))
    const rb =
      b.halfExtents[0] * Math.abs(dot3(b.axes[0], axis)) +
      b.halfExtents[1] * Math.abs(dot3(b.axes[1], axis)) +
      b.halfExtents[2] * Math.abs(dot3(b.axes[2], axis))
    const dist = Math.abs(dot3(diff, axis))
    const overlap = ra + rb - dist
    if (overlap <= 0) return false
    if (overlap < minOverlap) minOverlap = overlap
    return true
  }

  for (let i = 0; i < 3; i++) {
    if (!testAxis(a.axes[i]!)) return 0
    if (!testAxis(b.axes[i]!)) return 0
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (!testAxis(cross3(a.axes[i]!, b.axes[j]!))) return 0
    }
  }
  return Number.isFinite(minOverlap) ? minOverlap : 0
}

function closestMidpointBetweenSegments(
  p1: Vec3,
  q1: Vec3,
  p2: Vec3,
  q2: Vec3,
): Vec3 {
  const d1: Vec3 = [q1[0] - p1[0], q1[1] - p1[1], q1[2] - p1[2]]
  const d2: Vec3 = [q2[0] - p2[0], q2[1] - p2[1], q2[2] - p2[2]]
  const r: Vec3 = [p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2]]
  const a = dot3(d1, d1)
  const e = dot3(d2, d2)
  const f = dot3(d2, r)

  let s = 0
  let t = 0
  if (a <= 1e-10 && e <= 1e-10) {
    return [(p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5, (p1[2] + p2[2]) * 0.5]
  }
  if (a <= 1e-10) {
    t = Math.min(1, Math.max(0, f / e))
  } else {
    const c = dot3(d1, r)
    if (e <= 1e-10) {
      s = Math.min(1, Math.max(0, -c / a))
    } else {
      const b = dot3(d1, d2)
      const denom = a * e - b * b
      if (denom !== 0) {
        s = Math.min(1, Math.max(0, (b * f - c * e) / denom))
      }
      t = (b * s + f) / e
      if (t < 0) {
        t = 0
        s = Math.min(1, Math.max(0, -c / a))
      } else if (t > 1) {
        t = 1
        s = Math.min(1, Math.max(0, (b - c) / a))
      }
    }
  }
  const c1: Vec3 = [p1[0] + d1[0] * s, p1[1] + d1[1] * s, p1[2] + d1[2] * s]
  const c2: Vec3 = [p2[0] + d2[0] * t, p2[1] + d2[1] * t, p2[2] + d2[2] * t]
  return [(c1[0] + c2[0]) * 0.5, (c1[1] + c2[1]) * 0.5, (c1[2] + c2[2]) * 0.5]
}

function resolveDuctOuterDimsM(duct: SceneNodeLike): { widthM: number; heightM: number; isRound: boolean } {
  const rec = duct as Record<string, unknown>
  const shape = rec.shape === 'rectangular' || rec.shape === 'flat-oval' ? rec.shape : 'round'
  const diamIn = finiteNum(rec.diameter ?? rec.diameterIn) ?? 8
  const widthIn = finiteNum(rec.width ?? rec.widthIn) ?? 12
  const heightIn = finiteNum(rec.height ?? rec.heightIn) ?? 8

  const mat = typeof rec.material === 'string' ? rec.material.toLowerCase() : ''
  const isFlex = mat.startsWith('flex') || rec.ductType === 'flex' || rec.isFlex === true
  const rVal = finiteNum(rec.insulationR ?? rec.insulationRValue) ?? (isFlex ? 6 : 0)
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

function extractDuctPath(duct: SceneNodeLike, baseElevationY = 0): Vec3[] {
  const rec = duct as Record<string, unknown>
  const raw = rec.path ?? rec.points ?? rec.waypoints
  if (!Array.isArray(raw)) return []
  const out: Vec3[] = []
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 3) {
      const x = finiteNum(pt[0])
      const y = finiteNum(pt[1])
      const z = finiteNum(pt[2])
      if (x !== undefined && y !== undefined && z !== undefined) out.push([x, baseElevationY + y, z])
    } else if (pt && typeof pt === 'object') {
      const p = pt as Record<string, unknown>
      const x = finiteNum(p.x)
      const y = finiteNum(p.y)
      const z = finiteNum(p.z)
      if (x !== undefined && y !== undefined && z !== undefined) out.push([x, baseElevationY + y, z])
    }
  }
  return out
}

function segmentToObbDistance(
  a: Vec3,
  b: Vec3,
  obb: Obb3D,
): { distM: number; interiorPenM: number; witnessWorld: Vec3 } {
  const toLocal = (p: Vec3): Vec3 => {
    const r: Vec3 = [p[0] - obb.center[0], p[1] - obb.center[1], p[2] - obb.center[2]]
    return [dot3(r, obb.axes[0]), dot3(r, obb.axes[1]), dot3(r, obb.axes[2])]
  }
  const toWorld = (l: Vec3): Vec3 => [
    obb.center[0] + obb.axes[0][0] * l[0] + obb.axes[1][0] * l[1] + obb.axes[2][0] * l[2],
    obb.center[1] + obb.axes[0][1] * l[0] + obb.axes[1][1] * l[1] + obb.axes[2][1] * l[2],
    obb.center[2] + obb.axes[0][2] * l[0] + obb.axes[1][2] * l[1] + obb.axes[2][2] * l[2],
  ]

  const aL = toLocal(a)
  const bL = toLocal(b)
  const dL: Vec3 = [bL[0] - aL[0], bL[1] - aL[1], bL[2] - aL[2]]
  const h = obb.halfExtents
  const ts = [0, 1]
  for (let k = 0; k < 3; k++) {
    const dv = dL[k]!
    const hk = h[k]!
    const ak = aL[k]!
    if (Math.abs(dv) > 1e-9) {
      const tNeg = (-hk - ak) / dv
      const tPos = (hk - ak) / dv
      if (tNeg > 0 && tNeg < 1) ts.push(tNeg)
      if (tPos > 0 && tPos < 1) ts.push(tPos)
    }
  }
  ts.sort((x, y) => x - y)

  let minDistSq = Infinity
  let maxInteriorPen = 0
  let bestT = 0.5

  const evalCandidateT = (t: number) => {
    const p0 = aL[0] + dL[0] * t
    const p1 = aL[1] + dL[1] * t
    const p2 = aL[2] + dL[2] * t
    const c0 = Math.max(-h[0], Math.min(h[0], p0))
    const c1 = Math.max(-h[1], Math.min(h[1], p1))
    const c2 = Math.max(-h[2], Math.min(h[2], p2))
    const dSq = (p0 - c0) * (p0 - c0) + (p1 - c1) * (p1 - c1) + (p2 - c2) * (p2 - c2)
    if (dSq <= 1e-12) {
      const pen = Math.max(
        0,
        Math.min(h[0] - Math.abs(p0), h[1] - Math.abs(p1), h[2] - Math.abs(p2)),
      )
      if (minDistSq > 1e-12 || pen > maxInteriorPen) {
        minDistSq = 0
        maxInteriorPen = pen
        bestT = t
      }
    } else if (dSq < minDistSq) {
      minDistSq = dSq
      bestT = t
    }
  }

  for (let idx = 0; idx < ts.length; idx++) {
    evalCandidateT(ts[idx]!)
  }
  for (let idx = 0; idx < ts.length - 1; idx++) {
    const tA = ts[idx]!
    const tB = ts[idx + 1]!
    if (tB - tA <= 1e-9) continue
    const tMid = 0.5 * (tA + tB)
    evalCandidateT(tMid)
    let num = 0
    let den = 0
    for (let k = 0; k < 3; k++) {
      const pm = aL[k]! + dL[k]! * tMid
      const hk = h[k]!
      if (pm < -hk) {
        num -= (aL[k]! + hk) * dL[k]!
        den += dL[k]! * dL[k]!
      } else if (pm > hk) {
        num -= (aL[k]! - hk) * dL[k]!
        den += dL[k]! * dL[k]!
      }
    }
    if (den > 1e-12) {
      const tStar = Math.max(tA, Math.min(tB, num / den))
      evalCandidateT(tStar)
    }
  }

  const pBest: Vec3 = [aL[0] + dL[0] * bestT, aL[1] + dL[1] * bestT, aL[2] + dL[2] * bestT]
  const cBest: Vec3 = [
    Math.max(-h[0], Math.min(h[0], pBest[0])),
    Math.max(-h[1], Math.min(h[1], pBest[1])),
    Math.max(-h[2], Math.min(h[2], pBest[2])),
  ]
  const wSeg = toWorld(pBest)
  const wBox = toWorld(cBest)
  return {
    distM: Math.sqrt(Math.max(0, minDistSq)),
    interiorPenM: maxInteriorPen,
    witnessWorld: [(wSeg[0] + wBox[0]) * 0.5, (wSeg[1] + wBox[1]) * 0.5, (wSeg[2] + wBox[2]) * 0.5],
  }
}

export function buildSceneLevelElevationMap(
  sceneNodes: Readonly<Record<string, SceneNodeLike>>,
): Map<string, number> {
  const levelWorldY = new Map<string, number>()
  const allNodes = Object.values(sceneNodes)
  const insertionIdx = new Map<string, number>()
  allNodes.forEach((n, i) => {
    if (n && typeof n.id === 'string') insertionIdx.set(n.id, i)
  })
  const explicitLevelNum = (lvl: SceneNodeLike): number =>
    finiteNum((lvl as Record<string, unknown>).level) ?? Infinity

  for (const b of allNodes) {
    if (!b || b.type !== 'building') continue
    const bRec = b as Record<string, unknown>
    const pos = Array.isArray(bRec.position) ? bRec.position : null
    const baseY = pos ? (finiteNum(pos[1]) ?? 0) : 0
    const seen = new Set<string>()
    const siblings: SceneNodeLike[] = []
    const childIds = Array.isArray(bRec.children) ? (bRec.children as string[]) : []
    for (const cid of childIds) {
      const c = sceneNodes[cid]
      if (c && c.type === 'level' && !seen.has(c.id)) {
        seen.add(c.id)
        siblings.push(c)
      }
    }
    for (const n of allNodes) {
      if (n && n.type === 'level' && n.parentId === b.id && !seen.has(n.id)) {
        seen.add(n.id)
        siblings.push(n)
      }
    }
    siblings.sort((a, c) => {
      const la = explicitLevelNum(a)
      const lc = explicitLevelNum(c)
      if (la !== lc) return la - lc
      return (insertionIdx.get(a.id) ?? 0) - (insertionIdx.get(c.id) ?? 0)
    })
    let y = baseY
    for (const lvl of siblings) {
      const lRec = lvl as Record<string, unknown>
      const resolvedElev = finiteNum(lRec.elevation) ?? finiteNum(lRec.elevationM) ?? y
      levelWorldY.set(lvl.id, resolvedElev)
      y = resolvedElev + (finiteNum(lRec.height) ?? 2.7432)
    }
  }
  for (const n of allNodes) {
    if (!n || n.type !== 'level' || levelWorldY.has(n.id)) continue
    const nRec = n as Record<string, unknown>
    const explicit = finiteNum(nRec.elevation) ?? finiteNum(nRec.elevationM)
    if (explicit !== undefined) {
      levelWorldY.set(n.id, explicit)
    } else {
      levelWorldY.set(n.id, (finiteNum(nRec.level) ?? 0) * (finiteNum(nRec.height) ?? 2.7432))
    }
  }
  return levelWorldY
}

function resolveDuctLevelInfo(
  duct: SceneNodeLike,
  sceneNodes?: Record<string, SceneNodeLike> | null,
  levelElevMap?: ReadonlyMap<string, number>,
): { levelId: string | null; elevationY: number } {
  const directLevelId =
    typeof (duct as Record<string, unknown>).levelId === 'string'
      ? ((duct as Record<string, unknown>).levelId as string)
      : null
  if (!sceneNodes) return { levelId: directLevelId, elevationY: 0 }
  let cur: SceneNodeLike | undefined = duct
  let hops = 0
  while (cur && hops++ < 8) {
    if (cur.type === 'level') {
      const elevationY =
        levelElevMap?.get(cur.id) ??
        finiteNum((cur as Record<string, unknown>).elevation) ??
        finiteNum((cur as Record<string, unknown>).elevationM) ??
        (finiteNum((cur as Record<string, unknown>).level) ?? 0) *
          (finiteNum((cur as Record<string, unknown>).height) ?? 2.7432)
      return { levelId: cur.id, elevationY }
    }
    const pid: string | null =
      typeof cur.parentId === 'string'
        ? cur.parentId
        : typeof (cur as Record<string, unknown>).levelId === 'string'
          ? ((cur as Record<string, unknown>).levelId as string)
          : null
    cur = pid ? sceneNodes[pid] : undefined
  }
  return { levelId: directLevelId, elevationY: directLevelId ? (levelElevMap?.get(directLevelId) ?? 0) : 0 }
}

/**
 * Compute exact 3D OBB / segment-vs-segment clashes between `hvac:duct-run` nodes
 * (accounting for outer duct dimensions + insulation thickness + multi-story level elevation)
 * and `FramingSegmentObstacle[]`.
 */
export function auditDuctFramingClashes(
  ductRuns: ReadonlyArray<SceneNodeLike>,
  framingObstacles: ReadonlyArray<FramingSegmentObstacle>,
  toleranceM = 0.008,
  sceneNodes?: Record<string, SceneNodeLike> | null,
): DuctFramingClash[] {
  if (ductRuns.length === 0 || framingObstacles.length === 0) return []

  const preparedObstacles: Array<{
    obs: FramingSegmentObstacle
    segStart: Vec3
    segEnd: Vec3
    resolvedKind: string
    resolvedLabel: string
    obb: Obb3D
    minX: number
    maxX: number
    minY: number
    maxY: number
    minZ: number
    maxZ: number
  }> = []

  for (const obs of framingObstacles) {
    if (!obs) continue
    const resolvedKind =
      obs.role ?? (obs.kind && obs.kind !== 'segment' && obs.kind !== 'box' ? obs.kind : 'framing-member')
    const resolvedLabel = obs.label ?? (obs.nominalSize ? `${obs.nominalSize} ${resolvedKind}` : obs.id)

    if (Array.isArray(obs.start) && Array.isArray(obs.end) && obs.start.length >= 3 && obs.end.length >= 3) {
      const sx0 = finiteNum(obs.start[0])
      const sy0 = finiteNum(obs.start[1])
      const sz0 = finiteNum(obs.start[2])
      const ex0 = finiteNum(obs.end[0])
      const ey0 = finiteNum(obs.end[1])
      const ez0 = finiteNum(obs.end[2])
      if (
        sx0 === undefined ||
        sy0 === undefined ||
        sz0 === undefined ||
        ex0 === undefined ||
        ey0 === undefined ||
        ez0 === undefined
      ) {
        continue
      }
      const startPt: Vec3 = [sx0, sy0, sz0]
      const endPt: Vec3 = [ex0, ey0, ez0]
      const wM = finiteNum(obs.widthM) ?? 0.038
      const hM = finiteNum(obs.heightM ?? obs.depthM) ?? 0.14
      const obb = buildSegmentObb(startPt, endPt, wM, hM, obs.upAxis ?? obs.upHint)
      if (!obb) continue
      const r = Math.hypot(obb.halfExtents[1], obb.halfExtents[2])
      preparedObstacles.push({
        obs,
        segStart: startPt,
        segEnd: endPt,
        resolvedKind,
        resolvedLabel,
        obb,
        minX: Math.min(startPt[0], endPt[0]) - r,
        maxX: Math.max(startPt[0], endPt[0]) + r,
        minY: Math.min(startPt[1], endPt[1]) - r,
        maxY: Math.max(startPt[1], endPt[1]) + r,
        minZ: Math.min(startPt[2], endPt[2]) - r,
        maxZ: Math.max(startPt[2], endPt[2]) + r,
      })
    } else if (Array.isArray(obs.center) && Array.isArray(obs.size) && obs.center.length >= 3 && obs.size.length >= 3) {
      const cx0 = finiteNum(obs.center[0])
      const cy0 = finiteNum(obs.center[1])
      const cz0 = finiteNum(obs.center[2])
      if (cx0 === undefined || cy0 === undefined || cz0 === undefined) continue
      const centerPt: Vec3 = [cx0, cy0, cz0]
      const sx = Math.max(0.01, finiteNum(obs.size[0]) ?? 0.038)
      const sy = Math.max(0.01, finiteNum(obs.size[1]) ?? 0.038)
      const sz = Math.max(0.01, finiteNum(obs.size[2]) ?? 0.038)
      const ang = finiteNum(obs.rotY) ?? 0
      const c = Math.cos(ang)
      const s = Math.sin(ang)
      const ax0: Vec3 = [c, 0, -s]
      const ax1: Vec3 = [0, 1, 0]
      const ax2: Vec3 = [s, 0, c]
      const obb: Obb3D = {
        center: centerPt,
        axes: [ax0, ax1, ax2],
        halfExtents: [sx * 0.5, sy * 0.5, sz * 0.5],
      }
      const r = Math.hypot(sx * 0.5, sy * 0.5, sz * 0.5)
      const [majorAxis, majorHalf]: [Vec3, number] =
        sy >= sx && sy >= sz
          ? [ax1, sy * 0.5]
          : sz > sx
            ? [ax2, sz * 0.5]
            : [ax0, sx * 0.5]
      const segStart: Vec3 = [
        centerPt[0] - majorAxis[0] * majorHalf,
        centerPt[1] - majorAxis[1] * majorHalf,
        centerPt[2] - majorAxis[2] * majorHalf,
      ]
      const segEnd: Vec3 = [
        centerPt[0] + majorAxis[0] * majorHalf,
        centerPt[1] + majorAxis[1] * majorHalf,
        centerPt[2] + majorAxis[2] * majorHalf,
      ]
      preparedObstacles.push({
        obs,
        segStart,
        segEnd,
        resolvedKind,
        resolvedLabel,
        obb,
        minX: centerPt[0] - r,
        maxX: centerPt[0] + r,
        minY: centerPt[1] - r,
        maxY: centerPt[1] + r,
        minZ: centerPt[2] - r,
        maxZ: centerPt[2] + r,
      })
    }
  }
  if (preparedObstacles.length === 0) return []

  const clashes: DuctFramingClash[] = []
  let seq = 1
  const levelElevMap = sceneNodes ? buildSceneLevelElevationMap(sceneNodes) : undefined

  for (const duct of ductRuns) {
    if (!duct || duct.visible === false) continue
    const { levelId: ductLevel, elevationY: baseY } = resolveDuctLevelInfo(duct, sceneNodes, levelElevMap)
    const path = extractDuctPath(duct, baseY)
    if (path.length < 2) continue
    const { widthM, heightM, isRound } = resolveDuctOuterDimsM(duct)
    const ductHalfR = Math.hypot(widthM * 0.5, heightM * 0.5)

    const findAdjacentHorizHint = (segIdx: number): Vec3 | undefined => {
      for (let step = 1; step < path.length; step++) {
        for (const cand of [segIdx - step, segIdx + step]) {
          if (cand < 1 || cand >= path.length) continue
          const pa = path[cand - 1]!
          const pb = path[cand]!
          const dh = Math.hypot(pb[0] - pa[0], pb[2] - pa[2])
          if (dh >= 1e-3) return [(pb[0] - pa[0]) / dh, 0, (pb[2] - pa[2]) / dh]
        }
      }
      return undefined
    }

    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!
      const b = path[i]!
      const dHoriz = Math.hypot(b[0] - a[0], b[2] - a[2])
      const upHint = !isRound && dHoriz < 1e-3 ? findAdjacentHorizHint(i) : undefined
      const segObb = buildSegmentObb(a, b, widthM, heightM, upHint)
      if (!segObb) continue

      const sMinX = Math.min(a[0], b[0]) - ductHalfR
      const sMaxX = Math.max(a[0], b[0]) + ductHalfR
      const sMinY = Math.min(a[1], b[1]) - ductHalfR
      const sMaxY = Math.max(a[1], b[1]) + ductHalfR
      const sMinZ = Math.min(a[2], b[2]) - ductHalfR
      const sMaxZ = Math.max(a[2], b[2]) + ductHalfR

      for (const item of preparedObstacles) {
        if (ductLevel && item.obs.levelId && ductLevel !== item.obs.levelId) continue
        if (
          sMaxX < item.minX ||
          sMinX > item.maxX ||
          sMaxY < item.minY ||
          sMinY > item.maxY ||
          sMaxZ < item.minZ ||
          sMinZ > item.maxZ
        ) {
          continue
        }

        let overlapM = obbOverlapDepthM(segObb, item.obb)
        let customWitness: Vec3 | null = null
        if (isRound && overlapM > 0) {
          const exact = segmentToObbDistance(a, b, item.obb)
          customWitness = exact.witnessWorld
          const radialOverlap =
            exact.distM <= 1e-9
              ? widthM * 0.5 + exact.interiorPenM
              : widthM * 0.5 - exact.distM
          overlapM = radialOverlap > 0 ? Math.min(overlapM, radialOverlap) : 0
        }

        if (overlapM > toleranceM) {
          const clashPos = customWitness ?? closestMidpointBetweenSegments(a, b, item.segStart, item.segEnd)
          const kind = item.resolvedKind
          const label = item.resolvedLabel
          const overlapMm = Math.round(overlapM * 1000)
          clashes.push({
            id: `${duct.id}_fclash_${seq++}`,
            ductRunId: duct.id,
            segmentIndex: i - 1,
            framingMemberId: item.obs.id,
            framingMemberKind: kind,
            position: clashPos,
            overlapM,
            ductRadiusOrHalfWidthM: widthM * 0.5,
            ductHalfHeightM: heightM * 0.5,
            codeRef:
              kind.includes('rafter') || kind.includes('truss')
                ? 'IRC R802.7 / IMC 603.1'
                : kind.includes('joist')
                  ? 'IRC R502.8 / IMC 603.1'
                  : 'IRC R602.6 / IMC 603.1',
            detail: `Duct ${duct.name ?? duct.id} segment #${i} clashes with ${kind} (${label}) by ${overlapMm} mm.`,
          })
        }
      }
    }
  }

  return clashes
}
