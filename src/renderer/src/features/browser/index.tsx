import { createRoot } from 'react-dom/client'
import './detect'
import { DetectedPrompt } from './DetectedPrompt'

export { BrowserPanel } from './BrowserPanel'

/*
 * Dev-server detection (./detect) starts on import, and App imports this module at startup, so it
 * runs whether or not the panel is open. The "open preview" toast needs a mount point that is always
 * there too; App.tsx belongs to the UI agent, so this module gives it a small React root of its own
 * on document.body. It shares the zustand stores with the app, so it behaves like part of it.
 */
const OVERLAY_ID = 'br-overlay-root'
if (!document.getElementById(OVERLAY_ID)) {
  const host = document.createElement('div')
  host.id = OVERLAY_ID
  document.body.appendChild(host)
  createRoot(host).render(<DetectedPrompt />)
}
