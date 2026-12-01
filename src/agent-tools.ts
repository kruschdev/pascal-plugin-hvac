/**
 * Pure Zod-only Agent Tool Contracts (`@kruschdev/pascal-plugin-hvac/agent-tools`).
 * Conforms to Pascal DECISIONS.md E-016: zero Three.js, React, viewer, or editor imports.
 */

import type { PluginAgentTools } from '@pascal-app/core/agent-tools'
import { z } from 'zod'
import { HVAC_PLUGIN_ID, HVAC_PLUGIN_VERSION } from './imc/constants'
import { HVAC_SYSTEM_TYPE_INPUT_VALUES, normalizeHvacSystemType } from './imc/tables'

const HvacSystemTypeSchema = z.enum(HVAC_SYSTEM_TYPE_INPUT_VALUES).transform(normalizeHvacSystemType)

const Vec3 = z.tuple([z.number(), z.number(), z.number()])

const ClimateZone = z.enum(['1A', '2A', '2B', '3A', '3B', '3C', '4A', '4B', '4C', '5A', '5B', '6A', '6B', '7'])
const EquipmentKind = z.enum([
  'heat-pump-condenser',
  'ac-condenser',
  'air-handler',
  'gas-furnace-96',
  'gas-furnace-80',
  'rooftop-package-unit',
  'mini-split-outdoor',
  'mini-split-indoor',
  'erv-ventilator',
  'dehumidifier-whole-house',
  'bath-exhaust-fan',
  'range-hood',
])
const PlenumKind = z.enum(['supply-plenum', 'return-plenum', 'mixing-box', 'zone-damper-manifold'])
const TerminalKind = z.enum([
  'supply-floor-register',
  'supply-ceiling-diffuser',
  'supply-wall-register',
  'return-grille',
  'transfer-grille',
  'exhaust-grille',
  'fresh-air-intake',
  'mini-split-wall-head',
  'smart-thermostat',
  'zone-sensor',
])
const DuctSystem = z.enum([
  'supply-trunk',
  'supply-branch',
  'return-trunk',
  'return-branch',
  'fresh-air-erv',
  'exhaust-duct',
  'refrigerant-lineset',
  'condensate-drain',
])
const DuctMaterial = z.enum([
  'galvanized-sheet',
  'flex-r8',
  'flex-r6',
  'ductboard',
  'insulated-copper',
  'pvc-condensate',
])
const DuctShape = z.enum(['rectangular', 'round'])
const AirDuctMaterial = z.enum(['galvanized-sheet', 'ductboard', 'flex-r8', 'flex-r6'])
const NetworkAirflowType = z.enum(['supply', 'return', 'exhaust', 'outside-air', 'unknown'])
const ExistingSectionSchema = z.union([
  z.object({ shape: z.literal('round'), diameterIn: z.number().positive() }),
  z.object({ shape: z.enum(['rectangular', 'oval']), widthIn: z.number().positive(), heightIn: z.number().positive() }),
])
const ManualDNetworkItemSchema = z.object({
  id: z.string().min(1),
  elementRef: z.string().min(1),
  kind: z.enum(['segment', 'fitting', 'terminal', 'equipment']),
  airflowType: NetworkAirflowType.optional(),
  connectedItemRefs: z.array(z.string().min(1)).optional(),
  requiredCfm: z.number().positive().nullable().optional(),
  lengthFt: z.number().nonnegative().optional(),
  equivalentLengthFt: z.number().nonnegative().optional(),
  material: AirDuctMaterial.optional(),
  existing: ExistingSectionSchema.optional(),
})
const ManualDFanStaticSchema = z.object({
  externalStaticInWg: z.number().positive(),
  componentLossesInWg: z.record(z.string(), z.number().nonnegative()).optional(),
})

