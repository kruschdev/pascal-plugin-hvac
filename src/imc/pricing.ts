/**
 * Pure Priced HVAC & IECC Insulation BOM Takeoff & CSV Export (`src/imc/pricing.ts`).
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import {
  type BomCostScope,
  type PascalBomFragment,
  createBomLine,
  slugifyBomSku,
  applyCallerInjectedPartsToFragment,
  type CallerInjectedPart,
} from '@kruschdev/pascal-mep-kernel/bom'
import type { SceneNodeLike } from './framing-interop'
import { type HvacSchedule, buildHvacSchedule } from './schedule'
import {
  type ClimateZone,
  type CodeEdition,
  type DuctMaterial,
  HVAC_EQUIPMENT_SPECS,
  type HvacEquipmentKind,
  type HvacPlenumKind,
  type HvacTerminalKind,
  type OccupancyType,
  round2,
} from './tables'

export type HvacPricingOptions = {
  laborRateUsd?: number
  materialMarkupPct?: number
  salesTaxPct?: number
  codeEdition?: CodeEdition
  climateZone?: ClimateZone
  occupancy?: OccupancyType
  includeInsulation?: boolean
  /** Optional precomputed schedule to avoid redundant scene scans. */
  schedule?: HvacSchedule
}

export type HvacBomLine = {
  category: 'Equipment' | 'Plenums' | 'Ductwork & Linesets' | 'Terminals & Controls' | 'Fittings & Accessories' | 'IECC Insulation'
  item: string
  unit: string
  quantity: number
  unitMaterialUsd: number
  materialUsd: number
  laborHours: number
  laborUsd: number
  totalUsd: number
  nodeIds?: string[]
}

export type HvacBomResult = {
  lines: HvacBomLine[]
  subtotalMaterialUsd: number
  markupUsd: number
  taxUsd: number
  subtotalLaborUsd: number
  totalLaborHours: number
  grandTotalUsd: number
}

const EQUIPMENT_PRICES: Readonly<Record<HvacEquipmentKind, { mat: number; hrs: number; label: string }>> = {
  'heat-pump-condenser': { mat: 2850, hrs: 8.0, label: 'Split Heat Pump Condenser (SEER2)' },
  'ac-condenser': { mat: 2250, hrs: 7.5, label: 'Split AC Condenser (SEER2)' },
  'air-handler': { mat: 1850, hrs: 7.0, label: 'Variable-Speed Air Handler w/ A-Coil & Heat Kit' },
  'gas-furnace-96': { mat: 2450, hrs: 9.0, label: '96% AFUE Condensing Gas Furnace + Evaporator Coil' },
  'gas-furnace-80': { mat: 1950, hrs: 8.0, label: '80% AFUE Gas Furnace + Evaporator Coil' },
  'rooftop-package-unit': { mat: 5400, hrs: 14.0, label: 'Packaged Rooftop Unit (RTU) + Curb' },
  'mini-split-outdoor': { mat: 2400, hrs: 6.5, label: 'Inverter Multi-Zone Mini-Split Outdoor Heat Pump' },
  'mini-split-indoor': { mat: 680, hrs: 3.0, label: 'Ductless Mini-Split Wall Evaporator Head' },
  'erv-ventilator': { mat: 1150, hrs: 4.5, label: 'ASHRAE 62.2 Energy Recovery Ventilator (ERV)' },
  'dehumidifier-whole-house': { mat: 1650, hrs: 4.0, label: 'Whole-House Ducted Dehumidifier' },
  'bath-exhaust-fan': { mat: 145, hrs: 1.5, label: 'Ultra-Quiet Bath Exhaust Fan (80 CFM)' },
  'range-hood': { mat: 320, hrs: 2.5, label: 'Vented Kitchen Range Exhaust Hood' },
}

