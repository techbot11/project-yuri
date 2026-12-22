import { useMemo, useState, useEffect } from 'react'
import { useBrainTasksStore } from '../../../stores/brainTasks'
import { useSpecialistsStore } from '../../../stores/specialists'
import { useSettingsStore } from '../../../stores/settings'
import { useConnectionStore } from '../../../stores/connection'
import { useRunDrawerStore } from '../../../stores/runDrawer'
import { constellation } from '../../../lib/team/constellation'
import { specialistHex } from '../../../lib/team/specialist-ui'
import Constellation from './Constellation'

export interface LiveTabProps {
  onSend: (msg: Record<string, unknown>) => void
  onOpenSpecialistsTabWith?: (specialistId: string) => void
}

export default function LiveTab({ onSend, onOpenSpecialistsTabWith }: LiveTabProps) {
  const tasks = useBrainTasksStore((s) => s.tasks)
  const specialists = useSpecialistsStore((s) => s.specialists)
  const drawerTaskId = useRunDrawerStore((s) => s.taskId)
  const decisions = useSpecialistsStore((s) => s.liveDecisions)
  const thinkerModels = useSettingsStore((s) => s.thinkerModels)
  // The nodes name each model by its display name; ask for the lists if no other page has yet (as the Specialists tab does).
  const linkUp = useConnectionStore((s) => s.link === 'up')
  useEffect(() => {
    if (linkUp && thinkerModels === null) onSend({ type: 'get_thinker_models' })
  }, [linkUp, thinkerModels, onSend])

  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const { nodes, roster } = useMemo(
    () => constellation({ tasks, specialists, now, decisions, agents: thinkerModels?.agents }),
    [tasks, specialists, now, decisions, thinkerModels?.agents]
  )

  // Finished runs linger on the map briefly (see `constellation`); only live ones count as working.
  const workingCount = nodes.filter((n) => n.tone === 'working' || n.tone === 'needs').length
  const needsCount = nodes.filter((n) => n.tone === 'needs').length

  return (
    <div className="viewsec">
      <div className="tm-livebar">
        <div className="tm-sum">
          <b>{workingCount}</b> working for Yuri
          {needsCount > 0 && (
            <>
              {' · '}
              <b className="warn">
                {needsCount} need{needsCount === 1 ? 's' : ''} you
              </b>
            </>
          )}
        </div>
        <div className="tm-legend">
          <span>
            <i />working
          </span>
          <span>
            <i className="w" />needs you
          </span>
        </div>
      </div>

      <div>
        <Constellation
          nodes={nodes}
          selectedTaskId={drawerTaskId}
          onSelectNode={(id) => (drawerTaskId === id ? useRunDrawerStore.getState().close() : useRunDrawerStore.getState().open(id))}
        />

        {/* Idle roster strip */}
        <div className="tm-roster" style={{ position: 'relative', marginTop: 12 }}>
          <span className="flabel">Idle</span>
          {roster.length > 0 ? (
            roster.map((s) => (
              <button
                key={s.id}
                type="button"
                className="chip tm-idle"
                title={s.goodAt}
                onClick={() => onOpenSpecialistsTabWith?.(s.id)}
              >
                <span className="tm-mini" style={{ '--sp': specialistHex(s.color) } as React.CSSProperties}>{s.initials}</span>
                {s.name}
              </button>
            ))
          ) : specialists.some((s) => s.enabled) ? (
            <span className="tm-dim">Everyone’s busy.</span>
          ) : (
            <span className="tm-dim">No specialists yet — add one on the Specialists tab.</span>
          )}
        </div>
      </div>
    </div>
  )
}
