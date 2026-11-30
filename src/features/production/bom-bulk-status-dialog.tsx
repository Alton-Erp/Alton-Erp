import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useRequestKey } from '@/hooks/use-request-key'
import { describeDataError } from '@/lib/errors'
import {
  applyBomBulkStatus, previewBomBulkStatus, type BomBulkStatusPreview, type BomBulkStatusResult, type BomBulkTarget,
} from '@/services/production'

const VERB: Record<BomBulkTarget, { title: string; done: string; effect: string }> = {
  APPROVED: { title: 'Activate', done: 'activated', effect: 'Drafts and pending BOMs are submitted and approved, inactive ones reactivated — with the usual BOM checks and approval rules. Approved BOMs are used for new production orders from their effective date; existing orders, stock and history do not change.' },
  INACTIVE: { title: 'Deactivate', done: 'deactivated', effect: 'They are no longer used for new production orders. Existing orders keep their BOM; nothing is deleted and no stock moves.' },
}

/**
 * Confirmation for bulk Activate / Deactivate on the BOM list: the server preview (what changes, what is skipped, what is blocked and
 * why), then one all-or-nothing call. Confirming is possible only when nothing is blocked; the same request key is reused on retry.
 */
export function BomBulkStatusDialog({ target, ids, onClose, onDone, onDeselect }: {
  target: BomBulkTarget | null
  ids: string[]
  onClose: () => void
  onDone: (result: BomBulkStatusResult) => void
  /** Removes these BOMs from the selection (the blocked ones). */
  onDeselect: (ids: string[]) => void
}) {
  const [preview, setPreview] = useState<BomBulkStatusPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const request = useRequestKey()
  const idsKey = ids.join(',')

  useEffect(() => {
    if (!target || ids.length === 0) return
    let cancelled = false
    void Promise.resolve().then(() => {
      if (cancelled) return
      setLoading(true)
      setError(null)
      setPreview(null)
      return previewBomBulkStatus(ids, target).then(
        (p) => { if (!cancelled) setPreview(p) },
        (e: unknown) => { if (!cancelled) setError(describeDataError(e)) },
      ).finally(() => { if (!cancelled) setLoading(false) })
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, idsKey])

  if (!target) return null
  const v = VERB[target]
  const blocked = preview?.lines.filter((l) => l.action === 'BLOCKED') ?? []
  const skipped = preview?.lines.filter((l) => l.action === 'SKIP') ?? []
  const sum = preview?.summary
  // Drafts / pending BOMs are approved (submit + approve); the button says so.
  const approving = (sum?.approve_draft ?? 0) + (sum?.approve_pending ?? 0)
  const confirmLabel = target === 'APPROVED' && approving > 0 ? 'Approve & Activate' : v.title
  const notes = preview?.lines.filter((l) => l.action === 'UPDATE' && l.note) ?? []
  const headline = !sum ? '' : target === 'APPROVED' && sum.update > 0 && approving === sum.update
    ? `${sum.update} BOM${sum.update === 1 ? '' : 's'} will be approved and activated.`
    : `${sum.update} BOM${sum.update === 1 ? '' : 's'} will be ${v.done}.`
  const apply = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await applyBomBulkStatus(ids, target, note.trim() || null, request.key)
      request.renew()
      setNote('')
      onDone(r)
    } catch (e) {
      setError(describeDataError(e))
    } finally {
      setBusy(false)
    }
  }
  const label = (l: { bom_code: string | null; version: number | null }) => (l.bom_code ? `${l.bom_code} v${l.version}` : 'Unknown BOM')

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="sm:max-w-lg" data-testid="bom-bulk-status-dialog">
        <DialogHeader>
          <DialogTitle>{v.title} {ids.length} selected BOM{ids.length === 1 ? '' : 's'}?</DialogTitle>
          <DialogDescription>{v.effect}</DialogDescription>
        </DialogHeader>
        {loading && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Checking the selected BOMs…</p>}
        {preview && (
          <div className="space-y-2 text-sm" data-testid="bom-bulk-status-summary">
            <p className="font-medium" data-testid="bom-bulk-status-headline">{headline}</p>
            <ul className="space-y-0.5 text-sm" data-testid="bom-bulk-status-breakdown">
              <li>Selected: <span className="font-medium tabular-nums">{sum?.selected ?? ids.length}</span></li>
              {target === 'APPROVED' && (sum?.approve_draft ?? 0) > 0 && <li>Draft BOMs to be approved and activated: <span className="font-medium tabular-nums">{sum!.approve_draft}</span></li>}
              {target === 'APPROVED' && (sum?.approve_pending ?? 0) > 0 && <li>Pending BOMs to be approved and activated: <span className="font-medium tabular-nums">{sum!.approve_pending}</span></li>}
              {target === 'APPROVED' && (sum?.reactivate ?? 0) > 0 && <li>Inactive BOMs to be reactivated: <span className="font-medium tabular-nums">{sum!.reactivate}</span></li>}
              {target === 'INACTIVE' && preview.summary.update > 0 && <li>Active BOMs to be deactivated: <span className="font-medium tabular-nums">{preview.summary.update}</span></li>}
              {preview.summary.skip > 0 && <li>{target === 'APPROVED' ? 'Already active' : 'Already inactive'} (skipped): <span className="font-medium tabular-nums">{preview.summary.skip}</span></li>}
              {preview.summary.blocked > 0 && <li className="text-shortage">Blocked: <span className="font-medium tabular-nums">{preview.summary.blocked}</span></li>}
            </ul>
            {notes.length > 0 && blocked.length === 0 && (
              <p className="text-xs text-muted-foreground" data-testid="bom-bulk-status-notes">{notes.slice(0, 5).map((l) => `${label(l)}: ${l.note}`).join(' ')}{notes.length > 5 ? ` … and ${notes.length - 5} more.` : ''}</p>
            )}
            {blocked.length > 0 && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-900" role="alert" data-testid="bom-bulk-status-blocked">
                <p className="font-medium">Nothing will be changed while these are selected:</p>
                <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-xs">
                  {blocked.map((l) => <li key={l.bom_id}><span className="font-medium">{label(l)}</span>{l.sku ? ` (${l.sku})` : ''}: {l.reason}</li>)}
                </ul>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => onDeselect(blocked.map((l) => l.bom_id))} data-testid="bom-bulk-status-deselect">
                  Deselect the {blocked.length} blocked BOM{blocked.length === 1 ? '' : 's'}
                </Button>
              </div>
            )}
            {skipped.length > 0 && blocked.length === 0 && (
              <p className="text-xs text-muted-foreground">Skipped: {skipped.slice(0, 8).map(label).join(', ')}{skipped.length > 8 ? ` and ${skipped.length - 8} more` : ''}.</p>
            )}
            <div className="space-y-1">
              <Label htmlFor="bom-bulk-note">Note (optional, kept in the audit log)</Label>
              <Input id="bom-bulk-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>
        )}
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" data-testid="bom-bulk-status-error">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={() => void apply()} disabled={busy || loading || !preview || blocked.length > 0 || preview.summary.update === 0}
            variant={target === 'INACTIVE' ? 'destructive' : 'default'} data-testid="bom-bulk-status-confirm">
            {busy && <Loader2 className="animate-spin" />} {busy && approving > 0 ? 'Approving…' : `${confirmLabel} ${preview ? preview.summary.update : ''} BOM${preview?.summary.update === 1 ? '' : 's'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