const PLENUM_PRICES: Readonly<Record<HvacPlenumKind, { mat: number; hrs: number; label: string }>> = {
  'supply-plenum': { mat: 195, hrs: 2.0, label: 'Insulated Sheet-Metal Supply Plenum' },
  'return-plenum': { mat: 185, hrs: 2.0, label: 'Insulated Sheet-Metal Return Plenum + Filter Rack' },
  'mixing-box': { mat: 240, hrs: 2.5, label: 'Outdoor Air / Return Mixing Box' },
  'zone-damper-manifold': { mat: 540, hrs: 3.5, label: 'Motorized Multi-Zone Damper Trunk Manifold' },
}

const TERMINAL_PRICES: Readonly<Record<HvacTerminalKind, { mat: number; hrs: number; label: string }>> = {
  'supply-floor-register': { mat: 28, hrs: 0.4, label: '4x10 Steel Floor Supply Register + Boot' },
  'supply-ceiling-diffuser': { mat: 36, hrs: 0.5, label: 'Ceiling 4-Way Diffuser + Insulated Boot' },
  'supply-wall-register': { mat: 32, hrs: 0.45, label: 'High-Sidewall Supply Register + Stack Boot' },
  'return-grille': { mat: 78, hrs: 0.75, label: 'Filter-Back Return Air Grille + Plenum Box' },
  'transfer-grille': { mat: 42, hrs: 0.5, label: 'Bedroom Return Air Transfer Grille' },
  'exhaust-grille': { mat: 24, hrs: 0.35, label: 'Exhaust Air Grille' },
  'fresh-air-intake': { mat: 48, hrs: 0.75, label: 'Exterior Weatherproof Fresh-Air Intake Hood' },
  'mini-split-wall-head': { mat: 680, hrs: 3.0, label: 'Mini-Split Wall Head + Mounting Plate' },
  'smart-thermostat': { mat: 215, hrs: 1.25, label: 'Smart Wi-Fi Heat Pump Thermostat + 18/8 Wire' },
  'zone-sensor': { mat: 55, hrs: 0.35, label: 'Remote Room Temperature / RH Sensor' },
}

function ductUnitPricing(material: DuctMaterial, isRect: boolean): {
  unit: string
  unitFt: number
  matPerUnit: number
  hrsPer100Ft: number
} {
  if (material === 'insulated-copper') return { unit: '25 ft coil', unitFt: 25, matPerUnit: 185, hrsPer100Ft: 9.0 }
  if (material === 'pvc-condensate') return { unit: '10 ft stick', unitFt: 10, matPerUnit: 10, hrsPer100Ft: 4.0 }
  if (material === 'flex-r8') return { unit: '25 ft bag', unitFt: 25, matPerUnit: 68, hrsPer100Ft: 5.5 }
  if (material === 'flex-r6') return { unit: '25 ft bag', unitFt: 25, matPerUnit: 54, hrsPer100Ft: 5.0 }
  if (material === 'ductboard') return { unit: '40 sq ft', unitFt: 10, matPerUnit: 95, hrsPer100Ft: 11.0 }
  return isRect
    ? { unit: '5 ft section', unitFt: 5, matPerUnit: 72, hrsPer100Ft: 14.0 }
    : { unit: '5 ft pipe', unitFt: 5, matPerUnit: 32, hrsPer100Ft: 8.5 }
}