export const hvacAgentTools: PluginAgentTools = {
  pluginId: HVAC_PLUGIN_ID,
  apiVersion: 1,
  version: HVAC_PLUGIN_VERSION,
  instructions:
    'HVAC holds Priority #3 MEP right-of-way (1. Structural -> 2. Plumbing -> 3. HVAC -> 4. Electrical). HVAC ductwork yields around Structural beams/columns, Plumbing DWV gravity pipes/stacks, and NEC 110.26(E) Dedicated Electrical Space above panels. Every powered HVAC unit automatically publishes an `electricalDemand` payload so Electrical adds its breakers and 3D power runs, and gas furnaces publish `gasBtuh` for Plumbing IFGC gas sizing.',
  skills: [
    {
      name: 'imc-manual-j-d-hvac',
      summary: 'Residential & Light-Commercial ACCA Manual J/D/S, ASHRAE 62.2, and IECC HVAC workflow with Structural, Plumbing & Electrical coordination',
      body: [
        '1. Run `hvac_autopopulate` to compute room-by-room ACCA Manual J heating/cooling loads, size tonnage/CFM, place indoor air handler/furnace + outdoor condenser, route Priority #3 obstacle-aware supply/return trunks & branches, linesets, condensate drains, and optional ERV/exhaust.',
        '2. Add or customize mechanical equipment (`hvac_place_equipment`), plenums (`hvac_place_plenum`), terminals (`hvac_place_terminal`), or custom ducts (`hvac_route_duct`).',
        '3. Run `hvac_calculate_loads`, `hvac_size_duct_network` (with blower static pressure for Manual D ASP/TEL sizing & grading), `hvac_generate_schedule`, and `hvac_audit_imc` to verify 0 IMC/IECC/Manual D/NEC 110.26(E) errors, check joist-bay & soffit framing clearances, and verify Electrical auto-breaker coordination.',
      ].join('\n'),
    },
  ],
  tools: [
    {
      name: 'hvac_place_equipment',
      title: 'Place HVAC mechanical equipment',
      description:
        'Place a heat pump condenser, AC condenser, air handler, condensing gas furnace, packaged RTU, mini-split, ERV, dehumidifier, or exhaust fan with automatic NEC Article 440 electricalDemand metadata.',
      runsIn: 'operation',
      input: {
        levelId: z.string().optional(),
        name: z.string().optional(),
        equipmentKind: EquipmentKind.default('air-handler'),
        position: Vec3,
        rotation: z.number().default(0),
        roomName: z.string().default('Mechanical'),
        coolingTons: z.number().min(0).max(30).optional(),
        gasBtuh: z.number().min(0).max(500000).optional(),
        heatStripKw: z.number().min(0).max(30).optional(),
        refrigerant: z.enum(['R-454B', 'R-32', 'R-410A']).optional(),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        useDefaultMountHeight: z.boolean().default(false),
        autoConnect: z.boolean().default(false),
      },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'hvac_place_plenum',
      title: 'Place HVAC supply/return plenum or zone manifold',
      description: 'Place an insulated sheet-metal supply plenum, return plenum, mixing box, or motorized zone damper manifold.',
      runsIn: 'operation',
      input: {
        levelId: z.string().optional(),
        name: z.string().optional(),
        plenumKind: PlenumKind.default('supply-plenum'),
        position: Vec3,
        rotation: z.number().default(0),
        widthIn: z.number().min(6).max(60).default(18),
        heightIn: z.number().min(6).max(48).default(10),
        depthIn: z.number().min(6).max(60).default(24),
        airflowCfm: z.number().min(0).max(15000).default(1200),
      },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'hvac_place_terminal',
      title: 'Place HVAC supply register, return grille, or thermostat',
      description: 'Place any of 10 HVAC air terminals or controls (floor/wall/ceiling supply, return/transfer/exhaust grilles, fresh-air hood, mini-split head, thermostat, or sensor).',
      runsIn: 'operation',
      input: {
        levelId: z.string().optional(),
        name: z.string().optional(),
        terminalKind: TerminalKind.default('supply-ceiling-diffuser'),
        position: Vec3,
        rotation: z.number().default(0),
        roomName: z.string().default('Living Room'),
        designCfm: z.number().min(0).max(5000).optional(),
        neckSizeIn: z.number().min(0).max(24).optional(),
        useDefaultMountHeight: z.boolean().default(false),
        autoConnect: z.boolean().default(false),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        plenumLocation: z.enum(['attic', 'crawlspace', 'basement', 'conditioned-soffit']).default('attic'),
      },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'hvac_route_duct',
      title: 'Route 3D HVAC duct, lineset, or condensate drain',
      description:
        'Route a 3D rectangular or round duct, refrigerant lineset, or sloped 3/4" PVC condensate drain yielding around Structural, Plumbing, and NEC 110.26(E) panel columns.',
      runsIn: 'operation',
      input: {
        levelId: z.string().optional(),
        name: z.string().optional(),
        from: Vec3,
        to: Vec3,
        system: DuctSystem.default('supply-branch'),
        shape: DuctShape.optional(),
        material: DuctMaterial.optional(),
        width: z.number().min(0.5).max(60).optional(),
        height: z.number().min(0.5).max(48).optional(),
        diameter: z.number().min(0.5).max(36).optional(),
        airflowCfm: z.number().min(0).max(15000).optional(),
        insulationR: z.number().min(0).max(16).optional(),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        plenumLocation: z.enum(['attic', 'crawlspace', 'basement', 'conditioned-soffit']).default('attic'),
      },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'hvac_autopopulate',
      title: 'One-click Manual J / D / IMC auto-populate HVAC',
      description:
        'Scan rooms, walls, placed furnishing grates / catalog SKUs, and Priority #1/#2 obstacles to size Manual J heating/cooling loads, place indoor & outdoor HVAC equipment, route Manual D trunks & branches, linesets, condensate drains, ERV, and bath exhaust. Pass syncOnly: true to adopt only newly placed unlinked grates/SKUs without clearing existing HVAC nodes.',
      runsIn: 'operation',
      input: {
        levelId: z.string().optional(),
        codeEdition: z.enum(['IMC-2021', 'UMC-2021']).default('IMC-2021'),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        climateZone: ClimateZone.default('4A'),
        systemType: HvacSystemTypeSchema.default('split-heat-pump'),
        plenumLocation: z.enum(['attic', 'crawlspace', 'basement', 'conditioned-soffit']).default('attic'),
        refrigerant: z.enum(['R-454B', 'R-32', 'R-410A']).optional(),
        includeErv: z.boolean().default(true),
        includeExhaustFans: z.boolean().default(true),
        clearExisting: z.boolean().default(true),
        syncOnly: z.boolean().default(false),
        preserveBlueprintLayout: z.boolean().optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    {
      name: 'hvac_calculate_loads',
      title: 'Calculate ACCA Manual J loads, ASHRAE 62.2 ventilation & IECC insulation',
      description:
        'Compute room-by-room heating/cooling BTU/h, recommended tonnage, CFM, SEER2/HSPF2 equipment sizing, ASHRAE 62.2 fresh-air CFM, IECC insulation takeoff, and cross-trade electrical/gas loads.',
      runsIn: 'operation',
      input: {
        codeEdition: z.enum(['IMC-2021', 'UMC-2021']).default('IMC-2021'),
        climateZone: ClimateZone.default('4A'),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        systemType: HvacSystemTypeSchema.default('split-heat-pump'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'hvac_generate_schedule',
      title: 'Generate Manual J airflow schedule, framing clearance list & priced BOM',
      description:
        'Generate the room-by-room Manual J/D schedule, duct takeoff summary, framing/soffit clearance schedule, electrical coordination table, and priced BOM + IECC insulation CSV.',
      runsIn: 'operation',
      input: {
        codeEdition: z.enum(['IMC-2021', 'UMC-2021']).default('IMC-2021'),
        climateZone: ClimateZone.default('4A'),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        laborRateUsd: z.number().min(20).max(400).default(120),
        materialMarkupPct: z.number().min(0).max(100).default(0),
        salesTaxPct: z.number().min(0).max(25).default(0),
        includeInsulation: z.boolean().default(true),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'hvac_audit_imc',
      title: 'Audit scene for IMC, UMC, ACCA Manual D, IECC & NEC 110.26(E) compliance',
      description:
        'Audit all HVAC equipment, terminals, and ducts for Manual D velocity limits, IECC R-8 attic duct insulation, IMC 307.2 condensate pans, NEC 440.14 disconnects, Priority #1/#2 trade clashes, and unwired electrical loads.',
      runsIn: 'operation',
      input: {
        codeEdition: z.enum(['IMC-2021', 'UMC-2021']).default('IMC-2021'),
        climateZone: ClimateZone.default('4A'),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'hvac_size_duct_network',
      title: 'Size and grade a connected duct network with ACCA Manual D ASP/TEL friction rate',
      description:
        'Deterministically propagate terminal CFM to equipment, derive ACCA Manual D design friction rate from blower external static pressure (ESP), component losses, and total effective length (TEL) when `fan` is supplied, size every duct segment with material roughness (galvanized, ductboard, R-6/R-8 flex) and occupancy velocity caps, and grade existing round, rectangular, or flat-oval sections. Omit `items` to automatically extract and grade the active Pascal scene ductwork via 3D port coincidence. Never invent CFM or blower static.',
      runsIn: 'operation',
      input: {
        items: z.array(ManualDNetworkItemSchema).optional(),
        fan: ManualDFanStaticSchema.optional(),
        occupancy: z.enum(['residential', 'commercial']).default('residential'),
        defaultMaterial: AirDuctMaterial.default('galvanized-sheet'),
        frictionRateInWgPer100Ft: z.number().positive().optional(),
        toleranceM: z.number().nonnegative().default(0.15),
        includePatches: z.boolean().default(false),
        metadataKey: z.string().min(1).default('manualD'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
  ],
}
