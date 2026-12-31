import { useState, useEffect } from 'react';
import { formatTempo } from './RoutineExerciseExtras';
import { repRangeOf, supersetLabel } from '../utils/repRange';
import './RoutineDetail.css';
// Shared role-badge / section-head styles live in RoutineBuilder.css; import
// here too so the detail view never depends on builder load order.
import './RoutineBuilder.css';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

/**
 * Read-only routine page (Patch 001): every exercise with its targets, rep
 * range, rest, tempo and superset badge, plus Start and Edit. Edit is blocked
 * while a workout from this routine is in progress.
 */
export default function RoutineDetail({ routineId, activeWorkout, onBack, onEdit, onStart, starting }) {
  const [routine, setRoutine] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setRoutine(null);
    setError('');
    fetch(`${API_BASE}/routines/${routineId}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
      signal: controller.signal,
    })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('Failed to load routine'))))
      .then(setRoutine)
      .catch(err => { if (err.name !== 'AbortError') setError(err.message); });
    return () => controller.abort();
  }, [routineId]);

  const workoutInProgress = !!activeWorkout && String(activeWorkout.workout?.routine_id) === String(routineId);

  return (
    <div className="routine-detail">
      <div className="aw-hub-back-bar">
        <button className="aw-hub-back-btn" onClick={onBack}>← Workouts</button>
      </div>

      {error && <p className="routine-detail-error">{error}</p>}
      {!routine && !error && <p className="routine-detail-muted">Loading…</p>}

      {routine && (
        <>
          <div className="routine-detail-head">
            <div>
              <h2>{routine.name}</h2>
              {routine.description && <p className="routine-detail-muted">{routine.description}</p>}
            </div>
            <div className="routine-detail-actions">
              <button className="routine-detail-start" onClick={() => onStart(routine.id)} disabled={starting}>
                Start Workout
              </button>
              <button
                className="routine-detail-edit"
                onClick={() => onEdit(routine)}
                disabled={workoutInProgress}
                title={workoutInProgress ? 'Finish or cancel the workout in progress to edit this routine' : 'Edit routine'}
              >
                Edit
              </button>
            </div>
          </div>
          {workoutInProgress && (
            <p className="routine-detail-warning">A workout from this routine is in progress — finish or cancel it to edit.</p>
          )}

          <ol className="routine-detail-list">
            {routine.exercises.map((ex, idx) => {
              const reps = repRangeOf(ex);
              const tempo = formatTempo(ex.tempo_eccentric, ex.tempo_pause, ex.tempo_concentric);
              // Bracket tagged runs (Steve 12/31/26): a section header above
              // the first row of each contiguous warm-up / cool-down block.
              const sectionHead = ex.role && routine.exercises[idx - 1]?.role !== ex.role
                ? (ex.role === 'warmup' ? 'Warm-up' : 'Cool-down')
                : null;
              // "3 sets × 10–12 reps @ 135"
              const volume = [
                ex.target_sets ? `${ex.target_sets} sets` : null,
                reps ? `${reps} reps` : null,
              ].filter(Boolean).join(' × ');
              const weight = ex.target_weight ? `@ ${parseFloat(ex.target_weight)}` : '';
              // RPE target (migration 035): rides with the other targets.
              const rpe = ex.target_rpe != null ? `@ RPE ${ex.target_rpe}` : '';
              const targets = [volume, weight, rpe].filter(Boolean).join(' ');
              return (
                <li key={ex.id} className={`routine-detail-row ${ex.superset_group != null ? 'in-superset' : ''}`}>
                  {sectionHead && (
                    <div className={`rb-section-head rb-section-${ex.role}`} data-testid={`rd-section-${ex.role}`}>
                      {sectionHead}
                    </div>
                  )}
                  <div className="routine-detail-name">
                    {ex.superset_group != null && <span className="ss-badge">{supersetLabel(ex.superset_group)}</span>}
                    {ex.role === 'warmup' && <span className="role-badge role-warmup">Warm-up</span>}
                    {ex.role === 'cooldown' && <span className="role-badge role-cooldown">Cool-down</span>}
                    <strong>{ex.exercise_name}</strong>
                    <span className="routine-detail-muted"> · {ex.category}</span>
                  </div>
                  <div className="routine-detail-targets">
                    {targets || <span className="routine-detail-muted">No targets</span>}
                    {ex.cooldown_seconds != null && <span className="routine-detail-chip">Rest {ex.cooldown_seconds}s</span>}
                    {tempo && <span className="routine-detail-chip">Tempo {tempo}</span>}
                  </div>
                  {ex.notes && <p className="routine-detail-notes">{ex.notes}</p>}
                </li>
              );
            })}
          </ol>

          {/* Circuits on the routine template (Phase 1A-1): read-only summary —
              editing lives in the builder (next chunk); logging happens in the
              workout, where the circuit is copied. */}
          {routine.circuits?.length > 0 && (
            <section className="rd-circuits" data-testid="rd-circuits" aria-label="Circuits">
              <h3 className="rd-circuits-heading">Circuits</h3>
              {routine.circuits.map(c => (
                <div key={c.id} className="rd-circuit" data-testid={`rd-circuit-${c.id}`}>
                  <div className="rd-circuit-head">
                    <strong>{c.name}</strong>
                    <span className="routine-detail-muted">
                      {[
                        c.logging_mode === 'full' ? 'full logging' : 'completion',
                        c.rounds ? `${c.rounds} round${c.rounds === 1 ? '' : 's'}` : null,
                        c.work_seconds != null ? `work ${c.work_seconds}s` : null,
                        c.rest_seconds != null ? `rest ${c.rest_seconds}s` : null,
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <ol className="rd-circuit-moves">
                    {c.movements.map(m => (
                      <li key={m.id}>
                        {m.exercise_name || m.name}
                        {m.target_reps != null && <span className="routine-detail-muted"> · {m.target_reps} reps</span>}
                        {m.target_weight != null && <span className="routine-detail-muted"> · @ {m.target_weight} lbs</span>}
                        {m.target_seconds != null && <span className="routine-detail-muted"> · {m.target_seconds}s</span>}
                      </li>
                    ))}
                  </ol>
                  {c.notes && <p className="routine-detail-notes">{c.notes}</p>}
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
