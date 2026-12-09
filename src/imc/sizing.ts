/**
 * Pure ACCA Manual J, Manual D, Manual S, ASHRAE 62.2, and IECC Envelope Sizing Engine (`src/imc/sizing.ts`).
 * Distilled and upgraded from `roughin-suite/packages/climacore/ai/{calculator,insulation-calculator}.js`.
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  CLIMATE_ZONES,
  type ClimateZone,
  type DuctMaterial,
  type DuctShape,
  type HvacDuctSystem,
  type HvacSystemType,
  MAX_DUCT_VELOCITY_FPM,
  type OccupancyType,
  REFRIGERANT_LINESET_TABLE,
  ROUND_DUCT_SIZES_IN,
  type RefrigerantType,
  round2,
} from './tables'

export type ManualJRoomInput = {
  id: string
  name: string
  category: string
  areaSqft: number
  windowSqft?: number
  exteriorWallLf?: number
  ceilingHeightFt?: number
}

export type ManualJRoomResult = {
  roomId: string
  roomName: string
  areaSqft: number
  heatingBtuh: number
  coolingSensibleBtuh: number
  coolingLatentBtuh: number
  coolingTotalBtuh: number
  designCfm: number
  recommendedRegisters: number
}

export type ManualJLoadResult = {
  climateZone: ClimateZone
  climateLabel: string
  occupancy: OccupancyType
  conditionedSqft: number
  wallR: number
  atticR: number
  insulationEffectiveness: 'low' | 'medium' | 'high'
  totalHeatingBtuh: number
  totalCoolingSensibleBtuh: number
  totalCoolingLatentBtuh: number
  totalCoolingBtuh: number
  recommendedTons: number
  designTotalCfm: number
  rooms: ManualJRoomResult[]
  codeRef: string
}

/**
 * Simplified ACCA Manual J room-by-room and whole-building load calculation.
 * Mirrors ClimaCore climate factors + insulation multiplier + solar window gain + humid latent fraction.
 */
export function calculateManualJLoad(params: {
  rooms: ReadonlyArray<ManualJRoomInput>
  climateZone?: ClimateZone
  occupancy?: OccupancyType
  wallR?: number
  atticR?: number
  windowRatio?: number
}): ManualJLoadResult {
  const {
    rooms,
    climateZone = '4A',
    occupancy = 'residential',
    wallR = 19,
    atticR = 38,
    windowRatio = 0.14,
  } = params

  const zone = CLIMATE_ZONES[climateZone] ?? CLIMATE_ZONES['4A']
  const insFactor = wallR < 13 ? 1.3 : wallR > 25 && atticR >= 49 ? 0.8 : 1.0
  const occupancyMult = occupancy === 'commercial' ? 1.25 : 1.0
  const latentShare = zone.humid ? 0.25 : 0.12

  let totalSqft = 0
  let totalHeat = 0
  let totalCoolSensible = 0
  let totalCoolLatent = 0

  const roomResults: ManualJRoomResult[] = []

  for (const r of rooms) {
    if (r.areaSqft <= 1) continue
    const cat = r.category.toLowerCase()
    const isUnconditioned =
      /garage|porch|patio|deck|exterior|attic|pool|swimming|piscine|piscina|terrace|balcon|yard|garden|lanai|courtyard|driveway/.test(
        cat,
      )
    if (isUnconditioned) continue

    const ceilingMult = Math.max(0.85, (r.ceilingHeightFt ?? 8.5) / 8.5)
    const baselineWinSqft = r.areaSqft * windowRatio
    // Base zone.coolingBtuPerSqft already includes typical baseline glazing & latent humidity;
    // only add excess solar gain when explicit windowSqft exceeds baseline glazing ratio.
    const excessWinSqft = typeof r.windowSqft === 'number' ? Math.max(0, r.windowSqft - baselineWinSqft) : 0
    const kitchenApplianceGain = /kitchen/.test(cat) ? 1200 : 0
    const bathGain = /bath/.test(cat) ? 350 : 0

    const heatBtuh = Math.round(r.areaSqft * zone.heatingBtuPerSqft * insFactor * ceilingMult * occupancyMult)
    const coolTotal = Math.round(
      (r.areaSqft * zone.coolingBtuPerSqft * insFactor * ceilingMult +
        excessWinSqft * 35 +
        kitchenApplianceGain +
        bathGain) *
        occupancyMult,
    )
    const coolLatent = Math.round(coolTotal * latentShare)
    const coolSensible = coolTotal - coolLatent

    totalSqft += r.areaSqft
    totalHeat += heatBtuh
    totalCoolSensible += coolSensible
    totalCoolLatent += coolLatent

    roomResults.push({
      roomId: r.id,
      roomName: r.name,
      areaSqft: round2(r.areaSqft),
      heatingBtuh: heatBtuh,
      coolingSensibleBtuh: coolSensible,
      coolingLatentBtuh: coolLatent,
      coolingTotalBtuh: coolTotal,
      designCfm: 0,
      recommendedRegisters: 1,
    })
  }

  const totalCoolingBtuh = totalCoolSensible + totalCoolLatent
  // Standard nominal HVAC tonnage increments (1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 5.0 ... up to commercial)
  const rawTons = Math.max(1.5, totalCoolingBtuh / 12000)
  const recommendedTons =
    rawTons <= 5.0 ? Math.ceil(rawTons * 2) / 2 : Math.ceil(rawTons)
  const coolingCfm = Math.round(recommendedTons * 400)
  // For heating-dominated cold climates, ensure design airflow keeps furnace temperature rise <= 55°F (below 70°F limit)
  const heatingCfm = totalHeat > 0 ? Math.ceil(totalHeat / (1.08 * 55) / 25) * 25 : 0
  const designTotalCfm = Math.max(coolingCfm, heatingCfm)

  // Prorate system airflow (400 CFM/ton) across rooms by dominant cooling/heating load
  const sumWeight = roomResults.reduce((s, r) => s + Math.max(r.coolingTotalBtuh, r.heatingBtuh), 0) || 1
  for (const rr of roomResults) {
    const share = Math.max(rr.coolingTotalBtuh, rr.heatingBtuh) / sumWeight
    rr.designCfm = Math.max(45, Math.round((designTotalCfm * share) / 5) * 5)
    rr.recommendedRegisters = Math.max(1, Math.min(4, Math.ceil(rr.designCfm / 145)))
  }

  return {
    climateZone,
    climateLabel: zone.label,
    occupancy,
    conditionedSqft: round2(totalSqft),
    wallR,
    atticR,
    insulationEffectiveness: insFactor <= 0.8 ? 'high' : insFactor >= 1.3 ? 'low' : 'medium',
    totalHeatingBtuh: totalHeat,
    totalCoolingSensibleBtuh: totalCoolSensible,
    totalCoolingLatentBtuh: totalCoolLatent,
    totalCoolingBtuh,
    recommendedTons,
    designTotalCfm,
    rooms: roomResults,
    codeRef: 'ACCA Manual J (8th Ed.) / IMC 312',
  }
}

