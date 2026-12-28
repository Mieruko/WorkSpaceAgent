import { computeLayout } from './forces'
import type { LayoutRequest } from './layout'

self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  self.postMessage(computeLayout(event.data))
}
