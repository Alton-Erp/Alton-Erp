// Window event that screens of this app raise after they change data the fulfilment dashboard shows (dispatch,
// cancellation, reservation, production, receipt). The dashboard reloads on it; nothing polls the database.
export const FULFILMENT_DATA_CHANGED = 'alton:fulfilment-data-changed'

export function notifyFulfilmentDataChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(FULFILMENT_DATA_CHANGED))
}
