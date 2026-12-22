import { platform } from './platform/platform'
import type { Prompt } from './platform/types'

const messages = {
  AlreadyRunning: 'Mi Home Toolkit is already running. Close this window and use the first copy.',
  DataUnavailable: 'Cannot open the app data folder. Check its permissions, then restart Mi Home Toolkit.',
  Cancelled: 'Sign-in cancelled.',
  StaleChallenge: 'This prompt has expired. Sign in again.',
  StaleSession: 'This session has changed. Refresh the device list.',
  SessionExpired: 'Your Xiaomi session expired. Sign in again.',
  InvalidCountry: 'Choose a supported server location.',
  InvalidParams: 'Enter valid JSON for the command parameters.',
  QrExpired: 'This QR code expired. Request a new code to try again.',
  QrRejected: 'QR sign-in was not approved. Try a new code or use your password.',
  LoginFailed: 'Sign-in failed. Check your credentials and connection, then try again.',
  InvalidCredentials: 'Sign-in failed. Check your account and password.',
  VerificationRequired:
    'Complete verification in your Xiaomi Account, then sign in here again.',
  RateLimited: 'Too many verification codes requested. Try again tomorrow.',
  TimedOut: 'Verification timed out. Sign in again.',
  TooManyAnswers: 'Verification limit reached. Start a new sign-in.',
  StorageUnavailable:
    'Cannot open this saved account. Unlock your system credential store or sign in with your password.',
  RestoreFailed:
    'Could not verify this account. Check your connection and retry, or sign in with your password.',
  RequestFailed: 'Request failed. Check your connection and try again.',
  LanOnly: 'Not available with LAN only.',
  RawUnavailable: 'Device changed. Command not sent. Refresh devices before retrying.',
  RawBusy: 'Another change is in progress. Try again shortly.',
  RawUnsent: 'LAN unavailable. Command not sent.',
  RawRejected: 'Device rejected this command.',
  RawTooLarge: 'Command too large for LAN.',
  CommandInterrupted:
    'Session renewed. The command was not repeated. Check the device before trying again.',
}

export class CommandError extends Error {
  constructor(
    readonly kind: keyof typeof messages,
    readonly xiaomiCode?: number
  ) {
    super(messages[kind])
  }
}

// Reject with a local message even when IPC fails before command dispatch.
export function command<T, Event = Prompt>(
  name: string,
  args?: Record<string, unknown>,
  prompts?: (prompt: Event) => void
): Promise<T> {
  return platform.dispatch<T, Event>(name, args, prompts).catch((error: unknown) => {
    if (error && typeof error === 'object' && 'kind' in error && typeof error.kind === 'string') {
      if (error.kind === 'RawCloudError') {
        const code = 'code' in error && error.code
        if (
          typeof code === 'number' &&
          Number.isInteger(code) &&
          code !== 0 &&
          code >= -2147483648 &&
          code <= 2147483647 &&
          'rejected' in error &&
          typeof error.rejected === 'boolean'
        )
          throw new CommandError(error.rejected ? 'RawRejected' : 'RequestFailed', code)
      }
      if (Object.hasOwn(messages, error.kind))
        throw new CommandError(error.kind as keyof typeof messages)
    }
    throw new CommandError('RequestFailed')
  })
}
