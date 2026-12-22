export type Attempt = { frontend: number; sequence: number }
type Delivery = 'Sms' | 'Email'
export type Prompt = {
  attempt: Attempt
  id: number
  challenge:
    | { kind: 'Captcha'; image: string }
    | { kind: 'ChooseDelivery'; options: Delivery[]; default: Delivery | null }
    | { kind: 'Verification'; channel: Delivery; retry: boolean }
}
export type QrProgress = { kind: 'Scan'; image: string } | { kind: 'Verifying' }
export type Answer =
  | { kind: 'Refresh' }
  | { kind: 'Select'; channel: Delivery }
  | { kind: 'Submit'; code: string }

export interface Platform {
  automaticUpdateChecks: boolean
  supportsSavedAccounts: boolean
  supportsLocalLights: boolean
  openRelease?(tag: string): Promise<void>
  openSpec?(model: string): Promise<void>
  dispatch<T, Event = Prompt>(
    name: string,
    args?: Record<string, unknown>,
    prompts?: (prompt: Event) => void
  ): Promise<T>
  observeTheme(update: (theme: 'light' | 'dark') => void): void | Promise<void>
}
