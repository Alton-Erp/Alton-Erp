// BOM component "Subtract / Return to Inventory" (migration 20261231091100): line model, estimate and wiring (no browser, no database).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { planQty } from '../../src/features/inventory/whole-units.ts'
import { applyTemplateLines, compareBoms, itemsFromLines, lineChanges, linesFromItems, newLine } from '../../src/features/production/bom-tools-model.ts'
import { maxRecoverable, rejectedRecoveryProblem, returnedQuantity } from '../../src/features/production/production-v2-model.ts'

const item = (id: string, sku: string, qty: number, ret?: boolean) => ({
  component_product_id: id, sku, product_name: sku, inventory_unit: 'PCS', unit: 'PCS', quantity_required: qty, wastage_percentage: 0, notes: null,
  ...(ret === undefined ? {} : { return_to_stock: ret }),
})

describe('the setting on component lines', () => {
  it('1. defaults to unchecked (new lines, and items saved before the setting existed)', () => {
    assert.equal(newLine().returnToStock, false)
    assert.equal(linesFromItems([item('a', 'A', 1)])[0].returnToStock, false)
    assert.equal(linesFromItems([item('a', 'A', 1, false)])[0].returnToStock, false)
  })
  it('2. read from the BOM and sent back when saving (each component on its own)', () => {
    const lines = linesFromItems([item('a', 'A', 1, true), item('b', 'B', 2, false)])
    assert.deepEqual(lines.map((l) => l.returnToStock), [true, false])
    assert.deepEqual(itemsFromLines(lines).map((i) => [i.component_product_id, i.return_to_stock]), [['a', true], ['b', false]])
  })
  it('13. copying a template keeps the setting in an independent copy; changing the copy leaves the template unchanged', () => {
    const tpl = linesFromItems([item('a', 'A', 1, true)])
    const { lines } = applyTemplateLines([], tpl, 'replace')
    assert.equal(lines[0].returnToStock, true)
    lines[0].returnToStock = false
    assert.equal(tpl[0].returnToStock, true)
  })
  it('merging a template keeps the existing line\'s own setting (only the quantity is added)', () => {
    const current = linesFromItems([item('a', 'A', 2, false)])
    const r = applyTemplateLines(current, linesFromItems([item('a', 'A', 1, true), item('b', 'B', 1, true)]), 'add')
    assert.deepEqual(r.lines.map((l) => [l.product!.sku, l.quantity, l.returnToStock]), [['A', '3', false], ['B', '1', true]])
  })
  it('a changed setting counts as a change against the base BOM', () => {
    const base = linesFromItems([item('a', 'A', 1, false)])
    const now = base.map((l) => ({ ...l, returnToStock: true }))
    assert.deepEqual(lineChanges(base, now).changed, ['A'])
  })
})

describe('estimated credit shown before completing (accepted quantity; the database posts the exact figure)', () => {
  it('example: 2 per unit × 60 accepted = 120 (100 planned is irrelevant)', () => assert.equal(returnedQuantity(2, 60, 'PCS'), 120))
  it('decimals: the existing rule, 3 decimals rounded up (planQty / private.plan_qty)', () => {
    assert.equal(returnedQuantity(0.125, 60, 'KG'), 7.5)
    assert.equal(returnedQuantity(0.3333, 3, 'KG'), 1, '0.9999 → 1.000 (3 decimals, rounded up)')
    assert.equal(returnedQuantity(0.1, 3, 'KG'), 0.3, 'no floating-point drift')
    assert.equal(returnedQuantity(0.1, 3, 'KG'), planQty(0.3, 'KG'))
  })
  it('whole pieces: the existing rule, rounded up to whole pieces (same as the material standard)', () => {
    assert.equal(returnedQuantity(0.5, 3, 'PCS'), 2)
    assert.equal(returnedQuantity(1.5, 2, 'PCS'), 3)
    assert.equal(returnedQuantity(0.5, 3, 'NOS'), planQty(1.5, 'NOS'))
  })
  it('nothing accepted → nothing returned', () => assert.equal(returnedQuantity(2, 0, 'PCS'), 0))
})

describe('recovery from rejected units (same rules as the database)', () => {
  const line = { sku: 'MOULD', unit: 'PCS', quantity_per_unit: 1 }
  const kg = { sku: 'TRIM', unit: 'KG', quantity_per_unit: 0.125 }
  it('optional: blank or 0 is fine', () => {
    assert.equal(rejectedRecoveryProblem({ value: '', reason: '' }, line, 4), null)
    assert.equal(rejectedRecoveryProblem({ value: '0', reason: '' }, line, 0), null)
  })
  it('maximum = BOM quantity for the rejected units (no rounding up)', () => {
    assert.equal(maxRecoverable(1, 4), 4)
    assert.equal(maxRecoverable(0.125, 3), 0.375)
    assert.equal(rejectedRecoveryProblem({ value: '4', reason: 'Cracked' }, line, 4), null)
    assert.match(rejectedRecoveryProblem({ value: '5', reason: 'Cracked' }, line, 4) ?? '', /at most 4 PCS/)
    assert.match(rejectedRecoveryProblem({ value: '0.376', reason: 'Trimmed' }, kg, 3) ?? '', /at most 0.375 KG/)
  })
  it('UOM: whole pieces for piece units, 3 decimals otherwise', () => {
    assert.match(rejectedRecoveryProblem({ value: '1.5', reason: 'Cracked' }, line, 4) ?? '', /whole PCS/)
    assert.match(rejectedRecoveryProblem({ value: '0.1234', reason: 'Trimmed' }, kg, 10) ?? '', /up to 3 decimals/)
  })
  it('needs rejected units and a reason', () => {
    assert.match(rejectedRecoveryProblem({ value: '1', reason: 'Cracked' }, line, 0) ?? '', /no rejected units/)
    assert.match(rejectedRecoveryProblem({ value: '1', reason: ' x ' }, line, 4) ?? '', /enter the reason/)
  })
})

