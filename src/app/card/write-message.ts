import type { WriteResult } from '../types'

export const outcomes = {
  Busy: 'Device busy. Change was not sent.',
  Stale: 'Reading expired or changed. Change was not sent.',
  Invalid: 'Invalid value. Change was not sent.',
  Rejected: 'Cloud rejected the change.',
  Renewed: 'Session renewed. Outcome unknown. No retry.',
  Unknown: 'Outcome unknown. No retry.',
}

export function writeMessage(result: WriteResult) {
  if (result.kind !== 'Acknowledged') return outcomes[result.kind]
  const prefix = result.pending
    ? 'Cloud accepted the request as pending. '
    : 'Cloud acknowledged the request. '
  const verification = {
    Matched: 'Cloud value matches.',
    Different: 'Cloud still reports a different value.',
    Renewed: 'Session renewed during verification. Value unknown.',
    Unavailable: 'Unable to verify the new value.',
  }
  return prefix + verification[result.check.kind]
}
