// Hands the lines imported on the Sales Orders list to the New Sales Order page. In memory only, taken once:
// reloading the page or going Back to it never adds the products a second time, and nothing is stored.
import type { ImportedLine } from './so-excel-import-model.ts'

export interface SoImportPayload {
  lines: ImportedLine[]
  fileName: string
  combinedRows: number
  skippedRows: number
}

const pending = new Map<string, SoImportPayload>()

/** Keeps the payload for the next page; returns the one-time token to pass in the navigation state. */
export function putSoImport(payload: SoImportPayload): string {
  pending.clear()
  const token = crypto.randomUUID()
  pending.set(token, payload)
  return token
}

/** The payload for this token, removed so it can be used only once. */
export function takeSoImport(token: unknown): SoImportPayload | null {
  if (typeof token !== 'string') return null
  const p = pending.get(token) ?? null
  pending.delete(token)
  return p
}