describe('costing: a returned component is not a material cost (frontend = database rule)', () => {
  const bom = (ret: boolean) => ({ id: ret ? 'b2' : 'b1', label: ret ? 'returned' : 'consumed', output_quantity: 1, items: [
    { component_product_id: 'raw', sku: 'RAW', product_name: 'Raw', unit: 'KG', quantity_required: 3, wastage_percentage: 0 },
    { component_product_id: 'mould', sku: 'MOULD', product_name: 'Mould', unit: 'PCS', quantity_required: 2, wastage_percentage: 0, return_to_stock: ret },
  ] })
  it('compare BOMs: totals and the returned line\'s cost leave it out', () => {
    const r = compareBoms([bom(false), bom(true)], (id) => (id === 'raw' ? 10 : 50))
    assert.deepEqual(r.totals.map((t) => t.perUnit), [130, 30])
    assert.equal(r.rows.find((x) => x.component_product_id === 'mould')!.cells[1].cost, null)
  })
})

describe('wiring', () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')
  it('Generate Multiple: a checkbox per component row, labelled, unchecked by default', () => {
    const editor = read('src/features/production/bom-component-editor.tsx')
    assert.ok(editor.includes('Subtract / Return to Inventory'))
    assert.match(editor, /type="checkbox"[^>]*checked=\{l\.returnToStock\}/)
    assert.match(editor, /onChange=\{\(e\) => update\(l\.key, \{ returnToStock: e\.target\.checked \}\)\}/)
  })
  it('BOM page: shown and kept when reopening; an unknown value is never sent as false', () => {
    const page = read('src/pages/production/bom-editor-page.tsx')
    assert.ok(page.includes('returnToStock: i.return_to_stock === true'))
    assert.ok(page.includes('...(l.returnToStock === undefined ? {} : { return_to_stock: l.returnToStock })'))
    assert.ok(page.includes('Subtract / Return to Inventory'))
  })
  it('a returned component is not a material cost estimate, and not in the consumption entry', () => {
    assert.ok(read('src/features/production/bom-component-info.ts').includes('lines.filter((l) => l.product && !l.returnToStock)'))
    const v2 = read('src/features/production/production-v2-components.tsx')
    assert.ok(v2.includes("lines.filter((l) => l.order_material_id && !l.return_to_stock)"))
    assert.ok(v2.includes('Returned to inventory on completion'))
  })
  it('the stock movement type has a label', () => {
    assert.match(read('src/features/inventory/inventory-model.ts'), /PRODUCTION_COMPONENT_RETURN: 'Returned from production'/)
  })
  it('the migration posts credits through the existing ledger, once per receipt, and reverses them with linked entries', () => {
    const sql = read('supabase/migrations/20261231091100_bom_component_return_to_stock.sql')
    assert.ok(sql.includes("private.post_movement(v_r.company_id, 'PRODUCTION_COMPONENT_RETURN'"))
    assert.ok(sql.includes('constraint production_component_returns_once unique (output_receipt_id, order_material_id, credit_kind)'))
    assert.ok(sql.includes('private.reverse_ledger_transaction(new.company_id, v_r.inventory_transaction_id'))
    assert.ok(sql.includes('after insert or update of status on public.production_output_receipts'))
    assert.ok(sql.includes("v_q := greatest(v_std - v_done, 0);"), 'cumulative: standard for the total accepted minus what is already credited')
    assert.ok(sql.includes('v_std := private.plan_qty('), 'existing quantity rule')
    assert.ok(sql.includes("count(*) filter (where not r)::int"), 'BOM cost snapshot leaves returned lines out')
    assert.ok(sql.includes('and not m.return_to_stock) as standard_planned'), 'production cost report standard leaves them out')
    assert.ok(sql.includes("'PRODUCTION_COMPONENT_RETURN')  -- Subtract / Return to Inventory"), 'costed returns take part in lot valuation')
    assert.ok(sql.includes('greatest(round((v_cost - v_recov) / v_good, 4), 0)'), 'finished goods at net cost, never negative')
    assert.ok(sql.includes("perform private.production_component_return_plan(") || sql.includes('private.production_component_return_plan(v_order, v_good, v_rej, v_lots, null)'))
    assert.ok(sql.includes("private.production_component_return_plan(v_order, new.good_quantity, 0, '{}'::jsonb, new.id), null, true)"), 'step receipt: accepted only, unvalued')
    assert.ok(!/service_role'\)|security definer[\s\S]{0,40}grant execute[^;]*private\.production_receipt_component_returns[^;]*authenticated/.test(sql))
  })
})
