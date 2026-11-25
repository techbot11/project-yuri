// Yuri IDE project groups: the gradient painted on a group's header and the colours a project can take.
// Both are user data, as in the reference (the chrome itself uses Yuri's tokens). A custom gradient is
// stored as `custom:#rrggbb:#rrggbb`; the daemon refuses anything else (project-patch.ts).

export const GROUP_GRADIENTS: { id: string; label: string; from: string; to: string }[] = [
  { id: 'sunset', label: 'Sunset', from: '#fb923c', to: '#ec4899' },
  { id: 'ocean', label: 'Ocean', from: '#38bdf8', to: '#6366f1' },
  { id: 'forest', label: 'Forest', from: '#34d399', to: '#0d9488' },
  { id: 'violet', label: 'Violet', from: '#a78bfa', to: '#6d28d9' },
  { id: 'peach', label: 'Peach', from: '#fde68a', to: '#fb7185' },
  { id: 'cyber', label: 'Cyber', from: '#22d3ee', to: '#c026d3' },
  { id: 'graphite', label: 'Graphite', from: '#94a3b8', to: '#1e293b' },
  { id: 'ember', label: 'Ember', from: '#f87171', to: '#7c2d12' },
]

/** The colours offered for a project (Yuri's palette, the same the daemon assigns to new projects). */
export const PROJECT_COLORS = ['#dd8a6a', '#8fb996', '#7aa6d6', '#c9a0dc', '#e0c36a', '#6ac2c2', '#d68a9e', '#a3a3a3', '#94a3b8']

const HEX = /^#[0-9a-fA-F]{6}$/

/** The two stops of a gradient id (built-in or custom); the first built-in for anything unknown. */
export function gradientStops(id: string): { from: string; to: string } {
  const m = /^custom:(#[0-9a-fA-F]{6}):(#[0-9a-fA-F]{6})$/.exec(id)
  if (m) return { from: m[1]!, to: m[2]! }
  const g = GROUP_GRADIENTS.find((x) => x.id === id) ?? GROUP_GRADIENTS.find((x) => x.id === 'ember')!
  return { from: g.from, to: g.to }
}

export const gradientCss = (id: string): string => { const { from, to } = gradientStops(id); return `linear-gradient(135deg, ${from} 0%, ${to} 100%)` }

/** A custom gradient id from two colour inputs, or null when either is not a #rrggbb colour. */
export const customGradient = (from: string, to: string): string | null => (HEX.test(from) && HEX.test(to) ? `custom:${from}:${to}` : null)