/**
 * Huebscher's equation for rectangular-to-round equivalent duct diameter (inches):
 * d_e = 1.30 * (a * b)^0.625 / (a + b)^0.25
 */
export function rectangularEquivalentDiameterIn(widthIn: number, heightIn: number): number {
  const a = Math.max(2, widthIn)
  const b = Math.max(2, heightIn)
  return round2((1.3 * Math.pow(a * b, 0.625)) / Math.pow(a + b, 0.25))
}

/**
 * ASHRAE Fundamentals circular equivalent diameter for a flat-oval duct (inches):
 * d_e = 1.55 * A^0.625 / P^0.25, where A = pi*b^2/4 + b*(a - b) and P = pi*b + 2*(a - b).
 * Axis order does not matter (a = major axis, b = minor axis).
 */
export function flatOvalEquivalentDiameterIn(majorIn: number, minorIn: number): number {
  if (!Number.isFinite(majorIn) || majorIn <= 0) {
    throw new RangeError(`majorIn must be a positive finite number, got ${majorIn}`)
  }
  if (!Number.isFinite(minorIn) || minorIn <= 0) {
    throw new RangeError(`minorIn must be a positive finite number, got ${minorIn}`)
  }
  const a = Math.max(majorIn, minorIn)
  const b = Math.min(majorIn, minorIn)
  const area = (Math.PI * b * b) / 4 + b * (a - b)
  const perimeter = Math.PI * b + 2 * (a - b)
  return round2((1.55 * Math.pow(area, 0.625)) / Math.pow(perimeter, 0.25))
}

/**
 * Compute air velocity (FPM) and friction loss rate (" wc per 100 ft) using ACCA Manual D / ASHRAE Fundamentals
 * Darcy-Weisbach approximation for standard air (0.075 lb/ft3).
 */
export function calculateDuctHydraulics(params: {
  cfm: number
  shape: DuctShape
  diameterIn?: number
  widthIn?: number
  heightIn?: number
  material?: DuctMaterial
  system?: HvacDuctSystem
  isTrunk?: boolean
  isReturn?: boolean
  occupancy?: OccupancyType
}): {
  areaSqft: number
  velocityFpm: number
  maxVelocityFpm: number
  velocityOk: boolean
  equivalentDiameterIn: number
  frictionRateInWgPer100Ft: number
  codeRef: string
} {
  const {
    cfm,
    shape,
    diameterIn = 6,
    widthIn = 14,
    heightIn = 8,
    material = 'galvanized-sheet',
    system,
    isTrunk = false,
    isReturn = false,
    occupancy = 'residential',
  } = params

  const areaSqIn =
    shape === 'round' ? Math.PI * Math.pow(Math.max(2, diameterIn) / 2, 2) : Math.max(4, widthIn) * Math.max(4, heightIn)
  const areaSqft = areaSqIn / 144
  const velocityFpm = areaSqft > 0 ? Math.round(cfm / areaSqft) : 0
  const eqDiamIn = shape === 'round' ? Math.max(2, diameterIn) : rectangularEquivalentDiameterIn(widthIn, heightIn)

  const limits = MAX_DUCT_VELOCITY_FPM[occupancy]
  const maxVelocityFpm =
    system === 'exhaust-duct'
      ? limits.exhaust
      : system === 'fresh-air-erv'
        ? limits.freshAir
        : isReturn || system === 'return-trunk' || system === 'return-branch'
          ? isTrunk || system === 'return-trunk'
            ? limits.returnTrunk
            : limits.returnBranch
          : isTrunk || system === 'supply-trunk'
            ? limits.supplyTrunk
            : limits.supplyBranch

  // Roughness multiplier: galvanized sheet = 1.0, ductboard = 1.35, flex duct = 1.65 (ACCA Manual D)
  const roughMult =
    material === 'flex-r8' || material === 'flex-r6'
      ? 1.65
      : material === 'ductboard'
        ? 1.35
        : 1.0

  // ASHRAE / Manual D equal-friction fit: f_100 ≈ 0.109136 * Q^1.9 / d^5.02 * roughMult
  const frictionRate =
    cfm > 0
      ? round2(((0.109136 * Math.pow(cfm, 1.9)) / Math.pow(Math.max(3, eqDiamIn), 5.02)) * roughMult)
      : 0

  return {
    areaSqft: round2(areaSqft),
    velocityFpm,
    maxVelocityFpm,
    velocityOk: velocityFpm <= maxVelocityFpm,
    equivalentDiameterIn: eqDiamIn,
    frictionRateInWgPer100Ft: frictionRate,
    codeRef: 'ACCA Manual D / IMC 603',
  }
}

