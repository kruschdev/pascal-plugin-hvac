/**
 * Furnishings, Real-World Catalog SKU & Native Pascal Item HVAC Interop (`src/imc/furnishings-interop.ts`).
 *
 * Scans placed `furnishings:item` architectural grates (e.g. `vent-grate-floor-brass`,
 * `vent-grate-wall-linear`, `vent-grille-return-flush`), `@kruschdev/pascal-plugin-catalog`
 * `catalog:sku-item` HVAC SKUs (`HC-672-10X4`, `HC-672-12X6`, `HC-672-14X6`, `CAR-24ACC636`,
 * GE/LG/Samsung kitchen ranges), and native Pascal `item` / `procedural-item` nodes (`thermostat`,
 * `hood`, `stove`, `ac-block`, `air-conditioner`) so HVAC auto-populate and incremental sync
 * route real 3D ductwork straight to user-placed grates/equipment with `roughInOnly: true` CAD
 * (concealed boot/collar/stubs only, zero z-fighting).
 *
 * Framework-free: zero React, Three.js, or `@pascal-app/*` imports.
 */

import { type SceneNodeLike, type Vec3, belongsToLevel } from './framing-interop'
import type { HvacEquipmentKind, HvacTerminalKind } from './tables'

export type FurnishingHvacRole =
  | {
      role: 'terminal'
      terminalKind: HvacTerminalKind
      defaultCfm: number
      defaultNeckIn: number
      sku?: string
      label: string
    }
  | {
      role: 'equipment'
      equipmentKind: HvacEquipmentKind
      coolingTons?: number
      sku?: string
      label: string
    }
  | {
      role: 'kitchen-range'
      sku?: string
      label: string
    }

export type DetectedFurnishingHvacItem = {
  readonly sourceId: string
  readonly position: Vec3
  readonly rotation: number
  readonly roomName?: string
  readonly role: FurnishingHvacRole
}

const FURNISHING_HVAC_NODE_TYPES = new Set([
  'item',
  'cabinet',
  'procedural-item',
  'catalog:sku-item',
  'furnishings:item',
])

const EXCLUDED_CATALOG_TRADES = new Set([
  'surfaces',
  'structural',
  'fenestration',
  'lighting',
  'outdoor',
  'plumbing',
  'electrical',
])

function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length >= 3 &&
    Number.isFinite(Number(v[0])) &&
    Number.isFinite(Number(v[1])) &&
    Number.isFinite(Number(v[2]))
  )
}

/**
 * Classify a placed `furnishings:item`, `catalog:sku-item`, or native Pascal `item` node into
 * its HVAC coordination role (supply/return/exhaust grate, thermostat, outdoor condenser,
 * range hood, or kitchen range that anchors a vented range hood).
 */
