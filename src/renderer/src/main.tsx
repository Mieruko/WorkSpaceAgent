import { createRoot } from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { App } from './App'

createRoot(document.getElementById('root')!).render(
  // No StrictMode: its double-mounted effects would spawn every agent process twice.
  <App />
)
