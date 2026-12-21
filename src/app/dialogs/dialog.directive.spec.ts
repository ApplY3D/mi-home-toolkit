import { Component, signal } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { expect, it, vi } from 'vitest'
import { DialogDirective } from './dialog.directive'

@Component({
  imports: [DialogDirective],
  template: `<dialog app-dialog [visible]="visible()" (onClose)="closed($event)">
    <button>Inside</button>
  </dialog>`,
})
class Host {
  visible = signal(true)
  closed = vi.fn()
}

async function mount() {
  const fixture = TestBed.createComponent(Host)
  await fixture.whenStable()
  const { visible, closed } = fixture.componentInstance
  const dialog: HTMLDialogElement = fixture.nativeElement.querySelector('dialog')
  const fire = (type: string, target: HTMLElement = dialog, button = 0) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, button }))
  return { fixture, visible, closed, dialog, fire, inside: dialog.querySelector('button')! }
}

it('closes on a primary press and release on the backdrop', async () => {
  const { dialog, closed, fire, inside } = await mount()
  fire('pointerdown')
  fire('pointerup')
  dialog.click()
  expect(closed).toHaveBeenCalledExactlyOnceWith('backdrop')
  dialog.click()
  fire('pointerdown', inside)
  fire('pointerup')
  dialog.click()
  fire('pointerdown')
  fire('pointercancel')
  dialog.click()
  expect(closed).toHaveBeenCalledOnce()
})

it('forgets a secondary press on the backdrop', async () => {
  const { dialog, closed, fire } = await mount()
  fire('pointerdown', dialog, 2)
  fire('pointerup', dialog, 2)
  dialog.click()
  expect(closed).not.toHaveBeenCalled()
})

it('forgets a press held while the dialog closes and opens again', async () => {
  const { fixture, visible, dialog, closed, fire } = await mount()
  fire('pointerdown')
  dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
  expect(closed).toHaveBeenCalledExactlyOnceWith('esc')
  for (const open of [false, true]) {
    visible.set(open)
    await fixture.whenStable()
  }
  fire('pointerup')
  dialog.click()
  expect(closed).toHaveBeenCalledOnce()
})
