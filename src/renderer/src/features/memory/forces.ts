import { H, PITCH, W, type Layout, type LayoutRequest, type Point } from './layout'

const TAU = Math.PI * 2

/** Start a fresh layout on a circle or Fibonacci sphere. For incremental changes use the last
 * positions at simulation scale, giving established notes a small, bounded movement budget. */
export function computeLayout({ dim, key, previous }: LayoutRequest): Layout {
  const [slugs, links]: [string[], [string, string][]] = JSON.parse(key)
  const n = slugs.length
  const index = new Map(slugs.map((slug, i) => [slug, i]))
  const old = new Map(previous?.nodes.map((node) => [node.slug, node]))
  const shared = slugs.filter((slug) => old.has(slug)).length
  const warm = shared >= 2 && shared >= 0.75 * Math.max(n, old.size)
  const flat = dim === 2
  const nodes: Point[] = slugs.map((slug, i) => {
    const p = warm && old.get(slug)
    if (p) return { slug, degree: 0, x: flat ? p.x : p.x * 100, y: flat ? p.y : p.y * 100, z: p.z * 100 }
    if (n === 1) return { slug, degree: 0, x: flat ? W / 2 : 0, y: flat ? H / 2 : 0, z: 0 }
    if (flat) {
      const a = i / n * TAU - Math.PI / 2
      return { slug, degree: 0, x: W / 2 + Math.cos(a) * W * 0.3, y: H / 2 + Math.sin(a) * H * 0.3, z: 0 }
    }
    const y = 1 - (i / (n - 1)) * 2
    const ring = Math.sqrt(1 - y * y)
    const a = i * Math.PI * (3 - Math.sqrt(5))
    return { slug, degree: 0, x: Math.cos(a) * ring * 100, y: y * 100, z: Math.sin(a) * ring * 100 }
  })
  const edges: Layout['edges'] = []
  for (const [from, to] of links) {
    const a = index.get(from)
    const b = index.get(to)
    if (a === undefined || b === undefined) continue
    nodes[a].degree++
    nodes[b].degree++
    if (a !== b) edges.push([a, b])
  }
  if (n > 1) {
    const settled = nodes.map((node) => warm && old.has(node.slug))
    relax(nodes, edges, flat, settled, warm)
    if (!flat) {
      if (warm) {
        for (const p of nodes) {
          p.x /= 100
          p.y /= 100
          p.z /= 100
        }
      } else normalize(nodes)
      separate(nodes, edges, settled)
    }
  }
  return { nodes, edges, startYaw: flat ? 0 : warm && previous ? previous.startYaw : clearestYaw(nodes) }
}

/** Fruchterman–Reingold. Pair repulsion only needs squared distance. */
function relax(nodes: Point[], edges: Layout['edges'], flat: boolean, settled: boolean[], warm: boolean): void {
  const n = nodes.length
  const k = flat ? Math.sqrt(W * H / n) * 0.55 : 165 / Math.cbrt(n)
  const steps = warm ? 60 : !flat && n > 250 ? 160 : 300
  let temperature = warm ? 12 : flat ? W / 8 : 40
  const dx = new Float64Array(n)
  const dy = new Float64Array(n)
  const dz = new Float64Array(n)
  for (let step = 0; step < steps; step++) {
    dx.fill(0)
    dy.fill(0)
    dz.fill(0)
    for (let i = 0; i < n; i++) {
      const a = nodes[i]
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j]
        const x = a.x - b.x
        const y = a.y - b.y
        const z = a.z - b.z
        const f = k * k / Math.max(x * x + y * y + z * z, 0.0001)
        dx[i] += x * f
        dy[i] += y * f
        dz[i] += z * f
        dx[j] -= x * f
        dy[j] -= y * f
        dz[j] -= z * f
      }
    }
    for (const [a, b] of edges) {
      const x = nodes[a].x - nodes[b].x
      const y = nodes[a].y - nodes[b].y
      const z = nodes[a].z - nodes[b].z
      const f = Math.max(Math.hypot(x, y, z), 0.01) / k
      dx[a] -= x * f
      dy[a] -= y * f
      dz[a] -= z * f
      dx[b] += x * f
      dy[b] += y * f
      dz[b] += z * f
    }
    for (let i = 0; i < n; i++) {
      const p = nodes[i]
      dx[i] += flat ? (W / 2 - p.x) * 0.007 * k : -p.x * 0.14
      dy[i] += flat ? (H / 2 - p.y) * 0.007 * k : -p.y * 0.14
      dz[i] -= p.z * 0.14
      const len = Math.max(Math.hypot(dx[i], dy[i], dz[i]), 0.01)
      const cap = settled[i] ? (flat ? 10 : 6) / steps : temperature
      const move = Math.min(len, cap) / len
      p.x += dx[i] * move
      p.y += dy[i] * move
      p.z += dz[i] * move
      if (flat) {
        p.x = Math.min(W - 70, Math.max(70, p.x))
        p.y = Math.min(H - 40, Math.max(30, p.y))
      }
    }
    temperature *= warm ? 0.92 : 0.985
  }
}

