import { describe, expect, test } from 'bun:test'
import { auditSceneHvac } from '../imc/audit'
import { planHvacAutoPopulate } from '../imc/autopopulate'
import type { SceneNodeLike } from '../imc/framing-interop'

type N = SceneNodeLike
const wall = (id: string, s: [number, number], e: [number, number], t = 0.16): [string, N] => [
  id,
  { id, type: 'wall', parentId: 'lvl', start: s, end: e, height: 2.74, thickness: t } as unknown as N,
]
const zone = (id: string, name: string, polygon: Array<[number, number]>): [string, N] => [
  id,
  { id, type: 'zone', parentId: 'lvl', name, polygon } as unknown as N,
]
const door = (id: string, wallId: string, offset: number): [string, N] => [
  id,
  {
    id,
    type: 'door',
    parentId: wallId,
    wallId,
    position: [offset, 1.2, 0],
    width: 0.91,
    height: 2.44,
  } as unknown as N,
]

describe('Placement audit fixes (vault wall registers, bedroom transfer grilles, wall-backed condensers)', () => {
  test('PLC-01: vaulted-room wall register stays out of garage-backed walls and door spans', () => {
    // West Bedroom/Kitchen block, central vaulted Great Room [4..10], East attached Garage [10..14] with a 3'-0" fire door at (10, 4)
    const nodes: Record<string, N> = Object.fromEntries([
      ['lvl', { id: 'lvl', type: 'level', height: 2.74 } as unknown as N],
      wall('w_n', [0, 0], [14, 0]),
      wall('w_w', [0, 0], [0, 8]),
      wall('w_s', [0, 8], [14, 8]),
      wall('w_e', [14, 0], [14, 8]),
      wall('w_spine', [4, 0], [4, 8]),
      wall('w_gar', [10, 0], [10, 8]),
      door('d_fire', 'w_gar', 4),
      door('d_spine', 'w_spine', 4),
      zone('z_br', 'Bedroom 1', [[0, 0], [4, 0], [4, 8], [0, 8]]),
      zone('z_great', 'Great Room', [[4, 0], [10, 0], [10, 8], [4, 8]]),
      zone('z_gar', 'Garage', [[10, 0], [14, 0], [14, 8], [10, 8]]),
      [
        'ceil_v',
        {
          id: 'ceil_v',
          type: 'ceiling',
          parentId: 'lvl',
          name: 'Great Room Vault',
          vaulted: true,
          polygon: [[4, 0], [10, 0], [10, 8], [4, 8]],
          metadata: {
            vaulted: true,
            spanMin: 4,
            spanMax: 10,
            runMin: 0,
            runMax: 8,
            interiorSpringlineM: 2.74,
            peakHeightM: 4.5,
            collarTieTopY: 4.45,
          },
        } as unknown as N,
      ],
      [
        'r_flat',
        {
          id: 'r_flat',
          type: 'roof-segment',
          parentId: 'lvl',
          roofType: 'hip',
          width: 14.2,
          depth: 8.2,
          overhang: 0.75,
          pitch: 18,
          position: [7, 2.74, 4],
        } as unknown as N,
      ],
    ])

    const plan = planHvacAutoPopulate(nodes, { levelId: 'lvl', climateZone: '4A', systemType: 'split-heat-pump' })
    const regs = plan.terminals.filter((t) => t.roomName === 'Great Room' && t.terminalKind === 'supply-wall-register')
    expect(regs.length).toBeGreaterThanOrEqual(1)
    for (const r of regs) {
      // never mounted on the garage fire-separation wall (x = 10) or within 0.7 m of its door
      expect(r.position[0]).toBeLessThan(9.7)
      expect(Math.hypot(r.position[0] - 10, r.position[2] - 4)).toBeGreaterThan(0.7)
      // wall registers carry a real inward-facing rotation (not the default 0 on every wall)
      expect(Number.isFinite(r.rotation)).toBe(true)
    }
    const westWallRegs = regs.filter((r) => r.position[0] < 5)
    for (const r of westWallRegs) {
      expect(Math.abs(r.rotation)).toBeGreaterThan(1.0)
    }
  })

  test('PLC-02: bedroom transfer grille never vents through the wall into an unzoned covered porch', () => {
    const nodes: Record<string, N> = Object.fromEntries([
      ['lvl', { id: 'lvl', type: 'level', height: 2.74 } as unknown as N],
      // Porch-side wall FIRST so the pre-fix tie-break prefers it.
      wall('w_spine_n', [4, 0], [4, 4]),
      wall('w_porch_s', [4, 4], [10, 4]),
      wall('w_hn', [0, 0], [10, 0]),
      wall('w_he', [10, 0], [10, 8]),
      wall('w_hs', [10, 8], [-4, 8]),
      wall('w_gn', [-4, 0], [0, 0]),
      wall('w_gw', [-4, 0], [-4, 8]),
      wall('w_gsep', [0, 0], [0, 8]),
      wall('w_br_s', [0, 4], [4, 4], 0.14),
      wall('w_bath_s', [0, 6], [4, 6], 0.14),
      wall('w_gr_w', [4, 4], [4, 8]),
      zone('z_gar', 'Garage', [[-4, 0], [0, 0], [0, 8], [-4, 8]]),
      zone('z_br', 'Bedroom 1', [[0, 0], [4, 0], [4, 4], [0, 4]]),
      zone('z_bath', 'Hall Bath', [[0, 4], [4, 4], [4, 6], [0, 6]]),
      zone('z_hall', 'Hallway', [[0, 6], [4, 6], [4, 8], [0, 8]]),
      // Great Room only covers the SOUTH half; the north half [4..10]x[0..4] is an unzoned open porch.
      zone('z_great', 'Great Room', [[4, 4], [10, 4], [10, 8], [4, 8]]),
      [
        'r_flat',
        {
          id: 'r_flat',
          type: 'roof-segment',
          parentId: 'lvl',
          roofType: 'hip',
          width: 14.2,
          depth: 8.2,
          overhang: 0.75,
          pitch: 18,
          position: [3, 2.74, 4],
        } as unknown as N,
      ],
    ])
    const plan = planHvacAutoPopulate(nodes, { levelId: 'lvl', climateZone: '4A', systemType: 'split-heat-pump' })
    const transfer = plan.terminals.find((t) => t.terminalKind === 'transfer-grille' && t.roomName === 'Bedroom 1')
    expect(transfer).toBeDefined()
    const onPorchWall = Math.abs(transfer!.position[0] - 3.87) < 0.3 && transfer!.position[2] < 3.7
    expect(onPorchWall).toBe(false)
  })

  test('PLC-03 (invariant guard): ground condenser stays wall-backed and condenser-clearance audit-clean', () => {
    // West house block [-8.5..2.2] x [-8.2..6.1]; attached garage [2.2..8.5] x [-5.5..0.9] with the air handler inside.
    const nodes: Record<string, N> = Object.fromEntries([
      ['lvl', { id: 'lvl', type: 'level', height: 2.74 } as unknown as N],
      wall('w_hn', [-8.5, -8.2], [2.2, -8.2]),
      wall('w_hw', [-8.5, -8.2], [-8.5, 6.1]),
      wall('w_hs', [-8.5, 6.1], [2.2, 6.1]),
      wall('w_fire', [2.2, -5.5], [2.2, 6.1]),
      wall('w_hn2', [2.2, -8.2], [2.2, -5.5]),
      wall('w_gn', [2.2, -5.5], [8.5, -5.5]),
      wall('w_ge', [8.5, -5.5], [8.5, 0.9]),
      wall('w_gs', [8.5, 0.9], [2.2, 0.9]),
      zone('z_liv', 'Living Room', [[-3.5, -1.8], [2.2, -1.8], [2.2, 6.1], [-3.5, 6.1]]),
      zone('z_kit', 'Kitchen', [[-3.5, -5.5], [2.2, -5.5], [2.2, -1.8], [-3.5, -1.8]]),
      zone('z_br1', 'Bedroom 1', [[-8.5, -8.2], [-3.5, -8.2], [-3.5, -3.7], [-8.5, -3.7]]),
      zone('z_br2', 'Bedroom 2', [[-8.5, 1.6], [-3.5, 1.6], [-3.5, 6.1], [-8.5, 6.1]]),
      zone('z_hall', 'Hallway', [[-8.5, -3.7], [-3.5, -3.7], [-3.5, 1.6], [-8.5, 1.6]]),
      zone('z_gar', 'Garage', [[2.2, -5.5], [8.5, -5.5], [8.5, 0.9], [2.2, 0.9]]),
    ])
    const plan = planHvacAutoPopulate(nodes, { levelId: 'lvl', climateZone: '4A', systemType: 'split-heat-pump' })
    const cond = plan.equipment.find((e) => e.equipmentKind === 'heat-pump-condenser')
    expect(cond).toBeDefined()
    const [cx, , cz] = cond!.position
    // nearest wall segment
    let best: { d: number; along: number; len: number } | null = null
    for (const n of Object.values(nodes)) {
      if (n.type !== 'wall') continue
      const [sx, sz] = n.start as [number, number]
      const [ex, ez] = n.end as [number, number]
      const dx = ex - sx
      const dz = ez - sz
      const len = Math.hypot(dx, dz)
      const t = Math.max(0, Math.min(1, ((cx - sx) * dx + (cz - sz) * dz) / (len * len)))
      const d = Math.hypot(cx - (sx + dx * t), cz - (sz + dz * t))
      if (!best || d < best.d) best = { d, along: t * len, len }
    }
    expect(best).not.toBeNull()
    expect(best!.along).toBeGreaterThanOrEqual(0.5)
    expect(best!.along).toBeLessThanOrEqual(best!.len - 0.5)
    // Auto-populated placement stays audit-clean for condenser clearances
    const audit = auditSceneHvac({ ...nodes, ...Object.fromEntries([...plan.equipment].map((e) => [e.id, { ...e, type: 'hvac:equipment', parentId: 'lvl' } as unknown as N])) })
    expect(audit.findings.filter((f) => /IMC 304|M1403/.test(f.codeRef) && f.severity === 'error').length).toBe(0)
  })
})
