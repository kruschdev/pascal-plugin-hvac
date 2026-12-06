import { describe, expect, it } from 'bun:test'
import { auditSceneHvac } from '../imc/index'

describe('IMC 505.1 Range Hood Alignment Audit (MEP-VIS-05)', () => {
  it('warns when a range-hood is misaligned > 0.75m XZ from a placed kitchen range', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.438, children: ['range1', 'hood1'] },
      range1: {
        id: 'range1',
        type: 'catalog:sku-item',
        name: '30" Slide-In Gas Range',
        parentId: 'lvl1',
        position: [0.06, 0, -2.68],
      },
      hood1: {
        id: 'hood1',
        type: 'hvac:equipment',
        equipmentKind: 'range-hood',
        name: 'Kitchen Range Exhaust Hood',
        parentId: 'lvl1',
        position: [1.7, 1.75, -1.26],
      },
    }
    const res = auditSceneHvac(nodes)
    expect(res.findings.some((f) => f.codeRef === 'IMC 505.1 / Range Hood Alignment' && f.nodeIds.includes('hood1'))).toBe(true)
  })

  it('passes when the range-hood is aligned directly above the kitchen range', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.438, children: ['range1', 'hood1'] },
      range1: {
        id: 'range1',
        type: 'catalog:sku-item',
        name: '30" Slide-In Gas Range',
        parentId: 'lvl1',
        position: [0.06, 0, -2.68],
      },
      hood1: {
        id: 'hood1',
        type: 'hvac:equipment',
        equipmentKind: 'range-hood',
        name: 'Kitchen Range Exhaust Hood',
        parentId: 'lvl1',
        position: [0.06, 1.62, -2.74],
      },
    }
    const res = auditSceneHvac(nodes)
    expect(res.findings.some((f) => f.codeRef === 'IMC 505.1 / Range Hood Alignment')).toBe(false)
  })

  it('resolves zone-parented ranges, skips hidden nodes, and ignores non-appliance Range Hood / Art items', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.743, children: ['z_kit', 'hood1', 'art1'] },
      z_kit: { id: 'z_kit', type: 'zone', name: 'Kitchen', parentId: 'lvl1', children: ['range_zone'] },
      range_zone: {
        id: 'range_zone',
        type: 'furnishings:item',
        name: '36" Induction Cooktop',
        parentId: 'z_kit',
        position: [2.5, 0, -1.0],
      },
      art1: {
        id: 'art1',
        type: 'furnishings:item',
        name: 'Mountain Range Painting',
        parentId: 'lvl1',
        position: [-5, 1.5, -5],
      },
      hood1: {
        id: 'hood1',
        type: 'hvac:equipment',
        equipmentKind: 'range-hood',
        name: 'Kitchen Hood',
        parentId: 'lvl1',
        position: [0, 1.8, 0],
      },
    }
    expect(
      auditSceneHvac(nodes).findings.some((f) => f.codeRef === 'IMC 505.1 / Range Hood Alignment'),
    ).toBe(true)

    const hiddenNodes = {
      ...nodes,
      hood1: { ...nodes.hood1, visible: false },
    }
    expect(
      auditSceneHvac(hiddenNodes).findings.some((f) => f.codeRef === 'IMC 505.1 / Range Hood Alignment'),
    ).toBe(false)
  })
})
