import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { ChevronDown, Maximize2, Minimize2, Plus, RotateCw, X } from 'lucide-react'
import {
  AGENT_PRESETS,
  isModelAgent,
  MAX_PANES,
  type AgentAvailability,
  type AgentKind,
  type PaneConfig,
  type Workspace
} from '@shared/types'
import { SWARM_ROLES } from '@shared/features/swarm'
import { useStore } from '../store'
import { focusTerminal, registerTerminal } from '../terminals'
import { attachDrop, handleTerminalKey } from '../terminal-input'
import { AgentIcon } from './AgentIcon'
import { IconButton } from './IconButton'
import { modifier } from '../shortcuts'
import { StatusDot } from './StatusDot'
import { useSwarms } from '../features/swarm/store'
import { swarmPaneIndex } from '../features/swarm/presentation'
import { MemberStatus } from '../features/swarm/MemberStatus'
import { PaneAccounts } from '../features/accounts/PaneAccounts'
import { useAccounts } from '../features/accounts/store'

// Matches the app palette: the terminal is the darker "well" inside each pane (see docs/design.md).
const THEME = {
  background: '#000000',
  foreground: '#d9dbe3',
  cursor: '#b4aef7',
  cursorAccent: '#000000',
  selectionBackground: '#3b3769',
  selectionInactiveBackground: '#2c2b45',
  black: '#2a2c35',
  red: '#ef6f6c',
  green: '#4cc38a',
  yellow: '#e9b85a',
  blue: '#74a7f5',
  magenta: '#b59cf2',
  cyan: '#5cc6c9',
  white: '#c4c6d0',
  brightBlack: '#6f7280',
  brightRed: '#ff8f8a',
  brightGreen: '#6fd9a3',
  brightYellow: '#f5cd7a',
  brightBlue: '#96bdfa',
  brightMagenta: '#cbb7ff',
  brightCyan: '#7fd8da',
  brightWhite: '#f4f5f8'
}

interface Props {
  workspace: Workspace
  pane: PaneConfig
  index: number
  availability: AgentAvailability | null
  /** Makes the header draggable for docking; absent when there is nothing to dock onto. */
  dragHandle?: DragHandle
  dragging?: boolean
}

export interface DragHandle {
  draggable: true
  onDragStart: (e: React.DragEvent) => void
  onDragEnd: () => void
}

export function requestClosePane(workspace: Workspace, pane: PaneConfig): void {
  const { statuses, closePane } = useStore.getState()
  const status = statuses[pane.id]
  if ((status === 'working' || status === 'waiting') &&
      !window.confirm(`${AGENT_PRESETS[pane.agent].label} in pane ${workspace.panes.indexOf(pane) + 1} is still ${status}. Stop it?`)) return
  closePane(workspace.id, pane.id)
}

