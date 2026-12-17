import { Component, inject, input, resource, signal } from '@angular/core'
import { MiService } from '../mi.service'
import type { Device } from '../types'

@Component({
  selector: 'app-device-details',
  template: `
    <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm wrap-anywhere">
      <dt>ID</dt><dd>{{ device().did }}</dd>
      <dt>IP</dt><dd>{{ device().localip }}</dd>
      <dt>MAC</dt><dd>{{ device().mac }}</dd>
      <dt>Model</dt><dd>{{ device().model }}</dd>
      <dt>Token</dt>
      <dd>
        @if (device().token) {
          @if (showToken()) {
            <code>{{ device().token }}</code>
          }
          <button
            type="button"
            class="btn btn-xs btn-outline"
            [attr.aria-expanded]="showToken()"
            (click)="showToken.set(!showToken())"
          >
            {{ showToken() ? 'Hide token' : 'Reveal token' }}
          </button>
        } @else {
          Unavailable
        }
      </dd>
    </dl>

    <button
      type="button"
      class="btn btn-sm btn-ghost mt-3"
      [attr.aria-expanded]="inspect()"
      (click)="inspect.set(!inspect())"
    >
      {{ inspect() ? 'Hide' : 'View' }} MIoT capabilities
    </button>
    @if (inspect()) {
      <section class="mt-2 text-sm wrap-anywhere" aria-label="MIoT capabilities">
        @if (spec.isLoading()) {
          <p role="status">Loading published specification…</p>
        } @else if (spec.error()) {
          <p role="alert">Specification unavailable.</p>
          <button type="button" class="btn btn-sm mt-1" (click)="spec.reload()">Retry</button>
        } @else if (spec.value(); as data) {
          @if (data.stale) {
            <p class="alert alert-warning mb-2" role="status">
              Refresh failed. This read-only cached specification may be outdated. Write access is hidden.
            </p>
          }
          <p class="mb-1">Published metadata only. Device support and current values are unverified.</p>
          <p class="font-medium">{{ data.label }}</p>
          <code class="text-xs">{{ data.urn }}</code>
          @for (service of data.services; track service.iid) {
            <details class="collapse collapse-arrow bg-base-200 mt-2">
              <summary class="collapse-title font-medium">
                {{ service.label }} · SIID {{ service.iid }}
              </summary>
              <ul class="collapse-content space-y-3">
                @if (!service.properties.length && !service.actions.length) {
                  <li>No properties or actions listed.</li>
                }
                @for (property of service.properties; track property.iid) {
                  <li>
                    <strong>{{ property.label }}</strong> · PIID {{ property.iid }}
                    <div>
                      Published access · {{ property.access.join(' / ') || 'Unspecified' }}
                      · {{ property.format || 'Unknown format' }}
                      @if (property.unit && property.unit !== 'none') {
                        · {{ property.unit }}
                      }
                    </div>
                    @if (property.range; as range) {
                      <div>{{ range[0] }} to {{ range[1] }}, step {{ range[2] }}</div>
                    }
                    @for (choice of property.values; track $index) {
                      <div>{{ choice.value }} {{ choice.label }}</div>
                    }
                  </li>
                }
                @for (action of service.actions; track action.iid) {
                  <li>
                    <strong>{{ action.label }}</strong> · AIID {{ action.iid }}
                    <div>Input PIIDs · {{ references(action.inputs) }}</div>
                    <div>Output PIIDs · {{ references(action.outputs) }}</div>
                  </li>
                }
              </ul>
            </details>
          }
        } @else {
          <p role="status">No published MIoT specification matches this model.</p>
        }
        @if (!spec.isLoading() && !spec.error()) {
          <button type="button" class="btn btn-sm btn-outline mt-2" (click)="spec.reload()">
            Refresh specification
          </button>
        }
      </section>
    }
  `,
})
export class DeviceDetailsComponent {
  device = input.required<Device>()
  showToken = signal(false)
  inspect = signal(false)
  mi = inject(MiService)
  spec = resource({
    params: () => this.inspect() ? this.device() : undefined,
    // Both Refresh and Retry explicitly reload. Opening this disclosure
    // starts from idle, so it can use the ordinary cache policy again.
    loader: ({ params, previous }) =>
      this.mi.getSpec(params, previous.status === 'resolved' || previous.status === 'error'),
  })

  references(ids: number[] | null) {
    return ids === null ? 'Unspecified' : ids.join(', ') || 'None'
  }
}