export function inferCatalogOrFurnishingHvacRole(node: SceneNodeLike): FurnishingHvacRole | null {
  if (node.visible === false || !FURNISHING_HVAC_NODE_TYPES.has(node.type)) return null

  const meta =
    node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata)
      ? (node.metadata as Record<string, unknown>)
      : undefined
  const sku = typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : undefined
  const recipeId = String(node.customRecipeId ?? meta?.recipeId ?? '').trim().toLowerCase()
  const trade = String(node.customTrade ?? meta?.trade ?? '').trim().toLowerCase()
  const itemKind = String(node.itemKind ?? node.kind ?? '').trim().toLowerCase()
  const assetId = String(node.assetId ?? '').trim().toLowerCase()
  const rawName = String(
    node.name ?? (node.asset as { name?: string } | undefined)?.name ?? itemKind ?? sku ?? '',
  ).trim()
  const hay = `${rawName} ${sku ?? ''} ${recipeId} ${assetId} ${String(node.category ?? '')} ${itemKind}`.toLowerCase()

  // Strict trade exclusion first: never misclassify surfaces, fenestration, lighting, plumbing, electrical, or structural SKUs.
  if (EXCLUDED_CATALOG_TRADES.has(trade)) return null

  // 1. Explicit architectural HVAC grates from `@kruschdev/pascal-plugin-furnishings`
  if (itemKind === 'vent-grate-floor-brass') {
    return {
      role: 'terminal',
      terminalKind: 'supply-floor-register',
      defaultCfm: 110,
      defaultNeckIn: 6,
      sku,
      label: rawName || 'Architectural Floor Supply Register Grate',
    }
  }
  if (itemKind === 'vent-grate-wall-linear') {
    return {
      role: 'terminal',
      terminalKind: 'supply-wall-register',
      defaultCfm: 110,
      defaultNeckIn: 6,
      sku,
      label: rawName || 'Architectural Linear Wall Supply Register Grate',
    }
  }
  if (itemKind === 'vent-grille-return-flush') {
    return {
      role: 'terminal',
      terminalKind: 'return-grille',
      defaultCfm: 600,
      defaultNeckIn: 14,
      sku,
      label: rawName || 'Flush Architectural Return Air Grille',
    }
  }

  // 2. Real-world HVAC & range SKUs from `@kruschdev/pascal-plugin-catalog`
  if (recipeId === 'hvac-supply-register' || /^hc-672-/i.test(sku ?? '')) {
    const isFloor = /\bfloor\b/.test(hay)
    const isCeiling = /\bceiling|diffuser\b/.test(hay)
    return {
      role: 'terminal',
      terminalKind: isFloor ? 'supply-floor-register' : isCeiling ? 'supply-ceiling-diffuser' : 'supply-wall-register',
      defaultCfm: 115,
      defaultNeckIn: 6,
      sku,
      label: rawName || 'Supply Air Register',
    }
  }
  if (recipeId === 'hvac-condenser-unit' || /^car-24acc/i.test(sku ?? '')) {
    const tonMatch = rawName.match(/\b(\d(?:\.\d)?)\s*-?\s*ton\b/i)
    const coolingTons = tonMatch ? Number(tonMatch[1]) : 3
    return {
      role: 'equipment',
      equipmentKind: 'heat-pump-condenser',
      coolingTons: Number.isFinite(coolingTons) && coolingTons > 0 ? coolingTons : 3,
      sku,
      label: rawName || 'Outdoor Condenser Unit',
    }
  }
  if (recipeId === 'appliance-range-30in') {
    return {
      role: 'kitchen-range',
      sku,
      label: rawName || 'Kitchen Range',
    }
  }

  // Negative heuristic guards for generic items: never misclassify windows ("cross grille"), speakers
  // ("acoustic grille"), ceiling fans, outdoor BBQ grills, fireplace decor, or general furniture/appliances.
  // Exempt explicit HVAC compound phrases (e.g. "Under-Cabinet Range Hood", "Over-Door Transfer Grille", "Slide-In Gas Range").
  const hasExplicitHvacCompound =
    /\b(range[- ]?hood|exhaust[- ]?hood|vent[- ]?hood|bath[- ]?exhaust[- ]?fan|air[- ]?handler|gas[- ]?furnace|dehumidifier|transfer[- ]?(grille|grate)|supply[- ]?(register|grate|grille|diffuser)|return[- ]?(air[- ]?)?(grille|grate|vent|register)|(gas|slide[- ]?in|induction|dual[- ]?fuel|freestanding)\s+range|cooktop|stove)\b/.test(
      hay,
    ) || assetId === 'hood'
  if (
    !hasExplicitHvacCompound &&
    /\b(speaker|soundbar|subwoofer|acoustic[- ]?grille|tv|oled|monitor|sofa|chair|table|desk|bed|dresser|bookshelf|rug|lamp|chandelier|pendant|sconce|ceiling[- ]?fan|fireplace|fire[- ]?pit|patio|bbq|barbecue|window|door|shutter|mullion|cabinet|vanity|sink|toilet|shower|bathtub|washer|dryer|fridge|refrigerator|microwave|dishwasher)\b/.test(
      hay,
    )
  ) {
    return null
  }
  if (/\b((gas|slide[- ]?in|induction|dual[- ]?fuel|freestanding)\s+range|slide-in.*range|cooktop|stove)\b/.test(hay)) {
    return {
      role: 'kitchen-range',
      sku,
      label: rawName || 'Kitchen Range',
    }
  }

  // 3. Native Pascal items & generic placed HVAC grates / controls / hoods / AC units
  if (/\bthermostat\b/.test(hay)) {
    return {
      role: 'terminal',
      terminalKind: 'smart-thermostat',
      defaultCfm: 0,
      defaultNeckIn: 0,
      sku,
      label: rawName || 'Smart Thermostat',
    }
  }
  if (/\brange[- ]?hood\b|\bexhaust[- ]?hood\b|\bvent[- ]?hood\b/.test(hay) || assetId === 'hood') {
    return {
      role: 'equipment',
      equipmentKind: 'range-hood',
      sku,
      label: rawName || 'Kitchen Range Hood',
    }
  }
  if (/\breturn[- ]?(air[- ]?)?(grille|grate|vent|register)\b/.test(hay)) {
    return {
      role: 'terminal',
      terminalKind: 'return-grille',
      defaultCfm: 600,
      defaultNeckIn: 14,
      sku,
      label: rawName || 'Return Air Grille',
    }
  }
  if (/\btransfer[- ]?(grille|grate)\b/.test(hay)) {
    return {
      role: 'terminal',
      terminalKind: 'transfer-grille',
      defaultCfm: 120,
      defaultNeckIn: 8,
      sku,
      label: rawName || 'Transfer Grille',
    }
  }
  if (/\bexhaust[- ]?(grille|grate|vent)\b/.test(hay)) {
    return {
      role: 'terminal',
      terminalKind: 'exhaust-grille',
      defaultCfm: 80,
      defaultNeckIn: 4,
      sku,
      label: rawName || 'Exhaust Grille',
    }
  }
  if (
    /\b(supply[- ]?(register|grate|grille|diffuser)|air[- ]?(register|grate|grille|diffuser)|vent[- ]?(grate|grille|register)|floor[- ]?(register|grate|vent)|wall[- ]?(register|grate|vent)|ceiling[- ]?(diffuser|register|grate|vent)|hvac[- ]?(grate|grille|register|vent))\b/.test(
      hay,
    )
  ) {
    const isFloor = /\bfloor\b/.test(hay)
    const isCeiling = /\bceiling|diffuser\b/.test(hay)
    return {
      role: 'terminal',
      terminalKind: isFloor ? 'supply-floor-register' : isCeiling ? 'supply-ceiling-diffuser' : 'supply-wall-register',
      defaultCfm: 115,
      defaultNeckIn: 6,
      sku,
      label: rawName || 'Air Supply Register',
    }
  }
  if (/\bmini[- ]?split\b/.test(hay)) {
    const isOutdoor = /\boutdoor|condenser\b/.test(hay)
    return isOutdoor
      ? { role: 'equipment', equipmentKind: 'mini-split-outdoor', coolingTons: 2, sku, label: rawName || 'Mini-Split Outdoor' }
      : { role: 'terminal', terminalKind: 'mini-split-wall-head', defaultCfm: 280, defaultNeckIn: 0, sku, label: rawName || 'Mini-Split Wall Head' }
  }
  if (/\bbath[- ]?exhaust[- ]?fan\b/.test(hay)) {
    return {
      role: 'equipment',
      equipmentKind: 'bath-exhaust-fan',
      coolingTons: 0,
      sku,
      label: rawName || 'Bath Exhaust Fan',
    }
  }
  if (/\bair[- ]?handler\b/.test(hay)) {
    const tonMatch = rawName.match(/\b(\d(?:\.\d)?)\s*-?\s*ton\b/i)
    const coolingTons = tonMatch ? Number(tonMatch[1]) : 3
    return {
      role: 'equipment',
      equipmentKind: 'air-handler',
      coolingTons: Number.isFinite(coolingTons) && coolingTons >= 0 ? coolingTons : 3,
      sku,
      label: rawName || 'Air Handler',
    }
  }
  if (/\b(gas[- ]?)?furnace\b/.test(hay)) {
    const is80 = /\b80\s*%|\b80[- ]?afue\b/i.test(hay)
    const tonMatch = rawName.match(/\b(\d(?:\.\d)?)\s*-?\s*ton\b/i)
    const coolingTons = tonMatch ? Number(tonMatch[1]) : is80 ? 0 : 3
    return {
      role: 'equipment',
      equipmentKind: is80 ? 'gas-furnace-80' : 'gas-furnace-96',
      coolingTons: Number.isFinite(coolingTons) && coolingTons >= 0 ? coolingTons : 3,
      sku,
      label: rawName || (is80 ? '80% Gas Furnace' : '96% Condensing Gas Furnace'),
    }
  }
  if (/\bdehumidifier\b/.test(hay)) {
    return {
      role: 'equipment',
      equipmentKind: 'dehumidifier-whole-house',
      coolingTons: 0,
      sku,
      label: rawName || 'Whole-House Dehumidifier',
    }
  }
  if (/\b(condenser|heat[- ]?pump|ac[- ]?block|air[- ]?conditioner[- ]?block)\b/.test(hay)) {
    return {
      role: 'equipment',
      equipmentKind: 'heat-pump-condenser',
      coolingTons: 3,
      sku,
      label: rawName || 'Outdoor Condenser',
    }
  }
  if (assetId === 'air-conditioner' || assetId === 'air-conditioning') {
    return {
      role: 'terminal',
      terminalKind: 'mini-split-wall-head',
      defaultCfm: 280,
      defaultNeckIn: 0,
      sku,
      label: rawName || 'Wall Air Conditioner',
    }
  }

  return null
}

