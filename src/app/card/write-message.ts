import type { ActionResult, WriteResult } from '../types'

export function writeMessage(result: WriteResult | ActionResult) {
  if (result.kind !== 'Acknowledged') {
    return {
      Busy: 'Device busy. Nothing sent.',
      Unsent: 'Device unreachable. Nothing sent.',
      Stale: 'Settings changed. Nothing sent.',
      Invalid: 'Invalid value. Nothing sent.',
      Rejected: 'Request rejected.',
      Renewed: 'Session renewed. Check the device before trying again.',
      Unknown: 'Delivery uncertain. Check the device before trying again.',
      Pending: 'Pending. Check the device for completion.',
    }[result.kind]
  }
  if (!('check' in result)) return 'Sent. Completion unconfirmed.'
  if (result.pending) return 'Pending. Check the device for completion.'
  return {
    Matched: '',
    Different: 'Device reports a different value.',
    Renewed: 'Session renewed. Change unconfirmed.',
    Unavailable: 'Change unconfirmed. Check the device.',
  }[result.check.kind]
}
