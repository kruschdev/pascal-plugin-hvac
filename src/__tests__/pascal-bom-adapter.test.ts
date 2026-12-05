import { describe, expect, test } from 'bun:test'
import { buildHvacBom, buildHvacPascalBom } from '../imc/pricing'

describe('pascal-plugin-hvac BOM adapter regressions', () => {
  test('guards Object.prototype lookups, skips hidden nodes, avoids ductless dampers/mastic, and maps rough-in equipment', () => {
    const bom = buildHvacBom({
      eqProto: { id: 'eqProto', type: 'hvac:equipment', equipmentKind: 'constructor' as any },
      eqHidden: { id: 'eqHidden', type: 'hvac:equipment', equipmentKind: 'gas-furnace-96', visible: false },
      ductHidden: {
        id: 'ductHidden',
        type: 'hvac:duct-run',
        system: 'supply-trunk',
        material: 'galvanized-sheet',
        shape: 'round',
        diameter: 10,
        path: [
          [0, 3, 0],
          [10, 3, 0],
        ],
        visible: false,
      },
      eqRough: { id: 'eqRough', type: 'hvac:equipment', equipmentKind: 'gas-furnace-96', roughInOnly: true },
      eqStd: { id: 'eqStd', type: 'hvac:equipment', equipmentKind: 'gas-furnace-96' },
      plProto: { id: 'plProto', type: 'hvac:plenum', plenumKind: 'toString' as any },
      termProto: { id: 'termProto', type: 'hvac:terminal', terminalKind: 'valueOf' as any },
    })
    expect(Number.isFinite(bom.grandTotalUsd)).toBe(true)
    expect(bom.lines.every((l) => typeof l.item === 'string' && l.item.length > 0)).toBe(true)

    // Ductless mini-split with insulated-copper + pvc-condensate must NOT bill start collars/dampers or UL-181 mastic
    const ductlessBom = buildHvacBom(
      {
        out1: { id: 'out1', type: 'hvac:equipment', equipmentKind: 'mini-split-outdoor' },
        in1: { id: 'in1', type: 'hvac:equipment', equipmentKind: 'mini-split-indoor' },
      },
      {
        schedule: {
          equipmentCount: 2,
          plenumCount: 0,
          terminalCount: 0,
          ductRunCount: 2,
          totalDuctLengthFt: 45,
          totalSupplyCfm: 400,
          totalReturnCfm: 400,
          ductSummary: [
            {
              system: 'refrigerant-lineset',
              material: 'insulated-copper',
              shape: 'round',
              sizeLabel: '3/8" + 5/8"',
              runCount: 1,
              totalLengthFt: 25,
            },
            {
              system: 'condensate-drain',
              material: 'pvc-condensate',
              shape: 'round',
              sizeLabel: '3/4"',
              runCount: 1,
              totalLengthFt: 20,
            },
          ],
          equipmentList: [],
          terminalList: [],
        } as any,
      },
    )
    expect(ductlessBom.lines.some((l) => l.item.includes('Start Collars'))).toBe(false)
    expect(ductlessBom.lines.some((l) => l.item.includes('UL-181 Mastic'))).toBe(false)

    // Rough-in-only equipment maps to costScope: 'rough-in' with distinct SKU and sanitized labor rate
    const frag = buildHvacPascalBom(
      {
        eqRough: { id: 'eqRough', type: 'hvac:equipment', equipmentKind: 'gas-furnace-96', roughInOnly: true },
        eqStd: { id: 'eqStd', type: 'hvac:equipment', equipmentKind: 'gas-furnace-96' },
      },
      { laborRateUsd: Number.NaN },
    )
    const roughLine = frag.lines.find((l) => l.identity.name.includes('Owner-Supplied Mechanical Rough-In'))
    const stdLine = frag.lines.find(
      (l) => l.identity.name.includes('96% AFUE') && !l.identity.name.includes('Rough-In'),
    )
    expect(roughLine?.provenance.costScope).toBe('rough-in')
    expect(stdLine?.provenance.costScope).toBe('assembly')
    expect(roughLine?.identity.sku).not.toBe(stdLine?.identity.sku)
    expect(roughLine?.cost.laborRateUsd).toBe(120)
  })
})