/**
 * Size a round or rectangular duct for a target airflow (CFM) honoring ACCA Manual D equal-friction
 * (<= 0.10" wc/100ft) and maximum quiet velocity caps.
 */
export function sizeDuctForCfm(params: {
  cfm: number
  shape?: DuctShape
  material?: DuctMaterial
  system?: HvacDuctSystem
  isTrunk?: boolean
  isReturn?: boolean
  occupancy?: OccupancyType
  maxHeightIn?: number
  targetFrictionRate?: number
}): {
  shape: DuctShape
  diameterIn: number
  widthIn: number
  heightIn: number
  velocityFpm: number
  frictionRateInWgPer100Ft: number
  compliant: boolean
  exceedsMaxSize: boolean
  codeRef: string
} {
  const {
    cfm,
    shape = 'round',
    material = 'galvanized-sheet',
    system,
    isTrunk = false,
    isReturn = false,
    occupancy = 'residential',
    maxHeightIn = 8,
    targetFrictionRate = 0.1,
  } = params

  const safeCfm = Math.max(30, cfm)

  if (shape === 'round') {
    for (const d of ROUND_DUCT_SIZES_IN) {
      const hyd = calculateDuctHydraulics({
        cfm: safeCfm,
        shape: 'round',
        diameterIn: d,
        material,
        system,
        isTrunk,
        isReturn,
        occupancy,
      })
      if (hyd.velocityOk && hyd.frictionRateInWgPer100Ft <= targetFrictionRate * 1.15) {
        return {
          shape: 'round',
          diameterIn: d,
          widthIn: d,
          heightIn: d,
          velocityFpm: hyd.velocityFpm,
          frictionRateInWgPer100Ft: hyd.frictionRateInWgPer100Ft,
          compliant: true,
          exceedsMaxSize: false,
          codeRef: hyd.codeRef,
        }
      }
    }
    const maxD = ROUND_DUCT_SIZES_IN[ROUND_DUCT_SIZES_IN.length - 1]!
    const hyd = calculateDuctHydraulics({ cfm: safeCfm, shape: 'round', diameterIn: maxD, material, system, isTrunk, isReturn, occupancy })
    return {
      shape: 'round',
      diameterIn: maxD,
      widthIn: maxD,
      heightIn: maxD,
      velocityFpm: hyd.velocityFpm,
      frictionRateInWgPer100Ft: hyd.frictionRateInWgPer100Ft,
      compliant: hyd.velocityOk,
      exceedsMaxSize: !hyd.velocityOk,
      codeRef: hyd.codeRef,
    }
  }

  // Rectangular trunk sizing (prefer height <= maxHeightIn, step width in 2" increments, aspect ratio <= 4:1 per Manual D;
  // step height up in 2" increments if airflow exceeds what maxHeightIn can carry quietly).
  // Large commercial RTU trunks (>4,000 CFM, e.g. supermarkets) allow up to 72"x36".
  const baseHeight = Math.max(6, Math.min(14, Math.floor(maxHeightIn / 2) * 2))
  const maxHeightLimit = occupancy === 'commercial' ? 36 : 24
  const maxWidthCap = occupancy === 'commercial' ? 72 : 48
  for (let height = baseHeight; height <= maxHeightLimit; height += 2) {
    const maxW = Math.min(maxWidthCap, height * 4)
    for (let width = Math.max(8, height); width <= maxW; width += 2) {
      const hyd = calculateDuctHydraulics({
        cfm: safeCfm,
        shape: 'rectangular',
        widthIn: width,
        heightIn: height,
        material,
        system,
        isTrunk,
        isReturn,
        occupancy,
      })
      if (hyd.velocityOk && hyd.frictionRateInWgPer100Ft <= targetFrictionRate * 1.15) {
        return {
          shape: 'rectangular',
          diameterIn: Math.ceil(hyd.equivalentDiameterIn),
          widthIn: width,
          heightIn: height,
          velocityFpm: hyd.velocityFpm,
          frictionRateInWgPer100Ft: hyd.frictionRateInWgPer100Ft,
          compliant: true,
          exceedsMaxSize: false,
          codeRef: hyd.codeRef,
        }
      }
    }
  }

  const fallbackW = occupancy === 'commercial' ? 72 : 48
  const fallbackH = occupancy === 'commercial' ? 36 : 24
  const hyd = calculateDuctHydraulics({
    cfm: safeCfm,
    shape: 'rectangular',
    widthIn: fallbackW,
    heightIn: fallbackH,
    material,
    system,
    isTrunk,
    isReturn,
    occupancy,
  })
  return {
    shape: 'rectangular',
    diameterIn: Math.ceil(hyd.equivalentDiameterIn),
    widthIn: fallbackW,
    heightIn: fallbackH,
    velocityFpm: hyd.velocityFpm,
    frictionRateInWgPer100Ft: hyd.frictionRateInWgPer100Ft,
    compliant: hyd.velocityOk,
    exceedsMaxSize: !hyd.velocityOk,
    codeRef: hyd.codeRef,
  }
}