function extractYawRad(rotation: unknown): number {
  if (typeof rotation === 'number' && Number.isFinite(rotation)) return rotation
  if (Array.isArray(rotation) && rotation.length >= 2 && Number.isFinite(Number(rotation[1]))) {
    return Number(rotation[1])
  }
  return 0
}

function resolveLevelLocalPose(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  n: SceneNodeLike,
): { position: Vec3; rotation: number } | null {
  if (!isFiniteVec3(n.position)) return null
  const px = Number(n.position[0])
  const py = Number(n.position[1])
  const pz = Number(n.position[2])
  const localYaw = extractYawRad(n.rotation)
  const parent = typeof n.parentId === 'string' ? nodes[n.parentId] : undefined
  if (
    parent &&
    parent.type === 'wall' &&
    Array.isArray(parent.start) &&
    Array.isArray(parent.end) &&
    parent.start.length >= 2 &&
    parent.end.length >= 2
  ) {
    const sx = Number(parent.start[0])
    const sz = Number(parent.start[1])
    const ex = Number(parent.end[0])
    const ez = Number(parent.end[1])
    const dx = ex - sx
    const dz = ez - sz
    const len = Math.hypot(dx, dz)
    if (Number.isFinite(len) && len > 1e-4) {
      const ux = dx / len
      const uz = dz / len
      // Right-hand wall normal matching Pascal wall-local [along, y, normalOffset]
      const nx = -uz
      const nz = ux
      const wx = Math.round((sx + ux * px + nx * pz) * 100) / 100
      const wz = Math.round((sz + uz * px + nz * pz) * 100) / 100
      const wallAngle = Math.atan2(nx, nz)
      return {
        position: [wx, Math.round(py * 100) / 100, wz],
        rotation: Math.round((wallAngle + localYaw) * 1000) / 1000,
      }
    }
  }
  return { position: [px, py, pz], rotation: localYaw }
}

