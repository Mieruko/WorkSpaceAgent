import { Check, Folder, RefreshCw, X } from 'lucide-react'
import { AGENT_PRESETS, MAX_PANES, type AgentAvailability, type AgentKind } from '@shared/types'
import { selectActiveWorkspace, useStore } from '../store'

/** Quiet footer: where you are and which agent CLIs this machine can launch. Live status lives in the top bar. */
export function StatusBar({ availability, detecting, failed, refresh }: {
  availability: AgentAvailability | null
  detecting: boolean
  failed: boolean
  refresh: () => void
}): JSX.Element {
  const workspace = useStore(selectActiveWorkspace)

  return (
    <footer className="statusbar">
      {workspace && (
        <>
          <button
            type="button"
            className="statusbar__path"
            title={'Open in file manager · ' + workspace.path}
            onClick={() => window.api.openPath(workspace.path)}
          >
            <Folder size={12} />
            <span>{workspace.path}</span>
          </button>
          <span className="statusbar__item">
            {workspace.panes.length} of {MAX_PANES} panes
          </span>
          <span className="statusbar__item">{workspace.autoArrange ? 'Auto-arranged' : 'Manual layout'}</span>
        </>
      )}
      <span className="statusbar__spacer" />
      {availability && (
        <span className="statusbar__agents" tabIndex={0} role="group" aria-label="CLI availability">
          {(Object.keys(availability) as AgentKind[])
            .filter((k) => k !== 'shell')
            .map((k) => (
              <span
                key={k}
                className={`statusbar__agent${availability[k] ? '' : ' statusbar__agent--missing'}`}
                title={availability[k] ? 'Installed' : 'Not found on PATH'}
              >
                {availability[k] ? <Check size={11} /> : <X size={11} />}
                {AGENT_PRESETS[k].label}
              </span>
            ))}
        </span>
      )}
      <button type="button" className="statusbar__refresh" onClick={refresh} disabled={detecting}
        title="Check PATH for installed CLIs again">
        <RefreshCw size={11} />{detecting ? 'Checking…' : failed ? 'Retry CLI detection' : 'Refresh CLIs'}
      </button>
    </footer>
  )
}