/**
 * Size HVAC equipment specifications (ACCA Manual S, SEER2/HSPF2, NEC 440 MCA/MOP breaker, refrigerant lineset).
 */
export function sizeHvacEquipment(params: {
  coolingTons: number
  heatingBtuh: number
  systemType?: HvacSystemType
  refrigerant?: RefrigerantType
  climateZone?: ClimateZone
}): {
  coolingTons: number
  coolingBtuh: number
  heatingOutputBtuh: number
  furnaceInputBtuh: number
  minSeer2: number
  minHspf2: number
  condenserBreakerAmps: number
  airHandlerBreakerAmps: number
  liquidLineIn: string
  suctionLineIn: string
  maxLinesetEquivFt: number
  refrigerant: RefrigerantType
  condenserPadIn: string
  thermostatCable: '18/8' | '18/5'
  codeRef: string
} {
  const {
    coolingTons,
    heatingBtuh,
    systemType = 'split-heat-pump',
    refrigerant = 'R-454B',
    climateZone = '4A',
  } = params

  const tons = Math.max(1.5, coolingTons)
  const isSouth = climateZone.startsWith('1') || climateZone.startsWith('2') || climateZone.startsWith('3')
  const minSeer2 = isSouth ? (tons < 3.75 ? 15.2 : 14.3) : 14.3
  const minHspf2 = 7.5
  const coolingBtuh = Math.round(tons * 12000)

  // Standard residential/light-commercial condenser MOP breaker sizing (NEC 440.22 / 440.32)
  const condenserBreakerAmps =
    tons <= 2.0 ? 25 : tons <= 3.0 ? 35 : tons <= 4.0 ? 45 : tons <= 5.0 ? 60 : Math.min(125, Math.ceil((tons * 12) / 10) * 10)

  // Electric air handler backup heat-strip kit (5/10/15/20 kW) vs gas furnace blower (120V 15A)
  const airHandlerBreakerAmps =
    systemType === 'split-gas-furnace'
      ? 15
      : tons <= 2.5
        ? 40
        : tons <= 3.5
          ? 60
          : tons <= 5.0
            ? 90
            : 125

  // Furnace input capacity (96% AFUE, rounded to standard 20 kBTU/h steps)
  const furnaceInputBtuh =
    systemType === 'split-gas-furnace'
      ? Math.max(40000, Math.ceil((heatingBtuh / 0.96) / 20000) * 20000)
      : 0

  const lineset =
    REFRIGERANT_LINESET_TABLE.find((r) => tons <= r.maxTons) ??
    REFRIGERANT_LINESET_TABLE[REFRIGERANT_LINESET_TABLE.length - 1]!

  return {
    coolingTons: tons,
    coolingBtuh,
    heatingOutputBtuh: systemType === 'split-gas-furnace' ? Math.round(furnaceInputBtuh * 0.96) : coolingBtuh,
    furnaceInputBtuh,
    minSeer2,
    minHspf2,
    condenserBreakerAmps,
    airHandlerBreakerAmps,
    liquidLineIn: lineset.liquidIn,
    suctionLineIn: lineset.suctionIn,
    maxLinesetEquivFt: lineset.maxEquivLengthFt,
    refrigerant,
    condenserPadIn: tons <= 3.0 ? '30" x 30"' : '36" x 36"',
    thermostatCable: systemType === 'split-heat-pump' ? '18/8' : '18/5',
    codeRef: 'ACCA Manual S / DOE 2023 SEER2 / NEC Art. 440',
  }
}

/**
 * ASHRAE 62.2 / IMC 403.3 whole-house mechanical ventilation & local spot exhaust requirements.
 */
export function calculateAshrae622Ventilation(params: {
  conditionedSqft: number
  bedrooms: number
  bathrooms: number
  hasKitchen?: boolean
}): {
  continuousFreshAirCfm: number
  bathExhaustCfmEach: number
  kitchenExhaustCfm: number
  recommendedErvCfm: number
  codeRef: string
} {
  const { conditionedSqft, bedrooms, bathrooms, hasKitchen = true } = params
  // ASHRAE 62.2-2022: Q_tot = 0.03 * A_floor + 7.5 * (N_br + 1)
  const continuousFreshAirCfm = Math.max(
    30,
    Math.ceil((0.03 * conditionedSqft + 7.5 * (Math.max(1, bedrooms) + 1)) / 5) * 5,
  )
  return {
    continuousFreshAirCfm,
    bathExhaustCfmEach: bathrooms > 0 ? 50 : 0, // 50 CFM intermittent or 20 CFM continuous (IMC Table 403.3.1.1)
    kitchenExhaustCfm: hasKitchen ? 100 : 0, // 100 CFM intermittent range hood (ASHRAE 62.2)
    recommendedErvCfm: Math.max(70, Math.ceil((continuousFreshAirCfm * 1.25) / 10) * 10),
    codeRef: 'ASHRAE 62.2 / IMC Table 403.3.1.1',
  }
}

export type Ashrae621SpaceCategory =
  | 'office'
  | 'conference'
  | 'retail'
  | 'classroom'
  | 'dining'
  | 'lobby'
  | 'gym'
  | 'warehouse'
  | 'corridor'
  | 'storage'