export function buildHvacBom(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  options: HvacPricingOptions = {},
): HvacBomResult {
  const {
    codeEdition = 'IMC-2021',
    climateZone = '4A',
    occupancy = 'residential',
    includeInsulation = false,
  } = options
  const laborRateUsd =
    typeof options.laborRateUsd === 'number' && Number.isFinite(options.laborRateUsd)
      ? Math.max(0, options.laborRateUsd)
      : 120
  const materialMarkupPct =
    typeof options.materialMarkupPct === 'number' && Number.isFinite(options.materialMarkupPct)
      ? Math.max(0, options.materialMarkupPct)
      : 0
  const salesTaxPct =
    typeof options.salesTaxPct === 'number' && Number.isFinite(options.salesTaxPct)
      ? Math.max(0, options.salesTaxPct)
      : 0
  const schedule = options.schedule ?? buildHvacSchedule(nodes, { codeEdition, climateZone, occupancy })
  const allEntries = Object.entries(nodes)
  const lines: HvacBomLine[] = []

  const normalizeNodeIds = (ids: Iterable<string | undefined>): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of ids) {
      if (typeof raw !== 'string' || raw.length === 0 || seen.has(raw)) continue
      seen.add(raw)
      out.push(raw)
    }
    return out
  }

  const resolveEntryNodeId = (key: string, node: SceneNodeLike): string =>
    typeof node.id === 'string' && node.id.length > 0 ? node.id : key

  const addLine = (
    category: HvacBomLine['category'],
    item: string,
    unit: string,
    quantity: number,
    unitMaterialUsd: number,
    laborHours: number,
    rawNodeIds?: Iterable<string | undefined>,
  ) => {
    if (quantity <= 0) return
    const mat = round2(quantity * unitMaterialUsd)
    const hrs = round2(laborHours)
    const lab = round2(hrs * laborRateUsd)
    const dedupedIds = rawNodeIds ? normalizeNodeIds(rawNodeIds) : []
    lines.push({
      category,
      item,
      unit,
      quantity,
      unitMaterialUsd: round2(unitMaterialUsd),
      materialUsd: mat,
      laborHours: hrs,
      laborUsd: lab,
      totalUsd: round2(mat + lab),
      ...(dedupedIds.length > 0 ? { nodeIds: dedupedIds } : {}),
    })
  }

  // 1. Equipment (price roughInOnly catalog/furnishing-linked equipment as mechanical rough-in & trim-out only)
  const eqCounts = new Map<HvacEquipmentKind, number>()
  const eqRoughInCounts = new Map<HvacEquipmentKind, number>()
  const eqNodeIds = new Map<HvacEquipmentKind, string[]>()
  const eqRoughInNodeIds = new Map<HvacEquipmentKind, string[]>()
  const condensateNodeIds: string[] = []
  let condensateUnitCount = 0
  for (const [key, n] of allEntries) {
    if (n.type !== 'hvac:equipment' || n.visible === false) continue
    const nid = resolveEntryNodeId(key, n)
    const k = (n.equipmentKind as HvacEquipmentKind) || 'air-handler'
    if (n.roughInOnly === true) {
      eqRoughInCounts.set(k, (eqRoughInCounts.get(k) ?? 0) + 1)
      const list = eqRoughInNodeIds.get(k) ?? []
      list.push(nid)
      eqRoughInNodeIds.set(k, list)
    } else {
      eqCounts.set(k, (eqCounts.get(k) ?? 0) + 1)
      const list = eqNodeIds.get(k) ?? []
      list.push(nid)
      eqNodeIds.set(k, list)
    }
    const needsPan =
      typeof n.hasSecondaryDrainPan === 'boolean'
        ? n.hasSecondaryDrainPan
        : Object.hasOwn(HVAC_EQUIPMENT_SPECS, k)
          ? Boolean(HVAC_EQUIPMENT_SPECS[k]?.needsCondensate)
          : false
    if (needsPan) {
      condensateUnitCount += 1
      condensateNodeIds.push(nid)
    }
  }
  for (const [k, qty] of eqCounts) {
    const p = Object.hasOwn(EQUIPMENT_PRICES, k) ? EQUIPMENT_PRICES[k] : { mat: 1200, hrs: 5.0, label: String(k) }
    addLine('Equipment', p.label, 'ea', qty, p.mat, qty * p.hrs, eqNodeIds.get(k))
  }
  for (const [k, qty] of eqRoughInCounts) {
    const p = Object.hasOwn(EQUIPMENT_PRICES, k) ? EQUIPMENT_PRICES[k] : { mat: 1200, hrs: 5.0, label: String(k) }
    addLine('Equipment', `${p.label} (Owner-Supplied Mechanical Rough-In)`, 'ea', qty, round2(Math.min(185, p.mat * 0.12)), qty * round2(p.hrs * 0.65), eqRoughInNodeIds.get(k))
  }

  // 2. Plenums
  const plCounts = new Map<HvacPlenumKind, number>()
  const plNodeIds = new Map<HvacPlenumKind, string[]>()
  for (const [key, n] of allEntries) {
    if (n.type !== 'hvac:plenum' || n.visible === false) continue
    const nid = resolveEntryNodeId(key, n)
    const k = (n.plenumKind as HvacPlenumKind) || 'supply-plenum'
    plCounts.set(k, (plCounts.get(k) ?? 0) + 1)
    const list = plNodeIds.get(k) ?? []
    list.push(nid)
    plNodeIds.set(k, list)
  }
  for (const [k, qty] of plCounts) {
    const p = Object.hasOwn(PLENUM_PRICES, k) ? PLENUM_PRICES[k] : { mat: 195, hrs: 2.0, label: String(k) }
    addLine('Plenums', p.label, 'ea', qty, p.mat, qty * p.hrs, plNodeIds.get(k))
  }

  // 3. Ductwork & Linesets (with 10% waste)
  const ductRunEntries: {
    readonly nodeId: string
    readonly system: string
    readonly material: string
    readonly shape: string
    readonly sizeLabel: string
  }[] = []
  const ductRunIdsByKey = new Map<string, string[]>()
  for (const [key, n] of allEntries) {
    if (n.type !== 'hvac:duct-run' || n.visible === false) continue
    const nid = resolveEntryNodeId(key, n)
    const system = String(n.system || 'supply-branch')
    const material = String(n.material || 'galvanized-sheet')
    const shape = String(n.shape || 'round')
    const widthIn = typeof n.width === 'number' && Number.isFinite(n.width) && n.width > 0 ? n.width : 14
    const heightIn = typeof n.height === 'number' && Number.isFinite(n.height) && n.height > 0 ? n.height : 8
    const diameterIn = typeof n.diameter === 'number' && Number.isFinite(n.diameter) && n.diameter > 0 ? n.diameter : 6
    const sizeLabel = shape === 'rectangular' ? `${widthIn}"x${heightIn}"` : `${diameterIn}" dia`
    ductRunEntries.push({ nodeId: nid, system, material, shape, sizeLabel })
    const mapKey = `${system}|${material}|${shape}|${sizeLabel}`
    const list = ductRunIdsByKey.get(mapKey) ?? []
    list.push(nid)
    ductRunIdsByKey.set(mapKey, list)
  }
  let totalDuctFt = 0
  let airDuctFt = 0
  let branchCount = 0
  let supplyTrunkRunCount = 0
  for (const row of schedule.ductSummary) {
    const billedFt = row.totalLengthFt * 1.1
    totalDuctFt += billedFt
    if (row.material !== 'insulated-copper' && row.material !== 'pvc-condensate') {
      airDuctFt += billedFt
    }
    if (row.system === 'supply-branch' || row.system === 'return-branch') branchCount += row.runCount
    if (row.system === 'supply-trunk') supplyTrunkRunCount += row.runCount
    const p = ductUnitPricing(row.material, row.shape === 'rectangular')
    const qty = Math.max(1, Math.ceil(billedFt / p.unitFt))
    addLine(
      'Ductwork & Linesets',
      `${row.sizeLabel} ${row.material} (${row.system})`,
      p.unit,
      qty,
      p.matPerUnit,
      (billedFt / 100) * p.hrsPer100Ft,
      ductRunIdsByKey.get(`${row.system}|${row.material}|${row.shape}|${row.sizeLabel}`),
    )
  }

  // 4. Terminals & Controls (roughInOnly linked grates/registers bill galvanized boot & collar only, avoiding double-counting with Furnishings/Catalog)
  const termCounts = new Map<HvacTerminalKind, number>()
  const termRoughInCounts = new Map<HvacTerminalKind, number>()
  const termNodeIds = new Map<HvacTerminalKind, string[]>()
  const termRoughInNodeIds = new Map<HvacTerminalKind, string[]>()
  for (const [key, n] of allEntries) {
    if (n.type !== 'hvac:terminal' || n.visible === false) continue
    const nid = resolveEntryNodeId(key, n)
    const k = (n.terminalKind as HvacTerminalKind) || 'supply-ceiling-diffuser'
    if (n.roughInOnly === true) {
      termRoughInCounts.set(k, (termRoughInCounts.get(k) ?? 0) + 1)
      const list = termRoughInNodeIds.get(k) ?? []
      list.push(nid)
      termRoughInNodeIds.set(k, list)
    } else {
      termCounts.set(k, (termCounts.get(k) ?? 0) + 1)
      const list = termNodeIds.get(k) ?? []
      list.push(nid)
      termNodeIds.set(k, list)
    }
  }
  for (const [k, qty] of termCounts) {
    const p = Object.hasOwn(TERMINAL_PRICES, k) ? TERMINAL_PRICES[k] : { mat: 35, hrs: 0.5, label: String(k) }
    addLine('Terminals & Controls', p.label, 'ea', qty, p.mat, qty * p.hrs, termNodeIds.get(k))
  }
  for (const [k, qty] of termRoughInCounts) {
    const p = Object.hasOwn(TERMINAL_PRICES, k) ? TERMINAL_PRICES[k] : { mat: 35, hrs: 0.5, label: String(k) }
    const bootMat = k === 'smart-thermostat' || k === 'zone-sensor' ? 18 : k === 'return-grille' ? 32 : 16
    addLine('Terminals & Controls', `${p.label} (Rough-In Boot & Collar for Placed Grate)`, 'ea', qty, bootMat, qty * round2(p.hrs * 0.85), termRoughInNodeIds.get(k))
  }

  // 5. Fittings, Takeoffs, Mastic, Hangers, Pads/Disconnects & Secondary Pans scaled to actual equipment counts
  if (totalDuctFt > 0 || eqCounts.size > 0 || eqRoughInCounts.size > 0) {
    const ductedAhuCount =
      (eqCounts.get('air-handler') ?? 0) +
      (eqRoughInCounts.get('air-handler') ?? 0) +
      (eqCounts.get('gas-furnace-80') ?? 0) +
      (eqRoughInCounts.get('gas-furnace-80') ?? 0) +
      (eqCounts.get('gas-furnace-96') ?? 0) +
      (eqRoughInCounts.get('gas-furnace-96') ?? 0) +
      (eqCounts.get('rooftop-package-unit') ?? 0) +
      (eqRoughInCounts.get('rooftop-package-unit') ?? 0)
    const extraTrunkSplits = Math.max(0, supplyTrunkRunCount - Math.max(1, ductedAhuCount))
    const takeoffs = Math.max(branchCount, airDuctFt > 0 ? 2 : 0) + extraTrunkSplits
    const hangers = Math.ceil(totalDuctFt / 4)
    const masticGal = airDuctFt > 0 ? Math.max(1, Math.ceil(airDuctFt / 50)) : 0
    const outdoorCount =
      (eqCounts.get('heat-pump-condenser') ?? 0) +
      (eqRoughInCounts.get('heat-pump-condenser') ?? 0) +
      (eqCounts.get('ac-condenser') ?? 0) +
      (eqRoughInCounts.get('ac-condenser') ?? 0) +
      (eqCounts.get('mini-split-outdoor') ?? 0) +
      (eqRoughInCounts.get('mini-split-outdoor') ?? 0)
    const outdoorNodeIds = [
      ...(eqNodeIds.get('heat-pump-condenser') ?? []),
      ...(eqRoughInNodeIds.get('heat-pump-condenser') ?? []),
      ...(eqNodeIds.get('ac-condenser') ?? []),
      ...(eqRoughInNodeIds.get('ac-condenser') ?? []),
      ...(eqNodeIds.get('mini-split-outdoor') ?? []),
      ...(eqRoughInNodeIds.get('mini-split-outdoor') ?? []),
    ]
    const airDuctNodeIds = ductRunEntries
      .filter((r) => r.material !== 'insulated-copper' && r.material !== 'pvc-condensate')
      .map((r) => r.nodeId)
    const branchAndTrunkNodeIds = ductRunEntries
      .filter((r) => r.system === 'supply-branch' || r.system === 'return-branch' || r.system === 'supply-trunk')
      .map((r) => r.nodeId)
    const takeoffNodeIds = branchAndTrunkNodeIds.length > 0 ? branchAndTrunkNodeIds : airDuctNodeIds
    if (takeoffs > 0) {
      addLine('Fittings & Accessories', 'Start Collars & Manual Balancing Dampers', 'ea', takeoffs, 14, takeoffs * 0.15, takeoffNodeIds)
    }
    if (masticGal > 0) {
      addLine('Fittings & Accessories', 'UL-181 Mastic Sealant & Foil Tape', 'gal', masticGal, 28, masticGal * 0.35, airDuctNodeIds)
    }
    if (hangers > 0) {
      addLine(
        'Fittings & Accessories',
        'Duct Straps, Saddle Hangers & Screws',
        'ea',
        hangers,
        2.2,
        hangers * 0.04,
        ductRunEntries.map((r) => r.nodeId),
      )
    }
    if (outdoorCount > 0) {
      addLine('Fittings & Accessories', 'Composite Condenser Pad, Whip & 60A Disconnect', 'ea', outdoorCount, 145, outdoorCount * 1.5, outdoorNodeIds)
    }
    if (condensateUnitCount > 0) {
      addLine(
        'Fittings & Accessories',
        'Secondary Condensate Pan, P-Trap & SS2 Float Switch',
        'ea',
        condensateUnitCount,
        95,
        condensateUnitCount * 1.0,
        condensateNodeIds,
      )
    }
  }

  // 6. Optional IECC Building Envelope & Insulation Takeoff (from ClimaCore)
  if (includeInsulation && schedule.insulation.wallBattRolls > 0) {
    const ins = schedule.insulation
    addLine('IECC Insulation', `Exterior Wall Batts (${ins.wallRValue})`, 'roll', ins.wallBattRolls, 42, ins.wallBattRolls * 0.25)
    addLine('IECC Insulation', `Attic Blown-In Cellulose (${ins.atticRValue})`, 'bag', ins.blownInBags, 18, ins.blownInBags * 0.12)
    addLine('IECC Insulation', 'Rim-Joist Closed-Cell Spray Foam Kits (600 bd-ft)', 'kit', ins.sprayFoamKits, 640, ins.sprayFoamKits * 2.5)
    addLine('IECC Insulation', 'Envelope Air-Sealing Foam Cans & Acoustic Caulk', 'ea', ins.expandingFoamCans + ins.acousticCaulkTubes, 9.5, 2.0)
  }

  const subtotalMaterialUsd = round2(lines.reduce((s, l) => s + l.materialUsd, 0))
  const subtotalLaborUsd = round2(lines.reduce((s, l) => s + l.laborUsd, 0))
  const totalLaborHours = round2(lines.reduce((s, l) => s + l.laborHours, 0))
  const markupUsd = round2(subtotalMaterialUsd * (materialMarkupPct / 100))
  const taxUsd = round2((subtotalMaterialUsd + markupUsd) * (salesTaxPct / 100))
  const grandTotalUsd = round2(subtotalMaterialUsd + markupUsd + taxUsd + subtotalLaborUsd)

  return {
    lines,
    subtotalMaterialUsd,
    markupUsd,
    taxUsd,
    subtotalLaborUsd,
    totalLaborHours,
    grandTotalUsd,
  }
}

