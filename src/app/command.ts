import { platform } from './platform/platform'
import type { Prompt } from './platform/types'

const messages = {
  Cancelled: 'Sign-in cancelled.',
  StaleChallenge: 'This prompt has expired. Sign in again.',
  StaleSession: 'This session has changed. Refresh the device list.',
  SessionExpired: 'Your Xiaomi session expired. Sign in again.',
  InvalidCountry: 'Choose a supported server location.',
  InvalidParams: 'Enter valid JSON for the command parameters.',
  LoginFailed: 'Sign-in failed. Check your credentials and connection, then try again.',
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
}

export class CommandError extends Error {
  constructor(readonly kind: keyof typeof messages) {
    super(messages[kind])
  }
}

// Reject with a local message even when IPC fails before command dispatch.
export function command<T>(
  name: string,
  args?: Record<string, unknown>,
  prompts?: (prompt: Prompt) => void
): Promise<T> {
  return platform.dispatch<T>(name, args, prompts).catch((error: unknown) => {
    if (
      error &&
      typeof error === 'object' &&
      'kind' in error &&
      typeof error.kind === 'string' &&
      Object.hasOwn(messages, error.kind)
    ) {
      throw new CommandError(error.kind as keyof typeof messages)
    }
    throw new CommandError('RequestFailed')
  })
}
