// Angular replaces this module with platform.browser.ts for browser builds.
import { Channel, invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { open } from '@tauri-apps/plugin-shell'
import { releaseUrl } from './release'
import { specUrl } from './spec-url'
import type { Platform } from './types'

export const platform: Platform = {
  automaticUpdateChecks: true,
  supportsSavedAccounts: true,
  supportsLocalLights: true,

  async openRelease(tag) {
    const url = releaseUrl(tag)
    if (!url) throw new Error('Invalid release')
    await open(url)
  },

  async openSpec(model) {
    const url = specUrl(model)
    if (!url) throw new Error('Invalid model')
    await open(url)
  },

  async dispatch(name, args, prompts) {
    // The native command owns this channel until it returns or is replaced.
    return invoke(name, prompts ? { ...args, prompts: new Channel(prompts) } : args)
  },

  async observeTheme(update) {
    const current = getCurrentWindow()
    await current.onThemeChanged(({ payload }) => payload && update(payload))
    const theme = await current.theme()
    if (theme) update(theme)
  },
}