function csvEscape(v: string | number): string {
  const raw = String(v)
  const s = typeof v === 'string' && /^[=+\-@\t]/.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function formatHvacBomCsv(bom: HvacBomResult): string {
  const header = ['Category', 'Item', 'Unit', 'Qty', 'Unit Material ($)', 'Material ($)', 'Labor (hrs)', 'Labor ($)', 'Total ($)']
  const rows = bom.lines.map((l) =>
    [
      l.category,
      l.item,
      l.unit,
      l.quantity,
      l.unitMaterialUsd.toFixed(2),
      l.materialUsd.toFixed(2),
      l.laborHours.toFixed(2),
      l.laborUsd.toFixed(2),
      l.totalUsd.toFixed(2),
    ]
      .map(csvEscape)
      .join(','),
  )
  rows.push(['Summary', 'Material Subtotal', '', '', '', bom.subtotalMaterialUsd.toFixed(2), '', '', bom.subtotalMaterialUsd.toFixed(2)].join(','))
  if (bom.markupUsd > 0) {
    rows.push(['Summary', 'Material Markup', '', '', '', bom.markupUsd.toFixed(2), '', '', bom.markupUsd.toFixed(2)].join(','))
  }
  if (bom.taxUsd > 0) {
    rows.push(['Summary', 'Sales Tax', '', '', '', bom.taxUsd.toFixed(2), '', '', bom.taxUsd.toFixed(2)].join(','))
  }
  rows.push(['Summary', 'Labor Subtotal', '', '', '', '', bom.totalLaborHours.toFixed(2), bom.subtotalLaborUsd.toFixed(2), bom.subtotalLaborUsd.toFixed(2)].join(','))
  rows.push(['Summary', 'Grand Total', '', '', '', (bom.subtotalMaterialUsd + bom.markupUsd + bom.taxUsd).toFixed(2), bom.totalLaborHours.toFixed(2), bom.subtotalLaborUsd.toFixed(2), bom.grandTotalUsd.toFixed(2)].join(','))
  return [header.join(','), ...rows].join('\n')
}

function resolveHvacCostScope(line: HvacBomLine): BomCostScope {
  if (/rough-?in/i.test(line.item)) return 'rough-in'
  if (line.category === 'Equipment') return 'assembly'
  if (line.category === 'Fittings & Accessories') return 'consumable'
  return 'rough-in'
}

/**
 * Convert an `HvacBomResult` into a canonical `@kruschdev/pascal-mep-kernel/bom` fragment (`pascal-bom/1.x`).
 */
export function toHvacPascalBom(
  bom: HvacBomResult,
  options: { readonly laborRateUsd?: number } = {},
): PascalBomFragment {
  const effectiveLaborRate =
    typeof options.laborRateUsd === 'number' && Number.isFinite(options.laborRateUsd)
      ? Math.max(0, options.laborRateUsd)
      : 120
  const lines = bom.lines.map((line) => {
    const isRoughIn = /rough-?in/i.test(line.item)
    return createBomLine({
      sourcePlugin: 'pascal-plugin-hvac',
      trade: 'hvac',
      category: line.category,
      costScope: resolveHvacCostScope(line),
      sku: slugifyBomSku(isRoughIn ? 'HVC-RI' : 'HVC', line.item),
      name: line.item,
      quantity: line.quantity,
      unit: line.unit,
      unitMaterialUsd: line.unitMaterialUsd,
      extendedMaterialUsd: line.materialUsd,
      extendedLaborHours: line.laborHours,
      laborRateUsd: effectiveLaborRate,
      extendedLaborUsd: line.laborUsd,
      ...(line.nodeIds && line.nodeIds.length > 0 ? { nodeIds: line.nodeIds } : {}),
    })
  })

  return {
    plugin: 'pascal-plugin-hvac',
    pluginVersion: '0.3.0',
    laborIncluded: true,
    lines,
  }
}

export interface PascalBomBuildOptions {
  readonly injectedParts?: readonly CallerInjectedPart[]
}

export function buildHvacPascalBom(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  options: HvacPricingOptions = {},
  bomOptions: PascalBomBuildOptions = {},
): PascalBomFragment {
  const effectiveLaborRate =
    typeof options.laborRateUsd === 'number' && Number.isFinite(options.laborRateUsd)
      ? Math.max(0, options.laborRateUsd)
      : 120
  const fragment = toHvacPascalBom(buildHvacBom(nodes, { ...options, laborRateUsd: effectiveLaborRate }), {
    laborRateUsd: effectiveLaborRate,
  })
  return Array.isArray(bomOptions.injectedParts) && bomOptions.injectedParts.length > 0
    ? applyCallerInjectedPartsToFragment(fragment, bomOptions.injectedParts)
    : fragment
}
