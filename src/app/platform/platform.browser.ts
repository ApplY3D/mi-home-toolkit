import init, { Browser } from '../../../wasm-adapter/pkg/wasm_adapter.js'
import wasmUrl from '../../../wasm-adapter/pkg/wasm_adapter_bg.wasm'
import type { Platform } from './types'

let browser: Promise<Browser> | undefined

async function load(startup: boolean): Promise<Browser> {
  browser ??= init({ module_or_path: wasmUrl })
    .then(() => new Browser())
    .catch((error) => {
      browser = undefined
      throw error
    })
  try {
    return await browser
  } catch (error) {
    const root = startup && document.querySelector('app-root')
    if (!root) throw error
    // Angular is waiting for frontend_ready. Retry only module loading,
    // before invoking any command or creating a session.
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'btn'
    retry.textContent = 'Retry'
    root.replaceChildren('Could not load the browser app. ', retry)
    await new Promise<void>((resolve) => (retry.onclick = () => resolve()))
    root.textContent = 'Loading…'
    return load(true)
  }
}

export const platform: Platform = {
  automaticUpdateChecks: false,
  supportsSavedAccounts: false,
  supportsLocalLights: false,

  async dispatch(command, args, prompts) {
    return (await load(command === 'frontend_ready')).invoke({ command, ...args }, prompts)
  },

  observeTheme(update) {
    const dark = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => update(dark.matches ? 'dark' : 'light')
    dark.addEventListener('change', apply)
    apply()
  },
}