export type Ashrae621RateSpec = {
  /** People outdoor air rate (CFM/person), ASHRAE 62.1 Table 6-1. */
  rpCfmPerPerson: number
  /** Area outdoor air rate (CFM/sq ft), ASHRAE 62.1 Table 6-1. */
  raCfmPerSqft: number
  /** Default occupant density (people per 1,000 sq ft), ASHRAE 62.1 Table 6-1. */
  defaultDensityPer1000Sqft: number
}

export const ASHRAE_62_1_SPACE_VENTILATION_TABLE: Readonly<Record<Ashrae621SpaceCategory, Ashrae621RateSpec>> = {
  office: { rpCfmPerPerson: 5, raCfmPerSqft: 0.06, defaultDensityPer1000Sqft: 5 },
  conference: { rpCfmPerPerson: 5, raCfmPerSqft: 0.06, defaultDensityPer1000Sqft: 50 },
  retail: { rpCfmPerPerson: 7.5, raCfmPerSqft: 0.12, defaultDensityPer1000Sqft: 15 },
  classroom: { rpCfmPerPerson: 10, raCfmPerSqft: 0.12, defaultDensityPer1000Sqft: 35 },
  dining: { rpCfmPerPerson: 7.5, raCfmPerSqft: 0.18, defaultDensityPer1000Sqft: 70 },
  lobby: { rpCfmPerPerson: 5, raCfmPerSqft: 0.06, defaultDensityPer1000Sqft: 10 },
  gym: { rpCfmPerPerson: 20, raCfmPerSqft: 0.18, defaultDensityPer1000Sqft: 7 },
  warehouse: { rpCfmPerPerson: 10, raCfmPerSqft: 0.06, defaultDensityPer1000Sqft: 0 },
  corridor: { rpCfmPerPerson: 0, raCfmPerSqft: 0.06, defaultDensityPer1000Sqft: 0 },
  storage: { rpCfmPerPerson: 0, raCfmPerSqft: 0.12, defaultDensityPer1000Sqft: 0 },
}

export type Ashrae621SpaceInput = {
  id: string
  name?: string
  category: Ashrae621SpaceCategory
  areaSqft: number
  /** Optional explicit occupant count Pz; defaults to ceil(areaSqft * density / 1000). */
  occupants?: number
  /** Zone air distribution effectiveness Ez (default 0.8 for ceiling supply of warm/cool air). */
  ez?: number
}

export type Ashrae621SpaceResult = {
  id: string
  name: string
  category: Ashrae621SpaceCategory
  areaSqft: number
  occupants: number
  rpCfmPerPerson: number
  raCfmPerSqft: number
  ez: number
  /** Breathing-zone outdoor airflow Vbz = Rp*Pz + Ra*Az (CFM). */
  vbzCfm: number
  /** Zone outdoor airflow Voz = Vbz / Ez (CFM). */
  vozCfm: number
}

/**
 * ASHRAE 62.1-2022 Table 6-1 commercial breathing-zone ventilation procedure:
 *   Vbz = Rp * Pz + Ra * Az
 *   Voz = Vbz / Ez
 */
export function calculateAshrae621Ventilation(params: {
  spaces: ReadonlyArray<Ashrae621SpaceInput>
  defaultEz?: number
}): {
  spaces: Ashrae621SpaceResult[]
  totalVbzCfm: number
  totalVozCfm: number
  totalOccupants: number
  codeRef: string
} {
  const defaultEz = params.defaultEz ?? 0.8
  if (!Number.isFinite(defaultEz) || defaultEz <= 0) {
    throw new RangeError(`defaultEz must be > 0, got ${defaultEz}`)
  }

  const results: Ashrae621SpaceResult[] = []
  let totalVbz = 0
  let totalVoz = 0
  let totalOccupants = 0

  for (const space of params.spaces) {
    if (!Number.isFinite(space.areaSqft) || space.areaSqft < 0) {
      throw new RangeError(`Space ${space.id} areaSqft must be >= 0, got ${space.areaSqft}`)
    }
    const ez = space.ez ?? defaultEz
    if (!Number.isFinite(ez) || ez <= 0) {
      throw new RangeError(`Space ${space.id} ez must be > 0, got ${ez}`)
    }
    const spec = ASHRAE_62_1_SPACE_VENTILATION_TABLE[space.category]
    if (space.occupants !== undefined && (!Number.isFinite(space.occupants) || space.occupants < 0)) {
      throw new RangeError(`Space ${space.id} occupants must be finite and >= 0, got ${space.occupants}`)
    }
    const occupants =
      space.occupants !== undefined
        ? Math.round(space.occupants)
        : spec.defaultDensityPer1000Sqft > 0 && space.areaSqft > 0
          ? Math.ceil((space.areaSqft * spec.defaultDensityPer1000Sqft) / 1000)
          : 0
    const vbzCfm = round2(spec.rpCfmPerPerson * occupants + spec.raCfmPerSqft * space.areaSqft)
    const vozCfm = round2(vbzCfm / ez)

    totalVbz += vbzCfm
    totalVoz += vozCfm
    totalOccupants += occupants

    results.push({
      id: space.id,
      name: space.name ?? space.id,
      category: space.category,
      areaSqft: round2(space.areaSqft),
      occupants,
      rpCfmPerPerson: spec.rpCfmPerPerson,
      raCfmPerSqft: spec.raCfmPerSqft,
      ez,
      vbzCfm,
      vozCfm,
    })
  }

  return {
    spaces: results,
    totalVbzCfm: round2(totalVbz),
    totalVozCfm: round2(totalVoz),
    totalOccupants,
    codeRef: 'ASHRAE 62.1-2022 Table 6-1 / IMC Table 403.3.1.1',
  }
}