function normalize(nodes: Point[]): void {
  const n = nodes.length
  const c = nodes.reduce((acc, p) => ({ x: acc.x + p.x / n, y: acc.y + p.y / n, z: acc.z + p.z / n }), { x: 0, y: 0, z: 0 })
  // Scale by the typical distance, not the farthest one, so one stray note does not shrink everything else; then
  // pull strays in so they stay on screen.
  const dist = nodes.map((p) => Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z))
  const rms = Math.sqrt(dist.reduce((s, d) => s + d * d, 0) / Math.max(n, 1)) || 1
  for (const p of nodes) {
    let x = (p.x - c.x) / (rms * 1.25)
    let y = (p.y - c.y) / (rms * 1.25)
    let z = (p.z - c.z) / (rms * 1.25)
    const len = Math.hypot(x, y, z)
    if (len > 1) {
      const squash = (1 + Math.tanh(len - 1) * 0.25) / len
      x *= squash
      y *= squash
      z *= squash
    }
    Object.assign(p, { x, y, z })
  }
}

function separate(nodes: Point[], edges: Layout['edges'], settled: boolean[]): void {
  const n = nodes.length
  // Linked notes can end up almost on top of each other; nudge pairs apart until each has a little room, and give
  // linked pairs more, so every link is long enough to see (and to see its pulse travel).
  const room = Math.min(0.45, 1.7 / Math.cbrt(Math.max(n, 1)))
  const linked = new Set(edges.map(([a, b]) => Math.min(a, b) * n + Math.max(a, b)))
  for (let pass = 0; pass < 80; pass++) {
    let moved = false
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const a = nodes[i]
        const b = nodes[j]
        const x = a.x - b.x
        const y = a.y - b.y
        const z = a.z - b.z
        if (settled[i] && settled[j]) continue
        const dd = Math.sqrt(x * x + y * y + z * z)
        const need = linked.has(i * n + j) ? Math.min(room * 1.3, 0.58) : room
        if (dd >= need) continue
        moved = true
        // Coincident points get a fixed direction from their order, so the result stays deterministic.
        const [ux, uy, uz] = dd > 1e-6 ? [x / dd, y / dd, z / dd] : [Math.cos(i + j), Math.sin(i * j), 0.3]
        const pushA = settled[i] ? 0 : (need - dd) / (settled[j] ? 1 : 2)
        const pushB = need - dd - pushA
        a.x += ux * pushA
        a.y += uy * pushA
        a.z += uz * pushA
        b.x -= ux * pushB
        b.y -= uy * pushB
        b.z -= uz * pushB
      }
    if (!moved) break
  }
}

/** The turn (around the vertical axis) at which notes overlap least on screen, so none starts hidden behind another. */
function clearestYaw(nodes: Point[]): number {
  let best = 0.6
  let bestGap = -1
  const cp = Math.cos(PITCH)
  const sp = Math.sin(PITCH)
  for (let k = 0; k < 24; k++) {
    const yaw = (k / 24) * TAU
    const cy = Math.cos(yaw)
    const sy = Math.sin(yaw)
    const pts = nodes.map((p) => {
      const z1 = p.x * sy + p.z * cy
      return [p.x * cy - p.z * sy, p.y * cp - z1 * sp]
    })
    let gap = Infinity
    for (let i = 0; i < pts.length; i++)
      for (let j = i + 1; j < pts.length; j++) gap = Math.min(gap, Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]))
    if (gap > bestGap + 1e-6) {
      bestGap = gap
      best = yaw
    }
  }
  return best
}