/**
 * Collect all detected furnishing / catalog SKU / native item HVAC roles on `levelId`.
 */
export function detectFurnishingHvacItems(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null,
): DetectedFurnishingHvacItem[] {
  const out: DetectedFurnishingHvacItem[] = []
  for (const n of Object.values(nodes)) {
    if (!belongsToLevel(nodes, n, levelId)) continue
    const role = inferCatalogOrFurnishingHvacRole(n)
    if (!role) continue
    const pose = resolveLevelLocalPose(nodes, n)
    if (!pose) continue
    out.push({
      sourceId: n.id,
      position: pose.position,
      rotation: pose.rotation,
      roomName: typeof n.roomName === 'string' && n.roomName.trim() ? n.roomName.trim() : undefined,
      role,
    })
  }
  return out
}

/**
 * Count detected furnishing / catalog HVAC grates, equipment, and ranges on `levelId`,
 * plus how many are not yet linked to an `hvac:terminal` or `hvac:equipment` node.
 */
export function countDetectedFurnishingHvacItems(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  levelId: string | null,
): { total: number; linked: number; unlinked: number; grates: number; ranges: number; equipment: number } {
  const detected = detectFurnishingHvacItems(nodes, levelId)
  const linkedSourceIds = new Set<string>()
  const rangeHoodPositions: Array<readonly [number, number]> = []
  for (const n of Object.values(nodes)) {
    if (!belongsToLevel(nodes, n, levelId)) continue
    if (
      (n.type === 'hvac:terminal' || n.type === 'hvac:equipment') &&
      typeof n.furnishingSourceId === 'string' &&
      n.furnishingSourceId
    ) {
      linkedSourceIds.add(n.furnishingSourceId)
    }
    if (n.type === 'hvac:equipment' && n.equipmentKind === 'range-hood' && isFiniteVec3(n.position)) {
      rangeHoodPositions.push([Number(n.position[0]), Number(n.position[2])])
    }
  }
  let linked = 0
  let grates = 0
  let ranges = 0
  let equipment = 0
  for (const item of detected) {
    if (item.role.role === 'terminal') grates += 1
    else if (item.role.role === 'kitchen-range') ranges += 1
    else equipment += 1
    const coveredByHood =
      item.role.role === 'kitchen-range' &&
      rangeHoodPositions.some(([hx, hz]) => Math.hypot(hx - item.position[0], hz - item.position[2]) <= 1.25)
    if (linkedSourceIds.has(item.sourceId) || coveredByHood) linked += 1
  }
  return {
    total: detected.length,
    linked,
    unlinked: detected.length - linked,
    grates,
    ranges,
    equipment,
  }
}