export type EnvelopeAssemblyClass =
  | 'wall-mass'
  | 'wall-steel-frame'
  | 'wall-wood-frame'
  | 'wall-metal-building'
  | 'wall-below-grade'
  | 'roof-above-deck'
  | 'roof-attic'
  | 'roof-metal-building'
  | 'slab-on-grade-unheated'
  | 'slab-on-grade-heated'
  | 'fenestration-vertical'
  | 'fenestration-skylight'
  | 'door-opaque'
  | 'door-glass'

export type EnvelopeAssemblyDefaults = {
  /** ASHRAE 90.1-2019 prescriptive maximum U-factor, BTU/(h*ft^2*degF) (`0` for slab-on-grade; use `fFactorBtuHrFtF`). */
  uValueBtuHrFt2F: number
  /** ASHRAE 90.1-2019 Table 5.5 perimeter F-factor, BTU/(h*ft*degF), for slab-on-grade assemblies. */
  fFactorBtuHrFtF?: number
  /** Solar heat gain coefficient (fenestration and glass doors only). */
  shgc?: number
}

const ASHRAE_90_1_ZONE_INDEX: Readonly<Record<ClimateZone, number>> = {
  '1A': 0,
  '2A': 1,
  '2B': 1,
  '3A': 2,
  '3B': 2,
  '3C': 2,
  '4A': 3,
  '4B': 3,
  '4C': 3,
  '5A': 4,
  '5B': 4,
  '6A': 5,
  '6B': 5,
  '7': 6,
}

const ASHRAE_90_1_U_FACTORS: Readonly<Record<EnvelopeAssemblyClass, readonly number[]>> = {
  'wall-mass': [0.58, 0.151, 0.123, 0.104, 0.09, 0.08, 0.071],
  'wall-steel-frame': [0.124, 0.084, 0.084, 0.064, 0.064, 0.064, 0.052],
  'wall-wood-frame': [0.089, 0.089, 0.064, 0.064, 0.051, 0.051, 0.051],
  'wall-metal-building': [0.079, 0.079, 0.079, 0.052, 0.052, 0.052, 0.052],
  'wall-below-grade': [0.119, 0.119, 0.119, 0.092, 0.092, 0.075, 0.075],
  'roof-above-deck': [0.048, 0.039, 0.039, 0.032, 0.032, 0.032, 0.028],
  'roof-attic': [0.027, 0.027, 0.021, 0.021, 0.021, 0.021, 0.021],
  'roof-metal-building': [0.055, 0.055, 0.044, 0.035, 0.035, 0.031, 0.029],
  // Slab-on-grade uses ASHRAE 90.1 Table 5.5 perimeter F-factors (BTU/(h*ft*degF)); areal U-factor is 0 so callers
  // cannot accidentally multiply linear F-factors by planar floor area. Use `fFactorBtuHrFtF` for slab assemblies.
  'slab-on-grade-unheated': [0, 0, 0, 0, 0, 0, 0],
  'slab-on-grade-heated': [0, 0, 0, 0, 0, 0, 0],
  'fenestration-vertical': [0.5, 0.5, 0.46, 0.38, 0.38, 0.36, 0.29],
  'fenestration-skylight': [0.75, 0.65, 0.55, 0.5, 0.5, 0.5, 0.5],
  'door-opaque': [0.61, 0.61, 0.61, 0.37, 0.37, 0.37, 0.37],
  'door-glass': [0.5, 0.5, 0.46, 0.38, 0.38, 0.36, 0.29],
}

const ASHRAE_90_1_SLAB_F_FACTORS: Partial<Readonly<Record<EnvelopeAssemblyClass, readonly number[]>>> = {
  'slab-on-grade-unheated': [0.73, 0.73, 0.73, 0.52, 0.52, 0.51, 0.51],
  'slab-on-grade-heated': [1.02, 1.02, 1.02, 0.84, 0.84, 0.68, 0.68],
}

const ASHRAE_90_1_SHGC: Partial<Readonly<Record<EnvelopeAssemblyClass, readonly number[]>>> = {
  'fenestration-vertical': [0.22, 0.22, 0.24, 0.36, 0.38, 0.4, 0.45],
  'fenestration-skylight': [0.35, 0.35, 0.35, 0.4, 0.4, 0.4, 0.45],
  'door-glass': [0.22, 0.22, 0.24, 0.36, 0.38, 0.4, 0.45],
}

/** Peak horizontal solar irradiance for flat skylights, BTU/(h*ft^2). */
const HORIZONTAL_SKYLIGHT_SOLAR_PEAK_BTUH_PER_SQFT = 250

const ORIENTATION_SOLAR_PEAK_BTUH_PER_SQFT = {
  N: 110,
  NE: 165,
  E: 235,
  SE: 200,
  S: 180,
  SW: 200,
  W: 235,
  NW: 165,
} as const

export type SolarOrientationBucket = keyof typeof ORIENTATION_SOLAR_PEAK_BTUH_PER_SQFT

