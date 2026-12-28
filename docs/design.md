# WorkSpaceAgent design plan

The product is an agentic development environment. People keep it open all day and watch several coding agents
work in terminals. The interface has one job: show which agent is doing what, and get out of the way of the terminals.

## Palette
| Name | Hex | Token | Role |
|---|---|---|---|
| Well | `#000000` | `--term-bg` | Terminal surface, pure black like the canvas |
| Black | `#000000` | `--bg` | App canvas, behind the panes |
| Lid | `#0b0b0d` | `--bg-elev` | Top bar, sidebar, pane headers, toolbars, popovers: a hair off black |
| Seam | `#222228` | `--border` | Hairlines between surfaces; on black they do most of the separating |
| Chalk / Ash | `#e4e5eb` / `#9b9eac` | `--text` / `--text-dim` | Text and secondary text |
| Cyan | `#22d3ee` | `--accent` | Focus, the selected mode, the primary action. Text on it is `--accent-ink` `#000000` |

Why neon cyan: the earlier violet (Iris) tinted the whole app purple, and a white accent made it flat. Cyan is bright
on black and stays clear of Claude's orange and Antigravity's rainbow. It stays flat, with no gradients.
Statuses: working `#4cc38a`, idle `#74a7f5`, waiting `#f2b84b`, exited `#ef6f6c`, starting `#6f7280`.

The focused terminal is ringed in its CLI's colour: Claude orange `#f5873f`, Codex ocean blue `#1e96f0`, Antigravity a
slowly turning rainbow (`--rainbow-stops`). Other panes keep the default agent colours for their icons.

In Swarm, the chosen option lights up in the accent (no check marks), and agents use Swarm's own palette
(`SWARM_AGENT_COLORS`): the same orange, ocean blue and rainbow (pink `#ec5fa3` where one colour must do).

## Type
- UI: `"Segoe UI Variable Text", "Segoe UI", system-ui`. The scale is 11 / 12 / 13 (base) / 15 / 20 / 26 px, at weights 400 / 600.
- Headings: `"Segoe UI Variable Display"` with -0.01em tracking. Headings appear only on the launch pad and the empty state.
- Code: `"Cascadia Mono", "Cascadia Code", Consolas` in terminals only. Numbers in the chrome use tabular figures, not mono.
- Sentence case throughout. There are no all-caps labels and no eyebrows.

## Layout
```
┌ ≡ demo ─────────────── [ Agent | Code | Swarm ] ────── ▤ Tasks 3  ▮▮▮▮ 1 ⚑  ◫ ┊ – □ × ┐  40px top bar, draggable
├──────────────┬───────────────────────────────────────────────────────┬──────────┤
│ Workspaces  +│ [+ New agent ▾] ◆Claude ◆Codex  Presets      4/16 Tidy │ browser  │
│ ▾ ■ demo   3●│ ┌───────────────────────┐ ┌───────────────────────┐   │ panel    │
│   ◆ Claude 1●│ │1 ◆ Claude Code ● Work…│ │2 ◆ Shell ● Idle  ↻⤢+×│   │ (feature │
│   ◆ Shell  2●│ │  ░░ terminal well ░░  │ │  ░░ terminal well ░░  │   │  owns    │
│ ▸ ■ api    0 │ └───────────────────────┘ └───────────────────────┘   │  width)  │
│              │ [All agents ▾ | prompt…                        ➤]     │          │
│ ◉ Accounts ⌂ │                                                       │          │
├──────────────┴───────────────────────────────────────────────────────┴──────────┤
│ D:\path\demo   Auto-arranged   ✓ Claude ✓ Codex ✗ Gemini                         │ 22px status bar
└─────────────────────────────────────────────────────────────────────────────────┘
```
- Everything is left aligned. The centred segmented switch is the only centred element.
- The chrome is one Lid colour joined by Seam hairlines. Panes sit on black with a 4px gutter.
- Radii follow hierarchy: 4px for controls, 6px (`--radius`) for panes and cards, 10px for popovers and dialogs.

## Principles
1. **Squares are who, circles are how.** Agent identity is a small rounded square in the agent's colour.
   Live status is always a circle. Both colours can be green and still not be confused.
2. **Colour means something.** The chrome is monochrome. Colour comes only from agents and statuses.
3. **The fleet meter is the one memorable thing.** In the top bar, one thin bar per running pane across all
   workspaces is coloured by status, so "who needs me" reads at a glance. Click it to jump to the pane that is waiting.
4. **Quiet until touched.** Pane actions are dim icons and brighten on hover. Colour transitions take 150ms and
   never shift the layout. Only working and waiting animate, sending a ring out from the dot, because they are live
   indicators. Reduced motion stops every animation.
5. **Every control can be reached from the keyboard.** Focus shows as a 2px cyan ring. Clickable things use a pointer
   cursor. Every icon-only button has a tooltip and an aria-label.
6. **Motion has one rhythm.** The tokens are `--dur-fast` 110ms for presses, `--dur` 160ms for colour and
   `--dur-slow` 280ms for movement. Things that move use `--ease-out`. Views rise 8px into place, cards follow in a
   30ms stagger, menus drop from their anchor, dialogs rise over a blurred scrim, and the drawer slides in from the
   right. The mode switch has one pill that slides between modes. Terminal panes only fade, because xterm measures
   its box on mount and a transform would skew that. All of this lives in the "motion & depth" section of
   `styles.css`, so feature stylesheets keep layout and colour only.
7. **Depth is a hairline and a shadow.** Raised surfaces get a 4% white top highlight and a soft shadow
   (`--shadow-card`). Under the pointer they lift 2px onto `--shadow-raise`. Popovers and dialogs use `--shadow-pop`.

## Review against the brief
- First draft: GitHub-style `#0d1117` with a blue accent. That is the generic dev-tool default and it collides with
  Gemini and idle. Revised to Graphite chrome with darker terminal wells and the Iris accent.
- First draft: monospace pane labels and counts. Monospace small-data labels are a template tell, so mono now
  appears in terminals only.
- First draft: an all-caps "WORKSPACES" eyebrow. Changed to a sentence-case section title.
- Dropped the idea of a coloured top stripe on each pane header. The agent square already carries identity.
