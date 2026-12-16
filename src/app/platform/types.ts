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
export type Answer =
  | { kind: 'Refresh' }
  | { kind: 'Select'; channel: Delivery }
  | { kind: 'Submit'; code: string }

export interface Platform {
  supportsSavedAccounts: boolean
  dispatch<T>(
    name: string,
    args?: Record<string, unknown>,
    prompts?: (prompt: Prompt) => void
  ): Promise<T>
  observeTheme(update: (theme: 'light' | 'dark') => void): void | Promise<void>
}