/** Resolve ASHRAE 90.1-2019 prescriptive U-factor (or slab F-factor) and SHGC for an assembly class and climate zone. */
export function getAshrae901AssemblyDefaults(
  assemblyClass: EnvelopeAssemblyClass,
  climateZone: ClimateZone,
): EnvelopeAssemblyDefaults {
  const idx = ASHRAE_90_1_ZONE_INDEX[climateZone]
  const uValueBtuHrFt2F = ASHRAE_90_1_U_FACTORS[assemblyClass][idx]!
  const fFactorBtuHrFtF = ASHRAE_90_1_SLAB_F_FACTORS[assemblyClass]?.[idx]
  const shgc = ASHRAE_90_1_SHGC[assemblyClass]?.[idx]
  return {
    uValueBtuHrFt2F,
    ...(fFactorBtuHrFtF !== undefined ? { fFactorBtuHrFtF } : {}),
    ...(shgc !== undefined ? { shgc } : {}),
  }
}

/** Map azimuth degrees (0 = North, 90 = East, 180 = South, 270 = West) to an 8-point solar compass bucket. */
export function resolveSolarOrientationBucket(orientationDegrees: number): SolarOrientationBucket {
  if (!Number.isFinite(orientationDegrees)) {
    throw new RangeError(`orientationDegrees must be finite, got ${orientationDegrees}`)
  }
  const buckets: readonly SolarOrientationBucket[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  const normalized = ((orientationDegrees % 360) + 360) % 360
  return buckets[Math.round(normalized / 45) % buckets.length]!
}

export type EnvelopeSurfaceInput = {
  assemblyClass: EnvelopeAssemblyClass
  areaSqft: number
  /** Exposed slab edge length in linear feet (used with ASHRAE 90.1 Table 5.5 perimeter F-factor for slab-on-grade). */
  exposedPerimeterFt?: number
  exposure?: 'external' | 'external-earth'
  /** Optional azimuth in degrees (0 = N, 90 = E, 180 = S, 270 = W) for vertical glazing solar gain. */
  orientationDegrees?: number
  /** Optional override U-factor in BTU/(h*ft^2*degF), or F-factor in BTU/(h*ft*degF) for slab-on-grade. */
  uValueOverride?: number
  /** Optional override SHGC (0..1) for fenestration/glass doors. */
  shgcOverride?: number
}

export type EnvelopeAndSolarLoadResult = {
  conductionBtuh: number
  solarBtuh: number
  totalEnvelopeBtuh: number
  breakdownByAssembly: Record<string, { conductionBtuh: number; solarBtuh: number }>
  codeRef: string
}

/**
 * Steady-state ASHRAE 90.1 envelope conduction (`q = U * A * deltaT`, or `F * P * deltaT`
 * for slab-on-grade assemblies) and orientation-aware solar glazing heat gain
 * (`A * SHGC * peakSolarByDirection`, or horizontal peak irradiance for flat skylights).
 */
export function calculateEnvelopeAndSolarLoad(params: {
  climateZone: ClimateZone
  coolingDeltaTF: number
  earthDeltaTF?: number
  surfaces: ReadonlyArray<EnvelopeSurfaceInput>
}): EnvelopeAndSolarLoadResult {
  if (!Number.isFinite(params.coolingDeltaTF) || params.coolingDeltaTF < 0) {
    throw new RangeError(`coolingDeltaTF must be finite and >= 0, got ${params.coolingDeltaTF}`)
  }
  if (params.earthDeltaTF !== undefined && !Number.isFinite(params.earthDeltaTF)) {
    throw new RangeError(`earthDeltaTF must be finite, got ${params.earthDeltaTF}`)
  }
  const earthDeltaTF = Math.max(0, params.earthDeltaTF ?? 0)
  const rawByAssembly = new Map<string, { conductionBtuh: number; solarBtuh: number }>()

  for (const surface of params.surfaces) {
    if (!Number.isFinite(surface.areaSqft) || surface.areaSqft < 0) {
      throw new RangeError(`Surface ${surface.assemblyClass} areaSqft must be >= 0, got ${surface.areaSqft}`)
    }
    if (
      surface.exposedPerimeterFt !== undefined &&
      (!Number.isFinite(surface.exposedPerimeterFt) || surface.exposedPerimeterFt < 0)
    ) {
      throw new RangeError(
        `Surface ${surface.assemblyClass} exposedPerimeterFt must be finite and >= 0, got ${surface.exposedPerimeterFt}`,
      )
    }
    if (
      surface.uValueOverride !== undefined &&
      (!Number.isFinite(surface.uValueOverride) || surface.uValueOverride < 0)
    ) {
      throw new RangeError(
        `Surface ${surface.assemblyClass} uValueOverride must be finite and >= 0, got ${surface.uValueOverride}`,
      )
    }
    if (
      surface.shgcOverride !== undefined &&
      (!Number.isFinite(surface.shgcOverride) || surface.shgcOverride < 0 || surface.shgcOverride > 1)
    ) {
      throw new RangeError(
        `Surface ${surface.assemblyClass} shgcOverride must be finite in [0, 1], got ${surface.shgcOverride}`,
      )
    }
    if (surface.areaSqft === 0 && (surface.exposedPerimeterFt ?? 0) === 0) continue

    const defaults = getAshrae901AssemblyDefaults(surface.assemblyClass, params.climateZone)
    const isSlab = defaults.fFactorBtuHrFtF !== undefined
    const exposure = surface.exposure ?? (isSlab ? 'external-earth' : 'external')
    const deltaT = exposure === 'external-earth' ? earthDeltaTF : params.coolingDeltaTF

    let qCond: number
    if (isSlab) {
      const fFactor = surface.uValueOverride ?? defaults.fFactorBtuHrFtF!
      const perimeterFt = surface.exposedPerimeterFt ?? (surface.areaSqft > 0 ? 4 * Math.sqrt(surface.areaSqft) : 0)
      qCond = fFactor * perimeterFt * deltaT
    } else {
      const uVal = surface.uValueOverride ?? defaults.uValueBtuHrFt2F
      qCond = uVal * surface.areaSqft * deltaT
    }

    const shgc = surface.shgcOverride ?? defaults.shgc
    let qSolar = 0
    if (shgc !== undefined && surface.areaSqft > 0) {
      if (surface.assemblyClass === 'fenestration-skylight' && surface.orientationDegrees === undefined) {
        qSolar = surface.areaSqft * shgc * HORIZONTAL_SKYLIGHT_SOLAR_PEAK_BTUH_PER_SQFT
      } else if (surface.orientationDegrees !== undefined) {
        const bucket = resolveSolarOrientationBucket(surface.orientationDegrees)
        qSolar = surface.areaSqft * shgc * ORIENTATION_SOLAR_PEAK_BTUH_PER_SQFT[bucket]
      }
    }

    const entry = rawByAssembly.get(surface.assemblyClass) ?? { conductionBtuh: 0, solarBtuh: 0 }
    entry.conductionBtuh += qCond
    entry.solarBtuh += qSolar
    rawByAssembly.set(surface.assemblyClass, entry)
  }

  const breakdownByAssembly: Record<string, { conductionBtuh: number; solarBtuh: number }> = {}
  let totalConduction = 0
  let totalSolar = 0
  for (const [key, entry] of rawByAssembly.entries()) {
    const cond = round2(entry.conductionBtuh)
    const sol = round2(entry.solarBtuh)
    breakdownByAssembly[key] = { conductionBtuh: cond, solarBtuh: sol }
    totalConduction += cond
    totalSolar += sol
  }
  const roundedConduction = round2(totalConduction)
  const roundedSolar = round2(totalSolar)

  return {
    conductionBtuh: roundedConduction,
    solarBtuh: roundedSolar,
    totalEnvelopeBtuh: round2(roundedConduction + roundedSolar),
    breakdownByAssembly,
    codeRef: 'ASHRAE 90.1-2019 Tables 5.5-1..7 / ASHRAE Fundamentals',
  }
}

/**
 * IECC Building Envelope & Insulation Takeoff (distilled from `climacore/ai/insulation-calculator.js`).
 */
export type InsulationTakeoffResult = {
  climateZone: ClimateZone
  wallRValue: string
  atticRValue: string
  wallNetSqft: number
  wallBattRolls: number
  atticSqft: number
  blownInBags: number
  rimJoistBoardFt: number
  sprayFoamKits: number
  expandingFoamCans: number
  acousticCaulkTubes: number
  vaporBarrierRolls: number
  codeRef: string
}

export function calculateIeccInsulationTakeoff(params: {
  conditionedSqft: number
  exteriorWallSqft: number
  perimeterLf: number
  climateZone?: ClimateZone
  hasCrawlspace?: boolean
  mepPenetrationCount?: number
}): InsulationTakeoffResult {
  const {
    conditionedSqft,
    exteriorWallSqft,
    perimeterLf,
    climateZone = '4A',
    hasCrawlspace = false,
    mepPenetrationCount = 24,
  } = params

  const zone = CLIMATE_ZONES[climateZone] ?? CLIMATE_ZONES['4A']
  const wallR = zone.ieccWallR
  const atticR = zone.ieccAtticR

  // Batt roll coverage (sqft/roll at 15" width with 5% waste)
  const battCoverage = wallR >= 20 ? 40 : 49
  const wallNetSqft = round2(Math.max(0, exteriorWallSqft * 0.85))
  const wallBattRolls = Math.ceil((wallNetSqft / battCoverage) * 1.05)

  // Blown-in cellulose coverage (sqft/bag)
  const blownCoverage = atticR >= 60 ? 26 : atticR >= 49 ? 31 : atticR >= 38 ? 40 : 53
  const atticSqft = round2(Math.max(0, conditionedSqft))
  const blownInBags = Math.ceil(atticSqft / blownCoverage)

  // Rim joist closed-cell spray foam (2" thick, 10" rim height, 600 bd-ft/kit)
  const rimJoistSqft = perimeterLf * (10 / 12)
  const rimJoistBoardFt = round2(rimJoistSqft * 2)
  const sprayFoamKits = rimJoistBoardFt > 0 ? Math.ceil(rimJoistBoardFt / 600) : 0
  const expandingFoamCans = Math.max(2, Math.ceil(mepPenetrationCount / 15))
  const acousticCaulkTubes = Math.max(2, Math.ceil((perimeterLf * 2) / 30))
  const vaporBarrierRolls = hasCrawlspace ? Math.ceil((conditionedSqft * 1.1) / 1000) : 0

  return {
    climateZone,
    wallRValue: `R-${wallR}`,
    atticRValue: `R-${atticR}`,
    wallNetSqft,
    wallBattRolls,
    atticSqft,
    blownInBags,
    rimJoistBoardFt,
    sprayFoamKits,
    expandingFoamCans,
    acousticCaulkTubes,
    vaporBarrierRolls,
    codeRef: 'IECC Table R402.1.3',
  }
}
