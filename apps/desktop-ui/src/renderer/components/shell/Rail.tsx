import { useUIStore, type ViewId } from '../../stores/ui'
import { useToolsStore } from '../../stores/tools'
import { useActivityStore } from '../../stores/activity'
import { useBrainTasksStore } from '../../stores/brainTasks'
import { useSpecialistsStore } from '../../stores/specialists'
import yuriMark from '../../assets/yuri-mark.png'
import { useModeStore } from '../../stores/mode'

/**
 * The 56px icon rail: which places there are — Settings among them, styled like the rest. Labels live in each view's
 * own heading, which is where the user is looking once a view is open.
 *
 * Every icon keeps an aria-label — an icon-only nav with no accessible name is
 * nine identical buttons to a screen reader.
 */
type Badge = 'busy' | 'errors' | 'team'
type Route = { id: ViewId; label: string; badge?: Badge; icon: React.ReactNode }

const ROUTES: Route[] = [
  {
    id: 'chat', label: 'Conversation',
    icon: <><rect x="3" y="5" width="18" height="13" rx="2.6" /><path d="M8 21l4-3" /><path d="M7.5 10h9M7.5 13.5h5.5" /></>,
  },
  {
    id: 'memory', label: 'Memory',
    icon: <>
      <path d="M9.5 4A3.5 3.5 0 0 0 6 7.5v1a3 3 0 0 0-1 5.7v1.3A3.5 3.5 0 0 0 8.5 19H10a2 2 0 0 0 2 2" />
      <path d="M14.5 4A3.5 3.5 0 0 1 18 7.5v1a3 3 0 0 1 1 5.7v1.3a3.5 3.5 0 0 1-3.5 3.5H14a2 2 0 0 1-2 2" />
      <path d="M12 3v18" />
      <path d="M8 8.5h1a3 3 0 0 1 3 3" /><path d="M16 8.5h-1a3 3 0 0 0-3 3" />
      <path d="M7 14h2a3 3 0 0 1 3 3" /><path d="M17 14h-2a3 3 0 0 0-3 3" />
    </>,
  },
  {
    id: 'tools', label: 'Tools & servers', badge: 'busy',
    icon: <><circle cx="6" cy="6" r="2.4" /><circle cx="18" cy="12" r="2.4" /><circle cx="6" cy="18" r="2.4" /><path d="M8.2 7.1l7.6 3.8M8.2 16.9l7.6-3.8" /></>,
  },
  {
    // A plug: the platforms she can reach (Slack, GitHub, …).
    id: 'integrations', label: 'Integrations',
    icon: <><path d="M9 3.5v4.5M15 3.5v4.5" /><path d="M6.5 8h11v3a5.5 5.5 0 0 1-11 0z" /><path d="M12 16.5v4" /></>,
  },
  {
    // A clock with a circular arrow: things she does again and again, on a schedule.
    id: 'routines', label: 'Routines',
    icon: <><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" /><path d="M20.5 3.5V8H16" /><path d="M12 7.5V12l3 2" /></>,
  },
  {
    // Team: specialists and workers tethered around Yuri.
    id: 'team', label: 'Team', badge: 'team',
    icon: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></>,
  },
  {
    id: 'activity', label: 'Activity', badge: 'errors',
    icon: <path d="M3 13h3.6l2-5.5 3 11L17 6.5l1.7 6.5H21" />,
  },
  {
    id: 'usage', label: 'Usage & quota',
    icon: <><path d="M4.5 18.5a8.5 8.5 0 1 1 15 0" /><path d="M12 14.5l3.6-3.8" /><circle cx="12" cy="15.5" r="1.3" /></>,
  },
  {
    id: 'harness', label: 'Harness',
    icon: <><path d="M12 2l7 4v6c0 5-3.5 9.5-7 11-3.5-1.5-7-6-7-11V6l7-4z" /><path d="M9 12l2 2 4-4" /></>,
  },
  {
    id: 'models', label: 'Models & keys',
    icon: <><rect x="8" y="8" width="8" height="8" rx="2" /><path d="M10 4.5v3.5M14 4.5v3.5M10 16v3.5M14 16v3.5M4.5 10H8M4.5 14H8M16 10h3.5M16 14h3.5" /></>,
  },
  {
    id: 'settings', label: 'Settings',
    icon: <>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </>,
  },
]

function RailLink({ route, active, count, onPick }: {
  route: Route; active: boolean; count: number; onPick: (id: ViewId) => void
}) {
  return (
    <button
      type="button"
      className="ric"
      title={route.label}
      aria-label={count > 0 ? `${route.label} (${count})` : route.label}
      aria-current={active ? 'true' : undefined}
      onClick={() => onPick(route.id)}
    >
      <svg viewBox="0 0 24 24">{route.icon}</svg>
      {count > 0 && <span className="ric-badge" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
    </button>
  )
}

export default function Rail() {
  const view = useUIStore((s) => s.view)
  const setView = useUIStore((s) => s.setView)
  const goHome = useUIStore((s) => s.goHome)

  const busy = useToolsStore((s) => s.logs.filter((l) => l.status === 'pending').length)
  const errors = useActivityStore(
    (s) => s.events.filter((e) => e.status === 'failed' || e.kind === 'error').length,
  )
  const waitingTasks = useBrainTasksStore((s) => s.tasks.filter((t) => t.stage === 'waiting_approval' || t.stage === 'waiting_answer' || t.needs).length)
  const unseenChanges = useSpecialistsStore((s) => s.changedByYuri.filter((c) => c.at > s.seenChangesAt).length)
  const teamBadgeCount = waitingTasks + unseenChanges

  // Clicking the view you are already on closes it and gives Yuri the stage
  // back — the same gesture in and out, so the rail never becomes a trap.
  const pick = (id: ViewId) => (view === id ? goHome() : setView(id))
  const countFor = (b?: Badge) => (b === 'busy' ? busy : b === 'errors' ? errors : b === 'team' ? teamBadgeCount : 0)

  return (
    <nav className="rail" aria-label="Views">
      <button type="button" className="rail-mark" onClick={goHome} aria-label="Yuri — home">
        <img src={yuriMark} alt="" draggable={false} />
      </button>
      {ROUTES.map((r) => (
        <RailLink key={r.id} route={r} active={view === r.id} count={countFor(r.badge)} onPick={pick} />
      ))}
      <button type="button" className="rail-ide" onClick={() => useModeStore.getState().setMode('ide')} title="Yuri IDE (⌘⇧Y)" aria-label="Open Yuri IDE">
        {'</>'}
      </button>
      <span className="rail-spacer" aria-hidden="true" />
      {/* Which build this is — at a glance, for bug reports. Set with `pnpm version:set`. */}
      <span className="rail-version" title={`Yuri version ${__APP_VERSION__}`}>v{__APP_VERSION__}</span>
    </nav>
  )
}
