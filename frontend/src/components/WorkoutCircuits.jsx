// frontend/src/components/WorkoutCircuits.jsx
// Circuit cards inside an in-progress workout (Phase 1A-1 backend, this is the
// frontend). A circuit is a group of movements done back to back for a number
// of rounds; logs live on the circuit itself (circuit_round_logs), never in
// workout_sets, so stats are untouched by circuits.
//
// Two logging modes (fixed at creation):
//   'completion' — tick rounds as done (or untick to undo).
//   'full'       — log reps + weight per movement per round.
//
// Every mutation goes through the circuits API and returns the refreshed
// circuit; the parent swaps it into `workout.circuits`.
import { useState } from 'react';
import './WorkoutCircuits.css';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

const auth = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${localStorage.getItem('ripfit_token')}`,
});

async function call(method, url, body) {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: auth(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/** True when the round has at least one completed log (round-level or per-movement). */
function roundDone(circuit, round) {
  return (circuit.round_logs || []).some(l => l.round_number === round && l.completed);
}

/** Completed movement logs for one round (full mode). */
function roundMovementLogs(circuit, round) {
  return (circuit.round_logs || []).filter(l => l.round_number === round && l.movement_id);
}

function RoundChips({ circuit, onUpdated, onError }) {
  const loggedRounds = [...new Set((circuit.round_logs || []).filter(l => l.round_number).map(l => l.round_number))];
  const count = circuit.rounds ?? Math.max(1, ...loggedRounds.map(Number), 0);
  const rounds = Array.from({ length: Math.max(count, Math.max(0, ...loggedRounds)) }, (_, i) => i + 1);

  const toggle = async (round) => {
    try {
      if (roundDone(circuit, round)) {
        const data = await call('DELETE', `/circuits/${circuit.id}/rounds/${round}`);
        onUpdated(data.circuit);
      } else {
        const data = await call('PUT', `/circuits/${circuit.id}/rounds/${round}`, { completed: true });
        onUpdated(data.circuit);
      }
    } catch (e) { onError(e.message); }
  };

  return (
    <div className="wc-rounds" role="group" aria-label={`${circuit.name} rounds`}>
      {rounds.map(r => (
        <button
          key={r}
          type="button"
          data-testid={`wc-round-${circuit.id}-${r}`}
          className={`wc-round ${roundDone(circuit, r) ? 'done' : ''}`}
          onClick={() => toggle(r)}
          aria-pressed={roundDone(circuit, r)}
          aria-label={`Round ${r}${roundDone(circuit, r) ? ', done' : ''}`}
        >
          {roundDone(circuit, r) ? '✓ ' : ''}R{r}
        </button>
      ))}
    </div>
  );
}

function FullRoundRow({ circuit, round, onUpdated, onError }) {
  const [busy, setBusy] = useState(false);
  const logs = roundMovementLogs(circuit, round);
  const logFor = (movementId) => logs.find(l => l.movement_id === movementId);

  // Pre-fill from the movement's targets on first render of the row.
  const [values, setValues] = useState(() => Object.fromEntries(
    (circuit.movements || []).map(m => [m.id, {
      reps: m.target_reps != null ? String(m.target_reps) : '',
      weight: m.target_weight != null ? String(m.target_weight) : '',
    }])
  ));

  const logMovement = async (m) => {
    const v = values[m.id] || {};
    setBusy(true);
    try {
      const data = await call('PUT', `/circuits/${circuit.id}/rounds/${round}`, {
        movement_id: m.id,
        completed: true,
        reps: String(v.reps ?? '').trim() !== '' ? parseInt(v.reps, 10) : null,
        weight: String(v.weight ?? '').trim() !== '' ? parseFloat(v.weight) : null,
      });
      onUpdated(data.circuit);
    } catch (e) { onError(e.message); } finally { setBusy(false); }
  };

  if (!circuit.movements?.length) {
    return <p className="wc-empty-moves" data-testid={`wc-round-${circuit.id}-${round}`}>No movements on this circuit yet.</p>;
  }

  return (
    <div className="wc-full-round" data-testid={`wc-round-${circuit.id}-${round}`}>
      <span className="wc-full-round-label">R{round}</span>
      <div className="wc-full-moves">
        {circuit.movements.map(m => {
          const logged = logFor(m.id);
          const target = [
            m.target_reps != null ? `${m.target_reps} reps` : null,
            m.target_weight != null ? `@ ${m.target_weight} lbs` : null,
            m.target_seconds != null ? `${m.target_seconds}s` : null,
            m.target_distance != null ? `${m.target_distance} ${m.target_distance_unit || ''}` : null,
          ].filter(Boolean).join(' ');
          return (
            <div key={m.id} className={`wc-full-move ${logged ? 'done' : ''}`}>
              <span className="wc-move-name">{m.exercise_name || m.name}{target ? ` · ${target}` : ''}</span>
              <input
                type="number" min="0" inputMode="numeric" placeholder="Reps"
                aria-label={`${circuit.name} round ${round} ${m.exercise_name || m.name} reps`}
                value={values[m.id]?.reps ?? ''}
                onChange={e => setValues(prev => ({ ...prev, [m.id]: { ...prev[m.id], reps: e.target.value } }))}
              />
              <input
                type="number" min="0" step="any" inputMode="decimal" placeholder="Lbs"
                aria-label={`${circuit.name} round ${round} ${m.exercise_name || m.name} weight`}
                value={values[m.id]?.weight ?? ''}
                onChange={e => setValues(prev => ({ ...prev, [m.id]: { ...prev[m.id], weight: e.target.value } }))}
              />
              <button type="button" disabled={busy} onClick={() => logMovement(m)}
                aria-label={`Log ${m.exercise_name || m.name} in round ${round}`}>
                {logged ? '✓ Log' : 'Log'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** One circuit card: meta line, round logging, complete toggle. */
function CircuitCard({ circuit, onUpdated, onError }) {
  const [open, setOpen] = useState(true);
  const [completing, setCompleting] = useState(false);

  const toggleComplete = async () => {
    setCompleting(true);
    try {
      const data = await call('PUT', `/circuits/${circuit.id}`, { completed: !circuit.completed });
      onUpdated(data.circuit);
    } catch (e) { onError(e.message); } finally { setCompleting(false); }
  };

  const meta = [
    circuit.logging_mode === 'full' ? 'full logging' : 'completion',
    circuit.rounds ? `${circuit.rounds} round${circuit.rounds === 1 ? '' : 's'}` : null,
    circuit.work_seconds != null ? `work ${circuit.work_seconds}s` : null,
    circuit.rest_seconds != null ? `rest ${circuit.rest_seconds}s` : null,
  ].filter(Boolean).join(' · ');

  const roundCount = circuit.rounds ?? Math.max(
    1,
    ...(circuit.round_logs || []).filter(l => l.round_number).map(l => Number(l.round_number)),
    0
  );

  return (
    <div className={`wc-card ${circuit.completed ? 'completed' : ''}`} data-testid={`wc-circuit-${circuit.id}`}>
      <div className="wc-head">
        <button type="button" className="wc-toggle" onClick={() => setOpen(o => !o)}
          aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${circuit.name}`}>
          <span className="wc-caret">{open ? '▾' : '▸'}</span> {circuit.name}
        </button>
        <span className="wc-meta">{meta}</span>
        <button type="button" className={`wc-complete ${circuit.completed ? 'done' : ''}`}
          disabled={completing} onClick={toggleComplete}
          data-testid={`wc-complete-${circuit.id}`}
          aria-label={circuit.completed ? `Undo completion of ${circuit.name}` : `Complete ${circuit.name}`}>
          {circuit.completed ? '✓ Done' : 'Complete'}
        </button>
      </div>
      {circuit.notes && open && <p className="wc-notes">{circuit.notes}</p>}
      {open && (
        <div className="wc-body">
          {circuit.logging_mode === 'full'
            ? Array.from({ length: roundCount }, (_, i) => (
                <FullRoundRow key={i + 1} circuit={circuit} round={i + 1} onUpdated={onUpdated} onError={onError} />
              ))
            : <RoundChips circuit={circuit} onUpdated={onUpdated} onError={onError} />}
        </div>
      )}
    </div>
  );
}

/**
 * The circuits section of an in-progress workout. Renders nothing when the
 * workout has no circuits.
 */
export default function WorkoutCircuits({ circuits = [], workoutId, onUpdated, onError }) {
  if (!circuits.length) return null;
  return (
    <section className="wc-section" data-testid="wc-section" aria-label="Circuits">
      <h3 className="wc-heading">Circuits</h3>
      {circuits.map(c => (
        <CircuitCard key={c.id} circuit={c} onUpdated={onUpdated} onError={onError} />
      ))}
    </section>
  );
}
