// BOM list bulk Activate / Deactivate (migration 20261231091200): selection in the data table, page wiring, statuses.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { BOM_STATUS_LABELS } from '../../src/features/production/production-model.ts'
import { LIFECYCLE_LABELS } from '../../src/features/versions/version-model.ts'

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')

describe('INACTIVE status', () => {
  it('has a label everywhere BOM statuses are shown', () => {
    assert.equal(BOM_STATUS_LABELS.INACTIVE, 'Inactive')
    assert.equal(LIFECYCLE_LABELS.INACTIVE, 'Inactive')
    assert.match(read('src/types/database-production.ts'), /'ARCHIVED' \| 'INACTIVE'/)
  })
})

describe('data table selection', () => {
  const dt = read('src/components/common/data-table.tsx')
  it('a checkbox per row (not opening the row) and a header checkbox for the page, indeterminate when partly selected', () => {
    assert.match(dt, /data-testid="select-page"/)
    assert.ok(dt.includes('el.indeterminate = pageSelected > 0 && pageSelected < pageIds.length'))
    assert.ok(dt.includes('onClick={(e) => e.stopPropagation()}'))
    assert.ok(dt.includes('onChange={(e) => setSelected(pageIds, e.target.checked)}'))
  })
  it('select every row matching the search and filters (all pages), selected count, clear selection', () => {
    assert.ok(dt.includes('const matchingIds = filtered.map(getRowId)'))
    assert.ok(dt.includes('onClick={() => setSelected(matchingIds, true)}'))
    assert.match(dt, /data-testid="selection-count"/)
    assert.match(dt, /data-testid="clear-selection"/)
  })
})

describe('BOM list wiring', () => {
  const page = read('src/pages/production/boms-page.tsx')
  const dialog = read('src/features/production/bom-bulk-status-dialog.tsx')
  it('All / Active / Inactive filters with counts; existing filters kept', () => {
    for (const s of ["{ value: 'ALL', label: `All BOMs${countOf('ALL')}` }", "{ value: 'APPROVED', label: `Active${countOf('APPROVED')}` }",
      "{ value: 'INACTIVE', label: `Inactive${countOf('INACTIVE')}` }", "{ value: 'ARCHIVED', label: `Archived${countOf('ARCHIVED')}` }"]) assert.ok(page.includes(s), s)
  })
  it('Activate / Deactivate Selected are disabled without a selection or the permission', () => {
    assert.ok(page.includes("disabled={selectedListed.size === 0 || !canActivate}"))
    assert.ok(page.includes("disabled={selectedListed.size === 0 || !canDeactivate}"))
    assert.ok(page.includes("const canActivate = has('production_bom.approve')"))
    assert.ok(page.includes("const canDeactivate = has('production_bom.update')"))
  })
  it('selection kept across search / sort / pages; a list filter change clears it; list and counts refresh after a change', () => {
    assert.ok(page.includes('onChange={(v) => { clearSelection(); setFilter(v) }}'))
    assert.ok(page.includes('onValueChange={(v) => { clearSelection(); setTypeFilter(v) }}'))
    assert.ok(page.includes("onCheckedChange={(v) => { clearSelection(); setVersions(v === true ? 'all' : 'latest') }}"))
    assert.ok(page.includes('boms.reload()') && page.includes('setCountsRefresh((n) => n + 1)'))
  })
  it('the dialog previews on the server, blocks confirming while any BOM is blocked, and uses one request key (no duplicates)', () => {
    assert.ok(dialog.includes('previewBomBulkStatus(ids, target)'))
    assert.ok(dialog.includes('applyBomBulkStatus(ids, target, note.trim() || null, request.key)'))
    assert.ok(dialog.includes('disabled={busy || loading || !preview || blocked.length > 0 || preview.summary.update === 0}'))
    assert.match(dialog, /Deselect the \{blocked\.length\} blocked BOM/)
  })
  it('Approve & Activate: drafts and pending BOMs counted separately; headline and button say approve and activate (20261231091300)', () => {
    assert.ok(dialog.includes("const confirmLabel = target === 'APPROVED' && approving > 0 ? 'Approve & Activate' : v.title"))
    assert.ok(dialog.includes('will be approved and activated.'))
    for (const s of ['Draft BOMs to be approved and activated', 'Pending BOMs to be approved and activated', 'Inactive BOMs to be reactivated']) assert.ok(dialog.includes(s), s)
  })
})
