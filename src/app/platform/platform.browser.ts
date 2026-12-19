import init, { Browser } from '../../../wasm-adapter/pkg/wasm_adapter.js'
import wasmUrl from '../../../wasm-adapter/pkg/wasm_adapter_bg.wasm'
import type { Platform } from './types'

let browser: Promise<Browser> | undefined

export const platform: Platform = {
  supportsSavedAccounts: false,
  supportsLocalLights: false,

  async dispatch(command, args, prompts) {
    browser ??= init({ module_or_path: wasmUrl }).then(() => new Browser())
    return (await browser).invoke({ command, ...args }, prompts)
  },

  observeTheme(update) {
    const dark = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => update(dark.matches ? 'dark' : 'light')
    dark.addEventListener('change', apply)
    apply()
  },
}