export function TerminalPane({ workspace, pane, index, availability, dragHandle, dragging }: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const status = useStore((s) => s.statuses[pane.id] ?? 'starting')
  const entry = useAccounts((s) => !isModelAgent(pane.agent) ? undefined :
    s.snapshot?.[pane.agent])
  // Never infer ownership from the first (possibly old) member event for this ID.
  const team = useSwarms(s => s.swarms.find(t =>
    t.workspaceId === workspace.id && (t.status === 'running' || t.interrupted) &&
    swarmPaneIndex(workspace, t.id, pane.id) >= 0 && t.members.some(m => m.paneId === pane.id)))
  const member = team?.members.find(m => m.paneId === pane.id)
  const memberState = useSwarms(s => team && s.members.find(m => m.swarmId === team.id && m.paneId === pane.id))
  const swarmReady = useSwarms((s) => s.ready)
  const memberName = member?.name ?? pane.label
  const memberRole = member?.role ?? pane.role
  const memberLabel = memberName ? `${memberName}${memberRole ? ` · ${SWARM_ROLES.find((r) => r.role === memberRole)?.label ?? memberRole}` : ''}` : undefined
  const focused = useStore((s) => s.focusedPaneId === pane.id)
  const maximized = useStore((s) => s.maximizedPaneId === pane.id)
  const full = workspace.panes.length >= MAX_PANES
  const { setPaneAgent, restartPane, setMaximized, setFocused, launchBeside } = useStore.getState()
  const preset = AGENT_PRESETS[pane.agent]
  const missing = availability !== null && !availability[pane.agent]

  // The pane id is the terminal's identity: a new id (agent switch / restart) means a new process.
  useEffect(() => {
    const host = hostRef.current!
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.1,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: THEME
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri)))
    term.open(host)

    term.attachCustomKeyEventHandler((e) => handleTerminalKey(term, e))
    const detachDrop = attachDrop(term, host, host.parentElement ?? host)

    const unregister = registerTerminal(pane.id, term)
    const input = term.onData((data) => window.api.pty.write(pane.id, data))
    term.textarea?.addEventListener('focus', () => useStore.getState().setFocused(pane.id))

    // Keep the last *visible* box across workspace switches. At fractional cell
    // heights xterm rounds the canvas, so fitting the same box again can even
    // alternate between two row counts (e.g. 6 and 7 for a 116px pane).
    let fitted: { width: number; height: number; dpr: number } | undefined
    const viewport = (term as { _core?: { viewport?: {
      scrollBarWidth: number
      syncScrollArea?(): void
    } } })._core?.viewport
    let hidden = false
    const safeFit = (): boolean => {
      const { width, height } = host.getBoundingClientRect()
      if (!width || !height) return false
      const dpr = window.devicePixelRatio
      if (fitted && fitted.width === width && fitted.height === height && fitted.dpr === dpr) return true
      if (!fitted && hidden && viewport) {
        // xterm 5.5 measures its scrollbar only on open. When opened hidden
        // it assumes 15px, which can cost a column with our narrower scrollbar.
        const el = host.querySelector<HTMLElement>('.xterm-viewport')
        const area = el?.querySelector<HTMLElement>('.xterm-scroll-area')
        if (el && area && el.offsetWidth > area.offsetWidth) viewport.scrollBarWidth = el.offsetWidth - area.offsetWidth
      }
      // xterm may still be measuring the font on the first visible frame.
      if (!fitted && !fit.proposeDimensions()) return false
      fit.fit()
      fitted = { width, height, dpr }
      return true
    }
    const measured = safeFit()
    window.api.pty.create({
      id: pane.id,
      cwd: pane.cwd ?? workspace.path,
      agent: pane.agent,
      accountId: pane.accountId,
      model: pane.model,
      reasoningEffort: pane.reasoningEffort,
      speed: pane.speed,
      waitForReady: !!pane.taskId,
      lean: !!pane.swarmId,
      // 0x0 means unmeasured. The default 80x24 could also be a real fit.
      cols: measured ? term.cols : 0,
      rows: measured ? term.rows : 0
    }).then((accountId) => {
      if (accountId) useStore.getState().setPaneAccount(pane.id, accountId)
    }).catch((error) => {
      term.writeln(`\r\nCould not start agent: ${error instanceof Error ? error.message : String(error)}`)
      useStore.getState().setStatus(pane.id, 'exited')
    })

    hidden = !measured
    let frame = 0
    const observer = new ResizeObserver(([entry]) => {
      cancelAnimationFrame(frame)
      if (!entry.contentRect.width || !entry.contentRect.height) {
        hidden = true
        return
      }
      frame = requestAnimationFrame(() => {
        const firstFit = !fitted
        const { cols, rows } = term
        if (!safeFit()) return
        const resized = term.cols !== cols || term.rows !== rows
        if (firstFit || resized) window.api.pty.resize(pane.id, term.cols, term.rows)
        if (hidden && !resized && term.buffer.active.baseY > 0) {
          // xterm 5.5 sizes its scrollbar against a zero-height viewport while
          // hidden. Restore the existing scroll position on reveal, even when
          // no further output or real resize will trigger this internal sync.
          viewport?.syncScrollArea?.()
        }
        hidden = false
      })
    })
    observer.observe(host)

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      detachDrop()
      input.dispose()
      unregister()
      term.dispose()
      window.api.pty.kill(pane.id)
    }
    // workspace.path and pane.agent only change together with pane.id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id])

  useEffect(() => {
    if (focused) focusTerminal(pane.id)
  }, [focused, pane.id])

  const close = (): void => requestClosePane(workspace, pane)

  return (
    <div
      className={`pane pane--${status}${focused ? ' pane--focused' : ''}${dragging ? ' pane--dragging' : ''}`}
      data-agent={pane.agent}
      style={{ '--agent-color': preset.color } as React.CSSProperties}
      onMouseDown={() => setFocused(pane.id)}
    >
      <div
        className={`pane__header${memberLabel ? ' pane__header--swarm' : ''}${dragHandle ? ' pane__header--draggable' : ''}`}
        title={dragHandle ? 'Drag onto another pane: edge to dock beside it, middle to swap' : undefined}
        onDoubleClick={() => setMaximized(maximized ? null : pane.id)}
        {...dragHandle}
      >
        <span className="pane__index" title={index < 9 ? `Pane ${index + 1} (${modifier}+Shift+${index + 1})` : `Pane ${index + 1}`}>
          {index + 1}
        </span>
        <AgentIcon kind={pane.agent} size="sm" />
        <span className="pane__agent-wrap">
        <select
          className="pane__agent"
          aria-label={`Agent in pane ${index + 1}`}
          title={`${memberLabel ? `${memberLabel} — ${preset.label}. ` : ''}Switch agent (restarts this pane)`}
          value={pane.agent}
          onChange={(e) => setPaneAgent(workspace.id, pane.id, e.target.value as AgentKind)}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {Object.values(AGENT_PRESETS).map((p) => {
            const notInstalled = availability !== null && !availability[p.kind]
            return (
              <option key={p.kind} value={p.kind} disabled={notInstalled}>
                {p.kind === pane.agent && memberLabel ? memberLabel : p.label}
                {notInstalled ? ' (not installed)' : ''}
              </option>
            )
          })}
        </select>
          <ChevronDown size={12} className="pane__agent-caret" aria-hidden="true" />
        </span>
        {entry?.supported && (
          <PaneAccounts entry={entry} pane={pane} workspaceId={workspace.id} workspaceName={workspace.name} index={index} />
        )}
        {(!memberLabel || memberState?.activity === 'left' || (swarmReady && !memberState)) && <StatusDot status={status} withLabel />}
        <span className="pane__folder" title={pane.cwd ?? workspace.path}>
          {pane.taskId ? workspace.tasks.find((t) => t.id === pane.taskId)?.title ?? 'Task worktree' : workspace.name}
        </span>
        <span className="pane__spacer" />
        <span className="pane__actions" onDoubleClick={(e) => e.stopPropagation()}>
          <IconButton className="pane__act--restart" label="Restart" onClick={() => restartPane(workspace.id, pane.id)}>
            <RotateCw size={13} />
          </IconButton>
          <IconButton
            className="pane__act--max"
            label={`${maximized ? 'Restore' : 'Maximize'} (${modifier}+Shift+M)`}
            onClick={() => setMaximized(maximized ? null : pane.id)}
          >
            {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          <IconButton
            className="pane__act--beside"
            label={
              full
                ? `${MAX_PANES} agents maximum`
                : missing
                  ? `${preset.label} is not installed`
                  : `Launch another ${preset.label} to the right`
            }
            disabled={full || missing}
            onClick={() => launchBeside(workspace.id, pane.id)}
          >
            <Plus size={14} />
          </IconButton>
          <IconButton danger label={`Close agent (${modifier}+Shift+W)`} onClick={close}>
            <X size={14} />
          </IconButton>
        </span>
        {memberLabel && <div className="pane__swarm-progress"><MemberStatus state={memberState} ready={swarmReady} /></div>}
      </div>
      <div className="pane__term" ref={hostRef} />
    </div>
  )
}
