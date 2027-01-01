import { useState, useEffect, useRef, useCallback } from 'react';
import {
  DndContext, MouseSensor, TouchSensor, useSensor, useSensors,
  closestCenter,
} from '@dnd-kit/core';
import {
  SortableContext, verticalListSortingStrategy, useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import RoutineBuilder from './RoutineBuilder';
import RoutineDetail from './RoutineDetail';
import MuscleDiagram from './MuscleDiagram';
import { formatRepRange, repRangeOf, judgeReps, supersetLabel } from '../utils/repRange';
import CardioWorkout from './CardioWorkout';
import WorkoutCircuits from './WorkoutCircuits';
import ProgramsHub from './ProgramsHub';
import WaterWidget from './WaterWidget';
import WorkoutTimerBar, { baseCooldownFor, InlineTimer } from './WorkoutTimers';
import { useTempoGuide } from './TempoGuide';
import { useUserPrefs } from '../contexts/UserPrefsContext';
import { useActiveWorkoutControls } from '../contexts/ActiveWorkoutContext';
import MeditationTimer from './MeditationTimer';
import './ActiveWorkout.css';
import { TIME_INPUT_PROPS, formatTimeTyping } from '../utils/timeTyping';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

// ── Exercise reorder (Phase 3-3) ──────────────────────────────────────────
// One sortable implementation for both inputs, following the ProgramBuilder
// convention: MouseSensor activates after 5px of movement, TouchSensor after a
// 300ms press-and-hold (a quick tap still opens the exercise). Rows carry the
// persisted workout_exercises id; unsaved rows fall back to a temp key and are
// skipped by the order save (same rule as saveExerciseOrder).

function SortableExerciseRow({ ex, index, isActive, onSelect, onMove, isLast, isFirst, dragEnabled, children }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: ex.id ?? `tmp-${index}`,
    disabled: !dragEnabled,
  });
  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : undefined,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`exercise-list-item ${isActive ? 'active' : ''} ${isDragging ? 'aw-row-dragging' : ''}`}
      onClick={onSelect}
    >
      {children}
      <div className="exercise-controls" onClick={(e) => e.stopPropagation()}>
        {dragEnabled && (
          <button
            className="aw-drag-handle"
            aria-label={`Reorder ${ex.exercise_name || 'exercise'}`}
            data-tooltip="Drag to reorder"
            {...attributes}
            {...listeners}
          >⠿</button>
        )}
        <button aria-label="Move up" data-tooltip="Move up" onClick={() => onMove(index, index - 1)} disabled={isFirst}>↑</button>
        <button aria-label="Move down" data-tooltip="Move down" onClick={() => onMove(index, index + 1)} disabled={isLast}>↓</button>
        <button onClick={onSelect}>Go</button>
      </div>
    </div>
  );
}

// ── Autosave (Phase 0A-2) ─────────────────────────────────────────────────
// Notes and exercise order are written about a second after the last change,
// one pending write per key (the newest body replaces an older unsent one),
// so typing never bursts against the API rate limit.
const AUTOSAVE_DEBOUNCE_MS = 1000;

function useAutosave() {
  const pending = useRef(new Map()); // key → { url, body, onSaved }
  const timers = useRef(new Map());  // key → timeout id

  const send = (key, keepalive) => {
    clearTimeout(timers.current.get(key));
    timers.current.delete(key);
    const job = pending.current.get(key);
    if (!job) return Promise.resolve();
    pending.current.delete(key);
    return fetch(job.url, {
      method: 'PUT',
      // keepalive lets the request outlive a page that is being hidden or
      // unloaded (phone backgrounded, tab closed, refresh).
      keepalive,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
      body: JSON.stringify(job.body),
    })
      .then(res => {
        if (!res.ok) throw Object.assign(new Error(`save failed (${res.status})`), { status: res.status });
        return res.json().catch(() => null);
      })
      .then(data => { job.onSaved?.(data); })
      .catch(err => {
        // A refused write (4xx) won't succeed later; drop it.
        if (err.status && err.status < 500) return;
        // Network or server error: keep it for the next flush unless a newer
        // write already replaced it.
        if (!pending.current.has(key)) pending.current.set(key, job);
      });
  };

  const schedule = (key, url, body, onSaved, delay = AUTOSAVE_DEBOUNCE_MS) => {
    pending.current.set(key, { url, body, onSaved });
    clearTimeout(timers.current.get(key));
    timers.current.set(key, setTimeout(() => send(key, false), delay));
  };

  const flush = (key, keepalive = false) => send(key, keepalive);
  const flushAll = (keepalive = false) =>
    Promise.all([...pending.current.keys()].map(k => send(k, keepalive)));
  const cancel = (key) => {
    clearTimeout(timers.current.get(key));
    timers.current.delete(key);
    pending.current.delete(key);
  };
  const has = (key) => pending.current.has(key);

  return { schedule, flush, flushAll, cancel, has };
}


// ── Session Rating Widget ─────────────────────────────────────────────────
// Shown on the post-workout summary screen. Reads user's rating prefs
// (label, scale, display type) then submits to /stats/workouts/:id/rating.
function SessionRatingWidget({ workoutId }) {
  const [rating, setRating] = useState(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  // Default prefs — will be overridden once fetched
  const [prefs, setPrefs] = useState({ label: 'Effort & Vibes', scale: 5, display: 'slider' });
  const token = localStorage.getItem('ripfit_token');

  useEffect(() => {
    // Fetch user rating prefs
    const controller = new AbortController();
    fetch(`${API_BASE}/users/me`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(r => r.json())
      .then(data => { if (data.workout_rating_prefs) setPrefs(data.workout_rating_prefs); })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const save = async (val) => {
    if (!workoutId || saved) return;
    setRating(val);
    setSaving(true);
    try {
      await fetch(`${API_BASE}/stats/workouts/${workoutId}/rating`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_rating: val }),
      });
      setSaved(true);
    } catch (e) {
      console.error('Failed to save rating:', e);
    } finally {
      setSaving(false);
    }
  };

  const scale = prefs.scale || 5;
  const ticks = Array.from({ length: scale }, (_, i) => i + 1);

  return (
    <div className="session-rating-widget">
      <div className="session-rating-header">
        <span className="session-rating-label">{prefs.label}</span>
        {saved && <span className="session-rating-saved">Saved ✓</span>}
      </div>

      {/* Hidden element exposes current rating to the Done button handler */}
      <span data-session-rating={rating || ''} style={{ display: 'none' }} />
      {prefs.display === 'stars' ? (
        <div className="session-rating-stars">
          {ticks.map(v => (
            <button data-tooltip={`Rate ${v} out of ${scale}`}
              key={v}
              className={`star-btn ${rating >= v ? 'active' : ''}`}
              onClick={() => setRating(v)}
              disabled={saved}
              aria-label={`Rate ${v} out of ${scale}`}
            >★</button>
          ))}
        </div>
      ) : prefs.display === 'number' ? (
        <div className="session-rating-numbers">
          {ticks.map(v => (
            <button
              key={v}
              className={`number-btn ${rating === v ? 'active' : ''}`}
              onClick={() => setRating(v)}
              disabled={saved}
            >{v}</button>
          ))}
        </div>
      ) : (
        // Default: slider — value tracked locally, saved when user clicks Done
        <div className="session-rating-slider-wrap">
          <input
            type="range"
            min={1}
            max={scale}
            step={0.5}
            value={rating || Math.ceil(scale / 2)}
            className="session-rating-slider"
            onChange={e => setRating(parseFloat(e.target.value))}
            disabled={saved}
          />
          <div className="session-rating-ticks">
            <span>1</span>
            <span>{Math.ceil(scale / 2)}</span>
            <span>{scale}</span>
          </div>
          {rating && <div className="session-rating-value">{rating} / {scale}</div>}
        </div>
      )}
    </div>
  );
}

// ── Cardio pace/derive utilities ──────────────────────────────────────────

// Parse pace input MM:SS or decimal string → decimal minutes
function parsePaceString(val) {
  if (!val) return null;
  if (typeof val === 'string' && val.includes(':')) {
    const [m, s] = val.split(':').map(Number);
    return parseFloat(((m || 0) + (s || 0) / 60).toFixed(4));
  }
  return parseFloat(val) || null;
}

// Returns segment label based on exercise subcategory
function cardioSegmentLabel(subcategory) {
  if (!subcategory) return 'Segment';
  const s = subcategory.toLowerCase();
  if (s === 'swimming') return 'Lap';
  if (s === 'interval') return 'Round';
  return 'Segment';
}

// Convert pace (decimal min/unit) + distance → duration seconds
function paceDistanceToDuration(pace, distance) {
  if (!pace || !distance) return null;
  return Math.round(pace * distance * 60);
}

// Convert duration seconds + distance → pace (decimal min/unit)
function durationDistanceToPace(durationSecs, distance) {
  if (!durationSecs || !distance) return null;
  return parseFloat(((durationSecs / 60) / distance).toFixed(4));
}

// Convert duration seconds + pace → distance
function durationPaceToDistance(durationSecs, pace) {
  if (!durationSecs || !pace) return null;
  return parseFloat(((durationSecs / 60) / pace).toFixed(3));
}

// Format decimal minutes as MM:SS string
function formatPaceDisplay(decimalMins) {
  if (!decimalMins) return '—';
  const mins = Math.floor(decimalMins);
  const secs = Math.round((decimalMins - mins) * 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

// Format seconds as H:MM:SS or M:SS
function formatDurationDisplay(totalSecs) {
  if (!totalSecs) return '—';
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ── CardioSegmentForm ─────────────────────────────────────────────────────
// Replaces the standard set form for Cardio category exercises.
// Renders different fields by subcategory, auto-derives the third value
// when two of duration/distance/pace are provided.
function CardioSegmentForm({ exercise, workoutId, segments, setSegments, userPaceUnit = 'min/mile', userDistanceUnit = 'mi' }) {
  const { workoutClosedElsewhere } = useActiveWorkoutControls();
  const subcategory = exercise.subcategory || '';
  const label = cardioSegmentLabel(subcategory);
  const isInterval = subcategory.toLowerCase() === 'interval';
  const isSwimming = subcategory.toLowerCase() === 'swimming';

  const [durationInput, setDurationInput] = useState(''); // MM:SS or plain minutes
  const [distance, setDistance] = useState('');
  const [pace, setPace] = useState('');             // displayed as MM:SS, stored as decimal mins
  const [paceOverridden, setPaceOverridden] = useState(false);
  const [reps, setReps] = useState('');
  const [laps, setLaps] = useState('');
  const [lapDistance, setLapDistance] = useState(exercise.template?.goal_lap_distance || '');
  const [avgSpeed, setAvgSpeed] = useState('');
  // True once the user types their own average speed; until then it's derived.
  const [avgSpeedManual, setAvgSpeedManual] = useState(false);
  const [maxSpeed, setMaxSpeed] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [derived, setDerived] = useState(null); // which field was auto-derived

  const tok = localStorage.getItem('ripfit_token');

  // Parse MM:SS or plain number (treated as minutes) → seconds
  const parseDuration = (val) => {
    if (!val) return null;
    if (String(val).includes(':')) {
      const [m, s] = String(val).split(':').map(Number);
      return (m || 0) * 60 + (s || 0);
    }
    // Plain number → treat as minutes
    return Math.round((parseFloat(val) || 0) * 60) || null;
  };

  // Parse pace input MM:SS → decimal minutes
  const parsePace = (val) => {
    if (!val) return null;
    if (val.includes(':')) {
      const [m, s] = val.split(':').map(Number);
      return parseFloat(((m || 0) + (s || 0) / 60).toFixed(4));
    }
    return parseFloat(val) || null;
  };

  // Auto-derive the third value whenever two are filled.
  // Always recalculates on blur unless pace was manually overridden AND all three are filled.
  const handleAutoDerive = () => {
    const durSecs = parseDuration(durationInput);
    const dist = parseFloat(distance) || null;
    const paceVal = parsePace(pace);

    const hasDur = !!durSecs;
    const hasDist = !!dist;
    const hasPace = !!paceVal;

    if (hasDur && hasDist && !paceOverridden) {
      // Duration + distance → derive pace
      const p = durationDistanceToPace(durSecs, dist);
      if (p) { setPace(formatPaceDisplay(p)); setDerived('pace'); }
    } else if (hasDur && hasPace && !hasDist) {
      // Duration + pace → derive distance
      const d = durationPaceToDistance(durSecs, paceVal);
      if (d) { setDistance(String(d)); setDerived('distance'); }
    } else if (hasDist && hasPace && !hasDur) {
      // Distance + pace → derive duration
      const secs = paceDistanceToDuration(paceVal, dist);
      if (secs) {
        const m = Math.floor(secs / 60);
        const s = secs % 60;
        setDurationInput(`${m}:${String(s).padStart(2, '0')}`);
        setDerived('duration');
      }
    }

    // Average speed (mph) from distance and duration, unless the user typed
    // one. Miles only — metric waits until unit conversion is in scope.
    if (!avgSpeedManual && hasDur && hasDist && userDistanceUnit === 'mi') {
      const mph = dist / (durSecs / 3600);
      if (Number.isFinite(mph) && mph > 0) setAvgSpeed(String(Math.round(mph * 100) / 100));
    }
  };

  const handleLog = async () => {
    setSaving(true);
    try {
      const durSecs = parseDuration(durationInput);
      const paceVal = parsePace(pace);
      const segNum = segments.length + 1;

      let finalDist = parseFloat(distance) || null;
      let finalDistUnit = userDistanceUnit;
      if (isSwimming && laps && lapDistance) {
        // Store swimming distance in meters (laps × lap distance)
        finalDist = finalDist || parseFloat((parseInt(laps) * parseFloat(lapDistance)).toFixed(1));
        finalDistUnit = 'm';
      }

      const body = {
        segment_number: segNum,
        segment_label: label,
        duration_seconds: durSecs,
        distance: finalDist,
        distance_unit: finalDistUnit,
        pace: paceVal,
        pace_unit: userPaceUnit,
        pace_overridden: paceOverridden,
        reps: parseInt(reps) || null,
        avg_speed: avgSpeed ? parseFloat(avgSpeed) : null,
        max_speed: maxSpeed ? parseFloat(maxSpeed) : null,
        notes: notes || null,
      };

      const res = await fetch(
        `${API_BASE}/workouts/${workoutId}/exercises/${exercise.id}/cardio-segments`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) }
      );
      if (res.status === 409) { workoutClosedElsewhere(); return; }
      if (!res.ok) throw new Error(`segment failed (${res.status})`);
      const data = await res.json();
      setSegments(prev => [...prev, data]);

      // Reset form
      setDurationInput(''); setDistance(''); setPace('');
      setPaceOverridden(false); setReps(''); setNotes('');
      setAvgSpeed(''); setAvgSpeedManual(false); setMaxSpeed(''); setDerived(null);
    } catch (e) {
      console.error('Failed to log cardio segment:', e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="set-form cardio-segment-form">
      <h4>Log {label} {segments.length + 1}</h4>

      {/* Goal display */}
      {exercise.template && (exercise.template.goal_duration_seconds || exercise.template.goal_distance || exercise.template.goal_pace) && (
        <div className="cardio-goal-display">
          <strong>Goal: </strong>
          {exercise.template.goal_distance && <span>{exercise.template.goal_distance} {userDistanceUnit}</span>}
          {exercise.template.goal_pace && <span> @ {formatPaceDisplay(exercise.template.goal_pace)} {userPaceUnit}</span>}
          {exercise.template.goal_duration_seconds && <span> → {formatDurationDisplay(exercise.template.goal_duration_seconds)}</span>}
          {exercise.template.goal_laps && <span>{exercise.template.goal_laps} laps</span>}
          {exercise.template.goal_lap_distance && <span> ({exercise.template.goal_lap_distance}m/lap)</span>}
        </div>
      )}

      <div className="form-row">
        {isInterval ? (
          <>
            <input type="number" inputMode="numeric" min="0" placeholder="Rounds / Reps" value={reps} onChange={e => setReps(e.target.value)} />
            <input {...TIME_INPUT_PROPS} placeholder="Duration (MM:SS)" value={durationInput} onChange={e => setDurationInput(formatTimeTyping(e.target.value))} onBlur={handleAutoDerive} />
          </>
        ) : isSwimming ? (
          <>
            <input type="number" inputMode="numeric" min="0" placeholder="Laps" value={laps} onChange={e => setLaps(e.target.value)} onBlur={handleAutoDerive} />
            <input type="number" inputMode="decimal" min="0" step="0.1" placeholder="Lap distance (m)" value={lapDistance} onChange={e => setLapDistance(e.target.value)} onBlur={handleAutoDerive} />
            <input {...TIME_INPUT_PROPS} placeholder="Duration (MM:SS)" value={durationInput} onChange={e => setDurationInput(formatTimeTyping(e.target.value))} onBlur={handleAutoDerive} />
          </>
        ) : (
          <>
            <input
              {...TIME_INPUT_PROPS}
              placeholder={`Duration (MM:SS)${derived === 'duration' ? ' ← auto' : ''}`}
              value={durationInput}
              onChange={e => { setDurationInput(formatTimeTyping(e.target.value)); setDerived(null); }}
              onBlur={handleAutoDerive}
            />
            <input
              type="number" inputMode="decimal" min="0"
              step="0.01"
              placeholder={`Distance (${userDistanceUnit})${derived === 'distance' ? ' ← auto' : ''}`}
              value={distance}
              onChange={e => { setDistance(e.target.value); setDerived(null); }}
              onBlur={handleAutoDerive}
            />
            <div style={{ position: 'relative' }}>
              <input
                {...TIME_INPUT_PROPS}
                placeholder={`Pace (${userPaceUnit})${derived === 'pace' ? ' ← auto' : ''}`}
                value={pace}
                onChange={e => { setPace(formatTimeTyping(e.target.value)); setPaceOverridden(true); setDerived(null); }}
                onBlur={handleAutoDerive}
                style={{ width: '100%' }}
              />
              {paceOverridden && (
                <button aria-label="Clear override, re-derive" data-tooltip="Clear override, re-derive"
                  onClick={() => {
                    setPaceOverridden(false);
                    setPace('');
                    setDerived(null);
                    // Re-derive from duration + distance immediately
                    const durSecs = parseDuration(durationInput);
                    const dist = parseFloat(distance) || null;
                    if (durSecs && dist) {
                      const p = durationDistanceToPace(durSecs, dist);
                      if (p) setPace(formatPaceDisplay(p));
                      setDerived('pace');
                    }
                  }}
                  style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', fontSize: '0.7em', padding: '2px 4px', background: 'none', border: '1px solid #888', borderRadius: 3, cursor: 'pointer', color: '#888' }}
                 
                >↺</button>
              )}
            </div>
          </>
        )}
      </div>

      <input
        type="text"
        placeholder="Notes"
        value={notes}
        onChange={e => setNotes(e.target.value)}
        style={{ width: '100%', marginTop: '8px', padding: '8px', boxSizing: 'border-box' }}
      />

      {/* Avg/max speed — shown for cycling, running, machine subtypes */}
      {!isSwimming && (
        <div className="form-row" style={{ marginTop: '8px' }}>
          <input
            type="number" min="0"
            inputMode="decimal"
            step="0.1"
            placeholder="Avg speed"
            value={avgSpeed}
            onChange={e => { setAvgSpeed(e.target.value); setAvgSpeedManual(e.target.value !== ''); }}
            title={!avgSpeedManual && avgSpeed ? 'Worked out from distance and duration' : undefined}
          />
          <input
            type="number" inputMode="decimal" min="0"
            step="0.1"
            placeholder="Max speed"
            value={maxSpeed}
            onChange={e => setMaxSpeed(e.target.value)}
          />
        </div>
      )}

      <button onClick={handleLog} className="log-set-btn" disabled={saving} style={{ marginTop: '10px' }}>
        {saving ? 'Saving…' : `Log ${label}`}
      </button>
    </div>
  );
}

// ── Free Lift Title Modal ─────────────────────────────────────────────────
// Prompts for a custom title when starting a Free Lift. Title is optional —
// skipping defaults to "Free Lift — <date>". Can be updated during/after workout.
function FreeLiftTitleModal({ onStart, onClose }) {
  const today = new Date();
  const dateStr = today.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const defaultTitle = `Open Session — ${dateStr}`;
  const [title, setTitle] = useState('');

  const handleStart = () => {
    // Pass the entered title or null (backend/caller handles default)
    onStart(title.trim() || null);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <h3>Name Your Session</h3>
        <p style={{ fontSize: '0.9em', color: '#888', marginBottom: '12px' }}>
          Optional — leave blank to use default.
        </p>
        <input
          type="text"
          placeholder={defaultTitle}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleStart()}
          autoFocus
          maxLength={100}
          style={{ width: '100%', padding: '10px', marginBottom: '16px', boxSizing: 'border-box' }}
        />
        <div style={{ display: 'flex', gap: '8px' }}>
          <button onClick={handleStart} className="finish-btn" style={{ flex: 1, padding: '12px' }}>
            Start Workout
          </button>
          <button
            onClick={onClose}
            style={{ padding: '12px 16px', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ActiveWorkout({ activeWorkout, setActiveWorkout, workoutSummary, setWorkoutSummary, showNavClock, setShowNavClock, hubView, setHubView, selectedProgramId, setSelectedProgramId, onViewWorkout, onViewProgramStats, activeMeditation, setActiveMeditation }) {
  const [token, setToken] = useState(localStorage.getItem('ripfit_token'));

  // Item 4 (migration 045): the post-finish set-vs-target comparison. Fetched
  // once when a summary appears; by design nothing is highlighted mid-workout.
  const [targetAnalysis, setTargetAnalysis] = useState(null);
  useEffect(() => {
    if (!workoutSummary?.workout_id) { setTargetAnalysis(null); return; }
    const ctrl = new AbortController();
    fetch(`${API_BASE}/workouts/${workoutSummary.workout_id}/target-analysis`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
      signal: ctrl.signal,
    })
      .then(res => (res.ok ? res.json() : null))
      .then(data => setTargetAnalysis(data))
      .catch(() => {});
    return () => ctrl.abort();
  }, [workoutSummary?.workout_id]);
  const [routines, setRoutines] = useState([]);
  const [selectedRoutine, setSelectedRoutine] = useState(null);
  const [loading, setLoading] = useState(false);
  const [showRoutineBuilder, setShowRoutineBuilder] = useState(false);
  const [editingRoutine, setEditingRoutine] = useState(null);
  const [viewingRoutineId, setViewingRoutineId] = useState(null);
  const [showCardio, setShowCardio] = useState(false);
  const [showMeditation, setShowMeditation] = useState(false);
  const [showFreeLiftModal, setShowFreeLiftModal] = useState(false);
  const [activePrograms, setActivePrograms] = useState([]);
  // Routine sort/filter — persisted in localStorage
  const [routineSort, setRoutineSort] = useState(() => localStorage.getItem('ripfit_routine_sort') || 'name');
  const [routineFilter, setRoutineFilter] = useState('');
  const [routineFilterOpen, setRoutineFilterOpen] = useState(false);
  const [routineProgramMap, setRoutineProgramMap] = useState({}); // routineId → [programNames]

  const openEditRoutine = async (routineId) => {
    // Never edit a routine mid-workout (Patch 001).
    if (activeWorkout && String(activeWorkout.workout?.routine_id) === String(routineId)) return;
    try {
      const res = await fetch(`${API_BASE}/routines/${routineId}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      const data = await res.json();
      setEditingRoutine(data);
      setShowRoutineBuilder(true);
    } catch (err) {
      console.error('Failed to load routine for editing:', err);
    }
  };

  // Persist routine sort preference
  useEffect(() => {
    localStorage.setItem('ripfit_routine_sort', routineSort);
  }, [routineSort]);

  const fetchActivePrograms = async (signal) => {
    try {
      const res = await fetch(`${API_BASE}/programs/active`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      const data = await res.json();
      setActivePrograms(data.programs || []);
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.error('Failed to fetch active programs:', err);
    }
  };

  const fetchProgramMap = async (signal) => {
    try {
      const res = await fetch(`${API_BASE}/programs`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      const data = await res.json();
      const map = {};
      for (const prog of (data.programs || [])) {
        // Fetch each program's routines to build the map
        const pr = await fetch(`${API_BASE}/programs/${prog.id}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal,
        });
        const pd = await pr.json();
        for (const day of (pd.days || [])) {
          if (day.routine_id) {
            if (!map[day.routine_id]) map[day.routine_id] = [];
            if (!map[day.routine_id].includes(prog.name)) {
              map[day.routine_id].push(prog.name);
            }
          }
        }
      }
      setRoutineProgramMap(map);
    } catch (err) {
      // Non-critical, silently fail
    }
  };

  const startProgramWorkout = async (programId, day) => {
    const today = new Date();
    const dateStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
    try {
      const res = await fetch(`${API_BASE}/programs/${programId}/days/${day.program_routine_id || day.id}/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workout_date: dateStr }),
      });
      const data = await res.json();
      if (data.workout) {
        setActiveWorkout(data);
        // Infer workout type from exercises
        if (data.exercises?.length > 0) {
          const cats = data.exercises.map(e => e.category);
          const hasCardio = cats.some(c => c === 'Cardio');
          const hasStrength = cats.some(c => c !== 'Cardio');
          const inferredType = hasCardio && hasStrength ? 'mixed' : hasCardio ? 'cardio' : 'strength';
          fetch(`${API_BASE}/workouts/${data.workout.id}/type`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ workout_type: inferredType }),
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error('Failed to start program workout:', err);
      alert('Failed to start workout');
    }
  };

  const fetchRoutines = async (signal) => {
    try {
      const res = await fetch(`${API_BASE}/routines`, {
        headers: { 'Authorization': `Bearer ${token}` },
        signal,
      });
      const data = await res.json();
      setRoutines(data.routines || []);
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.error('Failed to fetch routines:', err);
    }
  };

  // All fetch calls after functions are defined.
  //
  // These load the workout hub (routines, programs, and one request per
  // program for the routine→program map). None of it is shown while a workout
  // is in progress, but ActiveWorkout remounts every time the user returns to
  // the Workouts tab — so without the guard each Stats → Workouts round trip
  // re-fired the whole burst against the API rate limit. It now runs only when
  // the hub is actually on screen, and refetches once the workout ends.
  const hubVisible = !activeWorkout;
  useEffect(() => {
    if (!token || !hubVisible) return undefined;
    const controller = new AbortController();
    fetchRoutines(controller.signal);
    fetchActivePrograms(controller.signal);
    fetchProgramMap(controller.signal);
    return () => controller.abort();
  }, [token, hubVisible]);

  const startWorkout = async (routineId, workout_title = null, preloadCardio = null) => {
    try {
      let res;
      const today = new Date();
      const dateStr = today.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      // workout_date is a bare DATE: send the user's local calendar day, not the
      // UTC one (toISOString shifted evening workouts to tomorrow).
      const localDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

      if (routineId === null) {
        let finalTitle;
        if (preloadCardio) {
          finalTitle = workout_title || `${preloadCardio.typeDef.name} — ${dateStr}`;
        } else {
          finalTitle = workout_title || `Open Session — ${dateStr}`;
        }
        res = await fetch(`${API_BASE}/workouts/start-free`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            workout_date: localDate,
            workout_title: finalTitle,
            workout_type: preloadCardio ? 'cardio' : 'open',
            // Saved with the row, so it is in this first response (Phase 0B-1).
            ...(preloadCardio?.goals?.pre_session_notes ? { overall_notes: preloadCardio.goals.pre_session_notes } : {}),
          }),
        });
      } else {
        res = await fetch(`${API_BASE}/routines/${routineId}/start-workout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ workout_date: localDate }),
        });
      }
      const data = await res.json();

      // If Quick Cardio was used, pre-add the cardio exercise
      if (preloadCardio && data.workout?.id) {
        const { typeDef, goals } = preloadCardio;
        // Find the exercise ID for this cardio type from the DB
        const exRes = await fetch(
          `${API_BASE}/workouts/exercises/search?q=${encodeURIComponent(typeDef.name)}&limit=1`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const exData = await exRes.json();
        const exercise = exData.exercises?.[0];

        if (exercise) {
          // Parse pace MM:SS → decimal minutes
          const parsePace = (val) => {
            if (!val) return null;
            if (String(val).includes(':')) {
              const [m, s] = String(val).split(':').map(Number);
              return parseFloat(((m || 0) + (s || 0) / 60).toFixed(4));
            }
            return parseFloat(val) || null;
          };

          const addRes = await fetch(`${API_BASE}/workouts/${data.workout.id}/exercises`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              exercise_id: exercise.id,
              order_index: 1,
              goal_duration_seconds: goals.duration ? parseInt(goals.duration) * 60 : null,
              goal_distance: goals.distance ? parseFloat(goals.distance) : null,
              goal_distance_unit: goals.distance_unit || 'mi',
              goal_pace: parsePace(goals.pace),
              goal_pace_unit: 'min/mile',
              goal_laps: goals.laps ? parseInt(goals.laps) : null,
              goal_lap_distance: goals.lap_distance ? parseFloat(goals.lap_distance) : null,
            }),
          });
          const addedEx = await addRes.json();

          data.exercises = [{
            ...addedEx,
            exercise_name: exercise.name,
            category: exercise.category,
            subcategory: typeDef.subcategory,
            equipment_type: exercise.equipment_type,
            logged_sets: [],
            template: {
              goal_duration_seconds: goals.duration ? parseInt(goals.duration) * 60 : null,
              goal_distance: goals.distance ? parseFloat(goals.distance) : null,
              goal_distance_unit: goals.distance_unit || 'mi',
              goal_pace: parsePace(goals.pace),
              goal_pace_unit: 'min/mile',
              goal_laps: goals.laps ? parseInt(goals.laps) : null,
              goal_lap_distance: goals.lap_distance ? parseFloat(goals.lap_distance) : null,
            },
          }];

        }
      }

      setActiveWorkout(data);

      // For routine-based workouts, set the correct type immediately based on exercises
      if (routineId !== null && data.workout?.id && data.exercises?.length > 0) {
        const cats = data.exercises.map(e => e.category);
        const hasCardio = cats.some(c => c === 'Cardio');
        const hasStrength = cats.some(c => c !== 'Cardio');
        const inferredType = hasCardio && hasStrength ? 'mixed' : hasCardio ? 'cardio' : 'strength';
        fetch(`${API_BASE}/workouts/${data.workout.id}/type`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ workout_type: inferredType }),
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Failed to start workout:', err);
      alert('Failed to start workout');
    }
  };

  const logSet = async (exerciseIdx, setData) => {
    const exercise = activeWorkout.exercises[exerciseIdx];
    
    try {
      const res = await fetch(`${API_BASE}/workouts/${activeWorkout.workout.id}/sets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          workout_exercise_id: exercise.id,
          ...setData
        })
      });
      
      if (res.ok) {
        // Update activeWorkout exercises to keep parent state in sync
        const newExercises = [...activeWorkout.exercises];
        if (!newExercises[exerciseIdx].logged_sets) {
          newExercises[exerciseIdx].logged_sets = [];
        }
        newExercises[exerciseIdx].logged_sets.push(setData);
        setActiveWorkout({ ...activeWorkout, exercises: newExercises });
      }
    } catch (err) {
      console.error('Failed to log set:', err);
    }
  };

  const finishWorkout = async (workoutNotes, sessionRating = null, ratingPrefs = null, cardioSegmentsByExercise = {}) => {
    const token = localStorage.getItem('ripfit_token');
    
    // Save any exercise notes
    for (const ex of activeWorkout.exercises) {
      if (ex.exercise_notes) {
        try {
          await fetch(`${API_BASE}/workouts/${activeWorkout.workout.id}/exercises/${ex.id}/notes`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ notes: ex.exercise_notes })
          });
        } catch (err) {
          console.error('Failed to save notes:', err);
        }
      }
    }

    // Save workout-level notes
    if (workoutNotes) {
      try {
        await fetch(`${API_BASE}/workouts/${activeWorkout.workout.id}/notes`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ overall_notes: workoutNotes })
        });
      } catch (err) {
        console.error('Failed to save workout notes:', err);
      }
    }
    
    // Pause lives in the client: send the finished total (including a pause
    // still running) so the server's duration excludes it.
    const w = activeWorkout.workout;
    const pausedSeconds = (w.total_paused_seconds || 0) + (w.paused_at
      ? Math.max(0, Math.floor((Date.now() - new Date(w.paused_at).getTime()) / 1000))
      : 0);

    try {
      const finishRes = await fetch(`${API_BASE}/workouts/${activeWorkout.workout.id}/finish`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ total_paused_seconds: pausedSeconds }),
      });
      if (!finishRes.ok) throw new Error(`finish failed (${finishRes.status})`);
      const finished = await finishRes.json();

      // Nothing logged: the server cancelled it instead of completing it.
      if (finished.cancelled_empty) {
        alert(finished.message || 'Nothing was logged, so this workout was cancelled.');
        setActiveWorkout(null);
        return;
      }

      fetchActivePrograms(); // refresh Continue Program cards with post-finish progress

      // Save rating immediately if one was set in the finish modal
      if (sessionRating) {
        await fetch(`${API_BASE}/stats/workouts/${activeWorkout.workout.id}/rating`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ session_rating: sessionRating }),
        }).catch(e => console.error('Failed to save rating:', e));
      }

      // Progressive overload preference: programs carry their own strategy,
      // standalone routines fall back to the per-exercise default.
      let programOverload = null;
      if (activeWorkout.workout.program_id) {
        try {
          const progRes = await fetch(`${API_BASE}/programs/${activeWorkout.workout.program_id}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const progData = await progRes.json();
          const prog = progData.program || progData;
          // Program week: from the start date; failing that, the week of the
          // program day this workout was started from.
          const slotWeek = (progData.days || prog.days || [])
            .find(d => d.id === activeWorkout.workout.program_routine_id)?.week_number ?? null;
          programOverload = {
            strategy: prog?.overload_strategy || 'none',
            increment: prog?.overload_increment ?? null,
            week: programWeekFromStart(prog?.start_date) ?? slotWeek,
          };
        } catch (err) {
          console.error('Failed to load program overload prefs:', err);
        }
      }

      // Build summary data before clearing workout (subtract any paused time)
      const rawMs = Date.now() - new Date(activeWorkout.workout.start_time).getTime();
      const durationSeconds = Math.round(rawMs / 1000 - pausedSeconds);
      setWorkoutSummary({
        workout_id: activeWorkout.workout.id,
        routine_name: activeWorkout.routine_name,
        duration_seconds: durationSeconds,
        session_rating: sessionRating,
        rating_prefs: ratingPrefs,
        exercises: [...activeWorkout.exercises]
          .sort((a, b) => (a.order_index || 0) - (b.order_index || 0))
          .map(ex => ({
            workout_exercise_id: ex.id,
            exercise_name: ex.exercise_name,
            exercise_id: ex.exercise_id,
            category: ex.category,
            subcategory: ex.subcategory || null,
            order_index: ex.order_index,
            logged_sets: ex.logged_sets || [],
            // A Quick Cardio finished with no segment: the server saved the
            // elapsed time as Segment 1 (Phase 0B-1b); show it in the summary.
            cardio_segments: finished.saved_segment?.workout_exercise_id === ex.id
              ? [finished.saved_segment]
              : (cardioSegmentsByExercise[ex.id] || []),
            target_sets: ex.template?.target_sets,
            target_reps_min: ex.template?.target_reps_min,
            target_reps_max: ex.template?.target_reps_max,
            target_weight: ex.template?.target_weight,
            exercise_notes: ex.exercise_notes
          })),
        workout_notes: workoutNotes || '',
        previous_workout_notes: activeWorkout.previous_overall_notes || null,
        previous_workout_date: activeWorkout.last_workout_date || null,
        workout_date: activeWorkout.workout.workout_date || null,
        routine_id: activeWorkout.workout.routine_id || null,
        overload: activeWorkout.workout.routine_id
          ? computeOverloadSuggestions(
              activeWorkout.exercises.map(ex => ({
                exercise_id: ex.exercise_id,
                exercise_name: ex.exercise_name,
                category: ex.category,
                logged_sets: ex.logged_sets || [],
                previous_sets: ex.last_performance?.sets_completed || [],
                target_sets: ex.template?.target_sets,
                target_reps_min: ex.template?.target_reps_min,
                target_reps_max: ex.template?.target_reps_max,
                target_weight: ex.template?.target_weight,
                overload_strategy: ex.template?.overload_strategy,
                overload_increment: ex.template?.overload_increment,
                overload_schedule: ex.template?.overload_schedule,
                overload_week_targets: ex.template?.overload_week_targets,
              })),
              programOverload
            )
          : null
      });
      setActiveWorkout(null);
    } catch (err) {
      console.error('Failed to finish workout:', err);
      alert('Could not finish the workout. Check your connection and try again.');
    }
  };

  const cancelWorkout = async () => {
    const token = localStorage.getItem('ripfit_token');
    try {
      await fetch(`${API_BASE}/workouts/${activeWorkout.workout.id}/cancel`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        }
      });
    } catch (err) {
      console.error('Failed to cancel workout:', err);
    }
    setActiveWorkout(null); // discard locally regardless of network outcome
  };

  if (!token) {
    return (
      <div className="workout-container">
        <p>Please log in to track workouts</p>
      </div>
    );
  }

  if (workoutSummary) {
    const strengthExercises = workoutSummary.exercises.filter(ex => ex.category !== 'Cardio');
    const totalSets = strengthExercises.reduce((sum, ex) => sum + (ex.logged_sets?.length || 0), 0);
    const totalReps = strengthExercises.reduce((sum, ex) =>
      sum + (ex.logged_sets || []).reduce((s, set) => s + (set.reps_completed || 0), 0), 0);
    const totalSeconds = workoutSummary.duration_seconds || 0;
    const dHours = Math.floor(totalSeconds / 3600);
    const dMins = Math.floor((totalSeconds % 3600) / 60);
    const dSecs = totalSeconds % 60;
    const durationStr = dHours > 0
      ? `${String(dHours).padStart(2,'0')}:${String(dMins).padStart(2,'0')}:${String(dSecs).padStart(2,'0')}`
      : `${String(dMins).padStart(2,'0')}:${String(dSecs).padStart(2,'0')}`;

    return (
      <div className="workout-container">
        <div className="workout-summary">
          <h2>Workout Complete!</h2>
          <h3>{workoutSummary.routine_name}</h3>

          <div className="summary-stats">
            <div className="stat-box">
              <span className="stat-value">{durationStr}</span>
              <span className="stat-label">Duration</span>
            </div>
            <div className="stat-box">
              <span className="stat-value">{workoutSummary.exercises.length}</span>
              <span className="stat-label">Exercises</span>
            </div>
            {totalSets > 0 && (
              <div className="stat-box">
                <span className="stat-value">{totalSets}</span>
                <span className="stat-label">Sets</span>
              </div>
            )}
            {totalReps > 0 && (
              <div className="stat-box">
                <span className="stat-value">{totalReps}</span>
                <span className="stat-label">Total Reps</span>
              </div>
            )}
          </div>

          <div className="summary-exercises">
            <h4>Exercise Breakdown</h4>
            {workoutSummary.exercises.map((ex, idx) => (
              <div key={idx} className="summary-exercise-item">
                <strong>{ex.exercise_name}</strong>
                <span className="summary-category">{ex.category}</span>
                {ex.category === 'Cardio' ? (
                  <div className="summary-sets">
                    {ex.cardio_segments && ex.cardio_segments.length > 0 ? (
                      ex.cardio_segments.map((seg, sIdx) => (
                        <span key={sIdx} className="set-pill">
                          {seg.segment_label} {seg.segment_number}:
                          {seg.duration_seconds ? ` ${formatDurationDisplay(seg.duration_seconds)}` : ''}
                          {seg.distance ? ` · ${seg.distance}${seg.distance_unit ? ` ${seg.distance_unit}` : ''}` : ''}
                          {seg.pace ? ` · ${formatPaceDisplay(seg.pace)}/${seg.pace_unit || 'mi'}` : ''}
                          {seg.reps ? ` · ${seg.reps} reps` : ''}
                        </span>
                      ))
                    ) : (
                      <span className="skipped">No segments logged</span>
                    )}
                  </div>
                ) : (
                  <div className="summary-sets">
                    {ex.logged_sets && ex.logged_sets.length > 0 ? (
                      ex.logged_sets.map((set, sIdx) => (
                        <span key={sIdx} className="set-pill">
                          {set.reps_completed} × {set.weight_used === 0 ? 'BW' : `${set.weight_used} lbs`}
                          {set.rpe ? ` @ RPE ${set.rpe}` : ''}
                        </span>
                      ))
                    ) : (
                      <span className="skipped">Skipped</span>
                    )}
                  </div>
                )}
                {(() => {
                  const tabata = (ex.logged_sets || []).filter(st => st.set_type === 'tabata');
                  if (tabata.length === 0) return null;
                  const reps = tabata.reduce((a, st) => a + (parseInt(st.reps_completed, 10) || 0), 0);
                  return (
                    <p className="summary-tabata">
                      ⏱ Tabata: {tabata.length} interval{tabata.length === 1 ? '' : 's'} completed{reps > 0 ? ` · ${reps} reps` : ''}
                    </p>
                  );
                })()}
                {ex.category !== 'Cardio' && ex.target_sets && (ex.logged_sets?.length || 0) < ex.target_sets && (
                  <p className="sets-caution">Completed {ex.logged_sets?.length || 0} of {ex.target_sets} sets</p>
                )}
                {/* Item 4: neutral post-finish comparison against the chosen
                    target source. Never shown mid-workout. */}
                {(() => {
                  const a = (targetAnalysis?.exercises || []).find(e => e.workout_exercise_id === ex.workout_exercise_id);
                  if (!a?.target) return null;
                  const s = a.summary;
                  const parts = [];
                  if (s.hit) parts.push(`${s.hit} hit`);
                  if (s.exceeded) parts.push(`${s.exceeded} above target`);
                  if (s.missed) parts.push(`${s.missed} short of target`);
                  if (targetAnalysis.target_source === 'previous' && s.unlogged) {
                    parts.push(`${s.unlogged} set${s.unlogged === 1 ? '' : 's'} beyond last session`);
                  }
                  if (parts.length === 0) return null;
                  const targetLabel = a.target.sets
                    ? 'vs last session'
                    : `target ${a.target.target_sets ?? '?'} × ${formatRepRange(a.target.target_reps_min, a.target.target_reps_max) || '?'}${a.target.target_rpe != null ? ` @ RPE ${a.target.target_rpe}` : ''}`;
                  return (
                    <p className="summary-target-line" data-testid="summary-target-line">
                      {targetLabel}: {parts.join(' · ')}{s.rpe_avg != null ? ` · avg RPE ${s.rpe_avg}` : ''}
                    </p>
                  );
                })()}
                {ex.exercise_notes && (
                  <p className="summary-notes">{ex.exercise_notes}</p>
                )}
              </div>
            ))}
          </div>

          {workoutSummary.workout_notes && (
            <div className="summary-workout-notes">
              <h4>Workout Notes{workoutSummary.workout_date && ` · ${formatWorkoutDate(workoutSummary.workout_date)}`}</h4>
              <p style={{color: '#fff', whiteSpace: 'pre-wrap'}}>{workoutSummary.workout_notes}</p>
            </div>
          )}

          {workoutSummary.previous_workout_notes && (
            <div className="summary-workout-notes" style={{marginTop: '10px', borderLeft: '3px solid #888'}}>
              <h4>Previous Workout Notes{workoutSummary.previous_workout_date && ` · ${formatWorkoutDate(workoutSummary.previous_workout_date)}`}</h4>
              <p style={{color: '#fff', whiteSpace: 'pre-wrap'}}>{workoutSummary.previous_workout_notes}</p>
            </div>
          )}

          {workoutSummary.session_rating && (
            <div className="summary-rating" style={{ marginTop: '16px', padding: '12px', background: 'var(--bg-elevated)', borderRadius: '8px', textAlign: 'center' }}>
              <span style={{ fontSize: '0.85em', color: 'var(--text-secondary)', display: 'block', marginBottom: '6px' }}>
                {workoutSummary.rating_prefs?.label || 'Effort & Vibes'}
              </span>
              <span style={{ fontSize: '1.4em', fontWeight: 700, color: 'var(--color-warning)' }}>
                {workoutSummary.session_rating} / {workoutSummary.rating_prefs?.scale || 5}
              </span>
            </div>
          )}

          {workoutSummary.overload?.length > 0 && workoutSummary.routine_id && (
            <OverloadSuggestionCard
              routineId={workoutSummary.routine_id}
              suggestions={workoutSummary.overload}
              onDone={() => setWorkoutSummary(prev => ({ ...prev, overload: null }))}
            />
          )}

          <button
            onClick={() => setWorkoutSummary(null)}
            className="finish-btn"
            style={{ width: '100%', padding: '14px', fontSize: '1.1em', marginTop: '20px' }}
          >
            Done
          </button>
        </div>
      </div>
    );
  }

  // A running meditation lives in App state, so coming back to this tab lands on
  // it again even though showMeditation (local, reset on remount) is false.
  if ((showMeditation || activeMeditation) && !activeWorkout) {
    return (
      <MeditationTimer
        session={activeMeditation}
        setSession={setActiveMeditation}
        onClose={() => setShowMeditation(false)}
      />
    );
  }

  if (activeWorkout) {
    return <WorkoutInProgress 
      workout={activeWorkout}
      setActiveWorkout={setActiveWorkout}
      onLogSet={logSet}
      onFinish={finishWorkout}
      onCancel={cancelWorkout}
      showNavClock={showNavClock}
      setShowNavClock={setShowNavClock}
    />;
  }

  // Sort and filter routines
  const getFilteredSortedRoutines = () => {
    let list = [...routines];
    if (routineFilter) {
      list = list.filter(r =>
        r.name.toLowerCase().includes(routineFilter.toLowerCase()) ||
        r.description?.toLowerCase().includes(routineFilter.toLowerCase())
      );
    }
    switch (routineSort) {
      case 'name':         return list.sort((a,b) => a.name.localeCompare(b.name));
      case 'name_desc':    return list.sort((a,b) => b.name.localeCompare(a.name));
      case 'size':         return list.sort((a,b) => (b.exercise_count||0) - (a.exercise_count||0));
      case 'size_asc':     return list.sort((a,b) => (a.exercise_count||0) - (b.exercise_count||0));
      case 'created':      return list.sort((a,b) => new Date(b.created_at) - new Date(a.created_at));
      case 'created_asc':  return list.sort((a,b) => new Date(a.created_at) - new Date(b.created_at));
      case 'used':         return list.sort((a,b) => (b.use_count||0) - (a.use_count||0));
      case 'used_asc':     return list.sort((a,b) => (a.use_count||0) - (b.use_count||0));
      default:             return list;
    }
  };

  // Full-page routine builder (create and edit) replaces the hub.
  if (showRoutineBuilder) {
    const closeBuilder = () => { setShowRoutineBuilder(false); setEditingRoutine(null); };
    return (
      <RoutineBuilder
        key={editingRoutine?.id ?? 'new'}
        existingRoutine={editingRoutine}
        onClose={closeBuilder}
        onSaved={() => { closeBuilder(); fetchRoutines(); }}
        onDeleted={() => { closeBuilder(); setViewingRoutineId(null); fetchRoutines(); }}
      />
    );
  }

  if (viewingRoutineId) {
    return (
      <div className="workout-container">
        <RoutineDetail
          routineId={viewingRoutineId}
          activeWorkout={activeWorkout}
          starting={loading}
          onBack={() => setViewingRoutineId(null)}
          onEdit={(routine) => { setEditingRoutine(routine); setShowRoutineBuilder(true); }}
          onStart={(id) => { setViewingRoutineId(null); startWorkout(id); }}
        />
      </div>
    );
  }

  if (hubView === 'programs') {
    return (
      <div className="workout-container">
        <div className="aw-hub-back-bar">
          <button className="aw-hub-back-btn" onClick={() => { setHubView('home'); setSelectedProgramId(null); }}>← Workouts</button>
          <WaterWidget />
        </div>
        <ProgramsHub
          initialProgramId={selectedProgramId}
          onStartProgramWorkout={(programId, day) => {
            setHubView('home');
            setSelectedProgramId(null);
            startProgramWorkout(programId, day);
          }}
          // Open day (chat-29): the free-start flow, titled by startWorkout
          // as "Open Session — <date>" with workout_type 'open'.
          onStartOpenSession={() => {
            setHubView('home');
            setSelectedProgramId(null);
            startWorkout(null);
          }}
          onViewProgramStats={onViewProgramStats}
          onViewWorkout={onViewWorkout}
          onProgramOpened={setSelectedProgramId}
        />
      </div>
    );
  }

  return (
    <div className="workout-container">

      {/* Top bar with water widget */}
      <div className="aw-topbar">
        <WaterWidget />
      </div>

      {/* ── Continue Active Program(s) ── */}
      {activePrograms.length > 0 && (
        <div className="aw-programs-section">
          <h3 className="aw-section-label">Continue Program</h3>
          <div className="aw-program-cards">
            {activePrograms.map(prog => {
              const nextDay = prog.next_day;
              const done = parseInt(prog.completed_workouts) || 0;
              const total = parseInt(prog.total_workout_days) || 0;
              const pct = total > 0 ? Math.round((done / total) * 100) : 0;
              return (
                <div
                  key={prog.id}
                  className="aw-program-card"
                  onClick={() => { setSelectedProgramId(prog.id); setHubView('programs'); }}
                  style={{ cursor: 'pointer' }}
                >
                  <div className="aw-program-card-header">
                    <span className="aw-program-name">{prog.name}</span>
                    <span className="aw-program-pct">{pct}%</span>
                  </div>
                  <div className="aw-program-progress">
                    <div className="aw-program-progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  {nextDay ? (
                    <div className="aw-program-next">
                      <span className="aw-program-next-label">Next: {nextDay.routine_name || 'Workout'}</span>
                      <button
                        className="aw-program-start-btn"
                        onClick={e => { e.stopPropagation(); startProgramWorkout(prog.id, nextDay); }}
                        disabled={loading}
                      >
                        Start
                      </button>
                    </div>
                  ) : (
                    <p className="aw-program-complete">All workouts complete ✓</p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Log a Workout ── */}
      <div className="log-workout-section">
        <h2 className="log-workout-title">Log a Workout</h2>
        <button className="free-lift-btn" onClick={() => setShowFreeLiftModal(true)} disabled={loading}>
          Open Session
        </button>
        <div className="workout-type-row">
          <button className="workout-type-btn" onClick={() => document.getElementById('routines-section')?.scrollIntoView({ behavior: 'smooth' })}>
            Routines
          </button>
          <button className="workout-type-btn" onClick={() => setShowCardio(true)}>
            Quick Cardio
          </button>
          <button className="workout-type-btn" onClick={() => setHubView('programs')}>
            Programs
          </button>
          <button className="workout-type-btn" onClick={() => setShowMeditation(true)}>
            Meditation
          </button>
        </div>
      </div>

      {/* ── Routines ── */}
      <div id="routines-section">
        <div className="routines-header">
          <h3>Your Routines</h3>
          <button className="create-routine-btn" onClick={() => { setEditingRoutine(null); setShowRoutineBuilder(true); }}>
            + New Routine
          </button>
        </div>

        {/* Sort + Filter */}
        <div className="aw-routine-controls">
          <input
            className="aw-routine-search"
            placeholder="Search routines…"
            value={routineFilter}
            onChange={e => setRoutineFilter(e.target.value)}
          />
          <select
            className="aw-routine-sort"
            value={routineSort}
            onChange={e => setRoutineSort(e.target.value)}
          >
            <option value="name">Name A–Z</option>
            <option value="name_desc">Name Z–A</option>
            <option value="size">Most exercises</option>
            <option value="size_asc">Fewest exercises</option>
            <option value="created">Newest first</option>
            <option value="created_asc">Oldest first</option>
            <option value="used">Most used</option>
            <option value="used_asc">Least used</option>
          </select>
        </div>

        <div className="routines-list">
          {getFilteredSortedRoutines().length === 0 ? (
            <p>{routines.length === 0 ? 'No routines yet. Create one above.' : 'No routines match your search.'}</p>
          ) : (
            getFilteredSortedRoutines().map(routine => {
              const programs = routineProgramMap[routine.id] || [];
              return (
                <div key={routine.id} className="routine-card">
                  <div className="routine-card-top">
                    <h3>
                      <button type="button" className="routine-card-title-btn" onClick={() => setViewingRoutineId(routine.id)}>
                        {routine.name}
                      </button>
                    </h3>
                    {programs.length > 0 && (
                      <span
                        className="routine-program-badge"
                        title={programs.join(', ')}
                      >
                        {programs.length === 1 ? '1 program' : `${programs.length} programs`}
                      </span>
                    )}
                  </div>
                  {routine.description && <p className="routine-card-description">{routine.description}</p>}
                  <p>{routine.exercise_count} exercises</p>
                  <div className="routine-card-actions">
                    <button onClick={() => startWorkout(routine.id)} disabled={loading}>
                      Start Workout
                    </button>
                    <button className="routine-card-edit-btn" onClick={() => setViewingRoutineId(routine.id)}>
                      View
                    </button>
                    <button className="routine-card-edit-btn" onClick={() => openEditRoutine(routine.id)}>
                      Edit
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {showFreeLiftModal && (
        <FreeLiftTitleModal
          onStart={(title) => {
            setShowFreeLiftModal(false);
            startWorkout(null, title, null);
          }}
          onClose={() => setShowFreeLiftModal(false)}
        />
      )}

      {showCardio && (
        <CardioWorkout
          onStart={(typeDef, goals) => {
            setShowCardio(false);
            startWorkout(null, null, { typeDef, goals });
          }}
          onClose={() => setShowCardio(false)}
        />
      )}

    </div>
  );
}

// ── Progressive overload ───────────────────────────────────────────────────

const DEFAULT_INCREMENTS = { weight: 2.5, reps: 1, sets: 1 };

/** Program week today (1-based) from its start date, or null when unknown. */
function programWeekFromStart(startDate) {
  if (!startDate) return null;
  const start = new Date(`${String(startDate).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(start.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.floor((today - start) / 86400000);
  return days < 0 ? null : Math.floor(days / 7) + 1;
}

const numOrNull = v => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * A bare DATE column (workout_date) as a local date string. The API sends it
 * as "YYYY-MM-DD" or midnight-UTC ISO; parsing either with new Date() shifts it
 * a day back west of UTC, so only the calendar part is used.
 */
function formatWorkoutDate(value) {
  if (!value) return '';
  const d = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString();
}

/**
 * Per-exercise progressive overload suggestions for the end-of-workout screen.
 *
 * An exercise is eligible when its effective strategy isn't 'none': its own
 * routine_exercises.overload_strategy, else (program workouts) the program's.
 * It gets a suggestion only when the top of its rep range was reached two
 * sessions running: this session and the previous one from this routine
 * (last_performance) each logged every target set at reps ≥ target_reps_max
 * and at the target weight. Each exercise is judged on its own. The increment is the exercise's own, else the
 * program's, else a sensible default. Custom schedules look up the current
 * program week in overload_week_targets and fall back to overload_increment.
 */
function computeOverloadSuggestions(exercises, program) {
  const suggestions = [];

  for (const ex of exercises) {
    if (ex.category === 'Cardio' || !ex.target_sets || !(ex.target_reps_max || ex.target_reps_min)) continue;

    const own = ex.overload_strategy && ex.overload_strategy !== 'none' ? ex.overload_strategy : null;
    const inherited = program?.strategy && program.strategy !== 'none' ? program.strategy : null;
    const strategy = own || inherited;
    if (!strategy) continue;

    const targetSets = parseInt(ex.target_sets, 10);
    const repsMin = parseInt(ex.target_reps_min ?? ex.target_reps_max, 10);
    const repsMax = parseInt(ex.target_reps_max ?? ex.target_reps_min, 10);
    const targetWeight = numOrNull(ex.target_weight);
    // Straight sets only. EMOM / Tabata / AMRAP sets record intervals and
    // rounds (often at no weight), so they can't be judged against set targets.
    const sets = (ex.logged_sets || []).filter(st => !st.set_type || st.set_type === 'normal');
    // last_performance rows use { reps, weight }.
    const previous = (ex.previous_sets || []).map(st => ({ reps_completed: st.reps, weight_used: st.weight }));

    const topOfRangeHit = list => list.length >= targetSets && list.every(st =>
      parseInt(st.reps_completed, 10) >= repsMax &&
      (targetWeight == null || parseFloat(st.weight_used) >= targetWeight)
    );
    if (!topOfRangeHit(sets) || !topOfRangeHit(previous)) continue;

    // Increment: exercise → program → default. A custom schedule overrides
    // with this week's entry when there is one.
    let step = numOrNull(own ? ex.overload_increment : null)
      ?? numOrNull(program?.increment)
      ?? DEFAULT_INCREMENTS[strategy];
    let week = null;
    if (own && ex.overload_schedule === 'custom' && ex.overload_week_targets) {
      week = program?.week ?? null;
      const weekStep = week != null ? numOrNull(ex.overload_week_targets[String(week)]) : null;
      if (weekStep != null) step = weekStep;
    }
    if (!Number.isFinite(step) || step <= 0) continue;   // e.g. a deliberate 0 for this week

    suggestions.push({
      exercise_id: ex.exercise_id,
      exercise_name: ex.exercise_name,
      mode: strategy,
      step,
      week,
      source: own ? 'exercise' : 'program',
      new_sets: strategy === 'sets' ? targetSets + step : targetSets,
      // A reps bump shifts the whole range: 10–12 + 1 → 11–13.
      new_reps_min: strategy === 'reps' ? repsMin + step : repsMin,
      new_reps_max: strategy === 'reps' ? repsMax + step : repsMax,
      new_weight: strategy === 'weight' ? (targetWeight || 0) + step : targetWeight,
    });
  }

  return suggestions.length > 0 ? suggestions : null;
}

const OVERLOAD_UNITS = { weight: 'lbs', reps: 'reps', sets: 'sets' };

/**
 * Overload suggestions on the post-workout summary — one row per exercise,
 * each individually accepted. Nothing changes until the user applies.
 */
function OverloadSuggestionCard({ routineId, suggestions, onDone }) {
  const [state, setState] = useState('');   // '' | 'saving' | 'applied' | 'error'
  const [accepted, setAccepted] = useState(() => new Set(suggestions.map(s => s.exercise_id)));

  const toggle = (id) => setAccepted(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const apply = async () => {
    const chosen = suggestions.filter(s => accepted.has(s.exercise_id));
    if (chosen.length === 0) { onDone(); return; }
    setState('saving');
    try {
      const tok = localStorage.getItem('ripfit_token');
      const detailRes = await fetch(`${API_BASE}/routines/${routineId}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      if (!detailRes.ok) throw new Error('Could not load routine');
      const detail = await detailRes.json();

      const byExercise = new Map(chosen.map(s => [s.exercise_id, s]));

      // Only target fields are sent; the server keeps every other column
      // (cooldown, overload settings, tempo) for rows it already had.
      const exercises = (detail.exercises || []).map(ex => {
        const bump = byExercise.get(ex.exercise_id);
        return {
          exercise_id: ex.exercise_id,
          order_index: ex.order_index,
          target_sets: bump ? bump.new_sets : ex.target_sets,
          target_reps_min: bump ? bump.new_reps_min : ex.target_reps_min,
          target_reps_max: bump ? bump.new_reps_max : ex.target_reps_max,
          target_weight: bump ? bump.new_weight : ex.target_weight,
          superset_group: ex.superset_group,
          notes: ex.notes,
        };
      });

      const res = await fetch(`${API_BASE}/routines/${routineId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ exercises }),
      });
      if (!res.ok) throw new Error('Update failed');

      setState('applied');
    } catch (err) {
      console.error('Failed to apply overload:', err);
      setState('error');
    }
  };

  const describe = (s) => {
    const to = s.mode === 'weight' ? `${s.new_weight} lbs`
      : s.mode === 'reps' ? `${formatRepRange(s.new_reps_min, s.new_reps_max)} reps`
      : `${s.new_sets} sets`;
    return `+${s.step} ${OVERLOAD_UNITS[s.mode]} → ${to}`;
  };

  return (
    <div className="aw-overload-card">
      <h4 className="aw-overload-title">🎯 Targets hit — ready to progress</h4>
      <p className="aw-overload-sub">Choose which exercises to bump for next session.</p>

      <ul className="aw-overload-list">
        {suggestions.map(s => (
          <li key={s.exercise_id}>
            <label className="aw-overload-item">
              <input
                type="checkbox"
                checked={accepted.has(s.exercise_id)}
                onChange={() => toggle(s.exercise_id)}
                disabled={state === 'saving' || state === 'applied'}
              />
              <span>
                <strong>{s.exercise_name}</strong> {describe(s)}
                <span className="aw-overload-source">
                  {s.source === 'program' ? ' · program default' : ''}
                  {s.week != null ? ` · week ${s.week}` : ''}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>

      {state === 'applied' ? (
        <p className="aw-overload-applied">✓ Routine targets updated.</p>
      ) : (
        <div className="aw-overload-actions">
          <button className="aw-overload-accept" onClick={apply} disabled={state === 'saving' || accepted.size === 0}>
            {state === 'saving' ? 'Applying…' : `Accept${accepted.size < suggestions.length ? ` (${accepted.size})` : ''}`}
          </button>
          <button className="aw-overload-dismiss" onClick={onDone}>Dismiss</button>
        </div>
      )}
      {state === 'error' && <p className="aw-overload-error">Could not update the routine. Try again.</p>}
    </div>
  );
}

// ── Last-session notes ─────────────────────────────────────────────────────

const NOTE_SCOPE_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'program', label: 'Program' },
  { value: 'non_program', label: 'Standalone' },
];

/**
 * Collapsible read-only view of the notes from the most recent prior workout
 * (cancelled ones included) that contained this exercise. Fetched lazily on first expand, and
 * again whenever the scope toggle changes.
 *
 * `scope` is a session-only override owned by WorkoutInProgress (seeded from
 * the user's saved preference); changing it here never saves the preference.
 * "Program" needs a program workout, so it's disabled otherwise.
 */
function PreviousNotesDropdown({ exerciseId, workoutId, programId, scope, onScopeChange }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestRef = useRef(null);

  // A different exercise invalidates whatever was fetched for the last one.
  useEffect(() => { setOpen(false); setData(null); setError(''); }, [exerciseId]);

  const effectiveScope = scope === 'program' && !programId ? 'all' : scope;

  const load = async (withScope) => {
    if (!exerciseId) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const tok = localStorage.getItem('ripfit_token');
      const params = new URLSearchParams({ exerciseId: String(exerciseId), scope: withScope });
      if (workoutId) params.set('workoutId', String(workoutId)); // never show this session as "previous"
      if (withScope === 'program' && programId) params.set('programId', String(programId));
      const res = await fetch(`${API_BASE}/workouts/previous-notes?${params}`, {
        headers: { Authorization: `Bearer ${tok}` },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('request failed');
      setData(await res.json());
      setLoading(false);
    } catch (err) {
      if (err.name === 'AbortError') return;
      setError('Could not load last session notes.');
      setLoading(false);
    }
  };

  // Re-fetch when the scope changes while the dropdown is open.
  useEffect(() => {
    if (open) load(effectiveScope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveScope]);

  useEffect(() => () => requestRef.current?.abort(), []);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && (!data || data.scope !== effectiveScope)) load(effectiveScope);
  };

  const pickScope = (value) => {
    onScopeChange(value);
    // Picking a scope while closed opens the dropdown and shows that scope.
    if (!open) {
      setOpen(true);
      load(value === 'program' && !programId ? 'all' : value);
    }
  };

  if (!exerciseId) return null;

  // Per-exercise notes only. Workout-level notes belong to the Workout Notes
  // modal ("Previous workout notes") and must not appear here.
  const hasNotes = !!data?.exercise_notes;

  // workout_date is a DATE. Take the YYYY-MM-DD part whatever shape arrives and
  // parse it as local midnight, so it can't drift a day or render Invalid Date.
  const lastDate = data?.workout_date
    ? new Date(`${String(data.workout_date).slice(0, 10)}T00:00:00`)
    : null;

  return (
    <div className="aw-prev-notes">
      <div className="aw-prev-notes-head">
        <button className="aw-prev-notes-toggle" onClick={toggle} aria-expanded={open}>
          <span>Last session notes</span>
          <span className="aw-prev-notes-caret">{open ? '▾' : '▸'}</span>
        </button>
        <div className="aw-scope-toggle" role="radiogroup" aria-label="Which workouts to draw notes from">
          {NOTE_SCOPE_OPTIONS.map(opt => {
            const disabled = opt.value === 'program' && !programId;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={effectiveScope === opt.value}
                className={effectiveScope === opt.value ? 'active' : ''}
                disabled={disabled}
                title={disabled ? 'Only for program workouts' : `Notes from ${opt.label.toLowerCase()} workouts`}
                onClick={() => pickScope(opt.value)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {open && (
        <div className="aw-prev-notes-body">
          {loading && <p className="aw-prev-notes-empty">Loading…</p>}
          {!loading && error && <p className="aw-prev-notes-empty">{error}</p>}
          {!loading && !error && !hasNotes && (
            <p className="aw-prev-notes-empty">No notes from a previous session.</p>
          )}
          {!loading && !error && hasNotes && (
            <>
              {lastDate && !Number.isNaN(lastDate.getTime()) && (
                <p className="aw-prev-notes-date">
                  {lastDate.toLocaleDateString()}
                  {data.workout_title ? ` — ${data.workout_title}` : ''}
                  {data.status && data.status !== 'completed' && (
                    <span className="aw-prev-notes-unfinished" title="From a workout that wasn't finished">Unfinished</span>
                  )}
                </p>
              )}
              <pre>{data.exercise_notes}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Elapsed clock that doubles as the pause/resume control (Feature 3). */
function WorkoutClockButton({ showTime, isPaused, elapsedStr, onToggle }) {
  return (
    <button
      type="button"
      className={`aw-clock-btn ${isPaused ? 'paused' : ''}`}
      onClick={onToggle}
      title={isPaused ? 'Click to resume' : 'Click to pause'}
      aria-label={isPaused ? `Workout paused at ${elapsedStr}. Resume` : `Elapsed ${elapsedStr}. Pause`}
      aria-pressed={isPaused}
    >
      {isPaused && <span aria-hidden="true">⏸ </span>}
      {showTime ? elapsedStr : (isPaused ? 'Resume' : 'Pause')}
    </button>
  );
}

/**
 * Phase 3-1 fix: one of the two trend squares under the set-entry fields
 * (Steve's mockup design). Shows a sparkline of the per-session best value
 * (max weight or max reps across the last up-to-8 completed sessions) plus
 * the latest value. Tapping copies the latest value into the set fields —
 * the old tap-to-copy chips folded into the squares.
 */
function TrendSquare({ label, unit, sessions, field, onCopy, testId }) {
  // One point per session: the session's best (max) value for this field.
  const points = sessions
    .map(s => {
      const vals = (s.sets || []).map(x => parseFloat(x[field])).filter(v => Number.isFinite(v) && v > 0);
      return vals.length ? Math.max(...vals) : null;
    })
    .filter(v => v != null);
  const latest = points.length ? points[points.length - 1] : null;

  // Simple polyline sparkline scaled into a 72x28 box.
  let spark = null;
  if (points.length > 1) {
    const min = Math.min(...points);
    const max = Math.max(...points);
    const span = max - min || 1;
    const pts = points.map((v, i) => {
      const x = (i / (points.length - 1)) * 68 + 2;
      const y = 26 - ((v - min) / span) * 24;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    spark = (
      <svg className="trend-spark" width="72" height="28" viewBox="0 0 72 28" aria-hidden="true">
        <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  return (
    <button type="button" className="trend-square" data-testid={testId}
      onClick={() => latest != null && onCopy(latest)}
      title={latest != null ? `Tap to copy ${latest}${unit ? ` ${unit}` : ''}` : 'No history yet'}
      disabled={latest == null}>
      <span className="trend-square-label">{label}</span>
      <span className="trend-square-value">
        {latest != null ? `${latest}${unit ? ` ${unit}` : ''}` : '—'}
      </span>
      {spark}
    </button>
  );
}

function WorkoutInProgress({ workout, setActiveWorkout, onLogSet, onFinish, onCancel, showNavClock, setShowNavClock }) {
  const { workoutClosedElsewhere } = useActiveWorkoutControls();
  const [currentExerciseIdx, setCurrentExerciseIdx] = useState(0);
  const [setForm, setSetForm] = useState({ reps: '', weight: '', rpe: '' });
  // Phase 3-1: set-type chips on the Log Set card (normal / warmup / drop)
  // and the drop-set quick-add's in-flight flag.
  const [setType, setSetType] = useState('normal');
  const [dropSaving, setDropSaving] = useState(false);
  // Phase 3-1 fix: drop-set config. `dropOverride` holds mid-workout tweaks
  // (manual or from a template); it falls back to the user's default prefs.
  // `exerciseHistory` feeds the trend squares under the set fields.
  const [dropOverride, setDropOverride] = useState(null);
  const [dropTemplates, setDropTemplates] = useState([]);
  const [exerciseHistory, setExerciseHistory] = useState([]);
  const [showAddExercise, setShowAddExercise] = useState(false);
  const [showChangeExercise, setShowChangeExercise] = useState(false);
  const [showToast, setShowToast] = useState(false);
  const [showAllExercises, setShowAllExercises] = useState(false);
  const [noteInput, setNoteInput] = useState('');
  const [editingNotes, setEditingNotes] = useState(false);
  const [editNotesText, setEditNotesText] = useState('');
  // Seeded from the server so a restored workout shows its saved notes.
  const [workoutNotes, setWorkoutNotes] = useState(() => workout.workout.overall_notes || '');
  const [showHeaderClockSettings, setShowHeaderClockSettings] = useState(false);
  const [showHeaderClock, setShowHeaderClock] = useState(true); // toggle: elapsed clock in header

  // Tick once per second purely to force a re-render so the elapsed
  // clock display stays live. The actual elapsed time is always derived
  // from workout.workout.start_time / paused_at, never from this tick.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClockTick(t => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const isPaused = !!workout.workout.paused_at;

  const getElapsedSeconds = () => {
    const pausedSeconds = workout.workout.total_paused_seconds || 0;
    const currentPauseSeconds = workout.workout.paused_at
      ? Math.floor((Date.now() - new Date(workout.workout.paused_at).getTime()) / 1000)
      : 0;
    const rawElapsed = Math.floor((Date.now() - new Date(workout.workout.start_time).getTime()) / 1000);
    return Math.max(0, rawElapsed - pausedSeconds - currentPauseSeconds);
  };

  // Pause lives on the server (Phase 0A-2), so a restored or second-device
  // workout shows the right elapsed time. The clock switches at once; the
  // server's paused_at / total_paused_seconds then replace the local guess.
  const togglePause = async () => {
    const workoutId = workout.workout.id;
    const before = { paused_at: workout.workout.paused_at, total_paused_seconds: workout.workout.total_paused_seconds };
    const applyPause = (fields) => setActiveWorkout(prev => (
      prev?.workout?.id === workoutId ? { ...prev, workout: { ...prev.workout, ...fields } } : prev
    ));
    if (isPaused) {
      const pauseDurationSeconds = Math.floor((Date.now() - new Date(workout.workout.paused_at).getTime()) / 1000);
      applyPause({ paused_at: null, total_paused_seconds: (workout.workout.total_paused_seconds || 0) + pauseDurationSeconds });
    } else {
      applyPause({ paused_at: new Date().toISOString() });
    }
    try {
      const res = await fetch(`${API_BASE}/workouts/${workoutId}/${isPaused ? 'resume' : 'pause'}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not update the pause.');
      applyPause({ paused_at: data.paused_at, total_paused_seconds: data.total_paused_seconds });
    } catch (err) {
      applyPause(before);
      alert(err.message && !err.message.startsWith('Failed to fetch')
        ? err.message
        : 'Could not update the pause. Check your connection and try again.');
    }
  };

  const elapsedSeconds = getElapsedSeconds();
  const elapsedH = Math.floor(elapsedSeconds / 3600);
  const elapsedM = Math.floor((elapsedSeconds % 3600) / 60);
  const elapsedS = elapsedSeconds % 60;
  const elapsedStr = elapsedH > 0
    ? `${elapsedH}:${String(elapsedM).padStart(2, '0')}:${String(elapsedS).padStart(2, '0')}`
    : `${elapsedM}:${String(elapsedS).padStart(2, '0')}`;


  // TEMP DEBUG - remove once start_time field is confirmed
  window.__ripfitDebug = workout.workout;
  const [showWorkoutNotes, setShowWorkoutNotes] = useState(false);
  const [workoutNotesSaved, setWorkoutNotesSaved] = useState(true);
  const [showFinishConfirm, setShowFinishConfirm] = useState(false);
  const [showSaveToRoutinePrompt, setShowSaveToRoutinePrompt] = useState(false);
  const [adHocChoices, setAdHocChoices] = useState({}); // { [workout_exercise_id]: true/false }
  const [savingToRoutine, setSavingToRoutine] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  // Rating captured in finish modal so it saves with the workout, not after
  const [pendingRating, setPendingRating] = useState(null);
  const [ratingPrefs, setRatingPrefs] = useState({ label: 'Effort & Vibes', scale: 5, display: 'slider' });
  // Cardio segments keyed by workout_exercise_id — persists across exercise
  // navigation. Seeded from (and, after a refocus refetch, replaced by) the
  // server's segments on each exercise.
  const segmentsFromExercises = (list) => Object.fromEntries(
    (list || []).filter(ex => Array.isArray(ex.cardio_segments)).map(ex => [ex.id, ex.cardio_segments])
  );
  const [cardioSegmentsByExercise, setCardioSegmentsByExercise] = useState(() => segmentsFromExercises(workout.exercises));
  useEffect(() => {
    if (!workout.synced_at) return;
    setCardioSegmentsByExercise(prev => ({ ...prev, ...segmentsFromExercises(workout.exercises) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workout.synced_at]);

  // ── Note autosave and flush (Phase 0A-2) ──
  const autosave = useAutosave();
  const workoutNotesUrl = `${API_BASE}/workouts/${workout.workout.id}/notes`;
  const exerciseNotesUrl = (exId) => `${API_BASE}/workouts/${workout.workout.id}/exercises/${exId}/notes`;

  const changeWorkoutNotes = (value) => {
    setWorkoutNotes(value);
    setWorkoutNotesSaved(false);
    autosave.schedule('workout-notes', workoutNotesUrl, { overall_notes: value }, () => setWorkoutNotesSaved(true));
  };

  // Latest values for the flush handlers, which run outside React's render.
  const flushStateRef = useRef({});
  // User's cooldown override for the current exercise. Owned here rather than in
  // WorkoutTimerBar so the rest timer started by handleLogSet actually uses it.
  const [cooldownOverride, setCooldownOverride] = useState(null);

  useEffect(() => {
    const tok = localStorage.getItem('ripfit_token');
    const controller = new AbortController();
    fetch(`${API_BASE}/users/me`, { headers: { Authorization: `Bearer ${tok}` }, signal: controller.signal })
      .then(r => r.json())
      .then(data => { if (data.workout_rating_prefs) setRatingPrefs(data.workout_rating_prefs); })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const exercises = workout.exercises;
  const currentExercise = exercises[currentExerciseIdx] || {};

  // Only a change of exercise clears the override. Logging a set replaces the
  // exercise object in activeWorkout but keeps its id, so the override survives.
  useEffect(() => { setCooldownOverride(null); }, [currentExercise.id]);

  flushStateRef.current = {
    draft: noteInput,
    exId: currentExercise.id,
    // While the full-notes editor is open its text is the newest version.
    notes: editingNotes ? editNotesText : (currentExercise.exercise_notes || ''),
  };

  /**
   * A note typed in "Add a note..." but not added yet is saved as a General
   * line when the page is hidden, unloaded or left, so switching apps or
   * refreshing can't lose it. While the page stays open it is left alone (so
   * Log Set can still tag it with the set number).
   */
  const commitDraftNote = (keepalive) => {
    const { draft, exId, notes } = flushStateRef.current;
    const text = (draft || '').trim();
    if (!text || !exId) return;
    const line = `General: ${text}`;
    const next = notes ? `${notes}\n${line}` : line;
    flushStateRef.current = { ...flushStateRef.current, draft: '', notes: next };
    // Same key as the full-notes editor: one write carrying the newest text.
    autosave.schedule(`exercise-notes:${exId}`, exerciseNotesUrl(exId), { notes: next });
    autosave.flush(`exercise-notes:${exId}`, keepalive);
    setActiveWorkout(prev => (prev ? {
      ...prev,
      exercises: prev.exercises.map(ex => (ex.id === exId ? { ...ex, exercise_notes: next } : ex)),
    } : prev));
    return true;
  };

  useEffect(() => {
    const onHide = () => {
      if (commitDraftNote(true)) setNoteInput('');
      autosave.flushAll(true);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onHide();
      else autosave.flushAll(false); // retry anything a hidden-page flush couldn't send
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      // Leaving the workout view (another tab, finish, cancel) sends what's left.
      commitDraftNote(false);
      autosave.flushAll(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Exercise order (Phase 0A-2): saved so a restored workout keeps it.
  const saveExerciseOrder = (list) => {
    autosave.schedule(
      'exercise-order',
      `${API_BASE}/workouts/${workout.workout.id}/exercises/order`,
      { order: list.map(ex => ex.id).filter(id => Number.isInteger(id)) },
    );
  };

  // Helper function to format notes based on user preference
  const formatNotesForDisplay = (notes, isPrevious = false) => {
    if (!notes) return '';
    // Previous notes always show set tags
    const showSetTags = isPrevious || localStorage.getItem('showSetTags') !== 'false';
    
    return notes.split('\n').map(line => {
      // Handle general notes (no set tag)
      const generalMatch = line.match(/^General: (.+)$/);
      if (generalMatch) {
        return generalMatch[1];
      }
      
      // Handle set-tagged notes
      const setMatch = line.match(/^Set (\d+): (.+)$/);
      if (setMatch) {
        if (showSetTags) {
          return `${setMatch[2]} [Set ${setMatch[1]}]`;
        } else {
          return setMatch[2];
        }
      }
      return line;
    }).join('\n');
  };

  // Set edit text when opening editor
  useEffect(() => {
    if (editingNotes && currentExercise.id) {
      setEditNotesText(currentExercise.exercise_notes || '');
    }
  }, [editingNotes]);

  const moveExercise = (fromIdx, toIdx) => {
    if (toIdx < 0 || toIdx >= exercises.length) return;

    const spliced = [...exercises];
    const [moved] = spliced.splice(fromIdx, 1);
    spliced.splice(toIdx, 0, moved);
    // order_index follows the new order (the finish summary sorts by it).
    const reordered = spliced.map((ex, i) => ({ ...ex, order_index: i + 1 }));

    setActiveWorkout({ ...workout, exercises: reordered });
    saveExerciseOrder(reordered);

    // Update current index if needed
    if (currentExerciseIdx === fromIdx) {
      setCurrentExerciseIdx(toIdx);
    } else if (fromIdx < currentExerciseIdx && toIdx >= currentExerciseIdx) {
      setCurrentExerciseIdx(currentExerciseIdx - 1);
    } else if (fromIdx > currentExerciseIdx && toIdx <= currentExerciseIdx) {
      setCurrentExerciseIdx(currentExerciseIdx + 1);
    }
  };

  // Phase 3-3: drag sensors, same convention as ProgramBuilder — mouse drags
  // activate after 5px, touch after a 300ms hold (a quick tap still selects).
  const reorderSensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 8 } }),
  );
  const loggedSets = currentExercise.logged_sets || [];
  // Phase 3-1: previous-session sets as ghost placeholders on the Log Set
  // card — the set at this session's index, falling back to the last one.
  const prevSetsForGhost = currentExercise.last_performance?.sets_completed || [];
  const ghostSet = prevSetsForGhost[loggedSets.length] || prevSetsForGhost[prevSetsForGhost.length - 1] || null;
  const targetSets = currentExercise.template?.target_sets || 3;

  useEffect(() => {
    // Don't run if there's no real exercise yet (Free Lift empty state)
    if (!currentExercise.id) return;

    // Pre-fill from last set, or from template if first set.
    // Weight is intentionally left blank when no target is set — forces user
    // to enter it rather than silently logging 0 lbs.
    const defaultWeight = loggedSets.length > 0
      ? loggedSets[loggedSets.length - 1].weight_used
      : (currentExercise.template?.target_weight ?? '');

    const defaultReps = loggedSets.length > 0
      ? loggedSets[loggedSets.length - 1].reps_completed
      : currentExercise.template?.target_reps_max || currentExercise.template?.target_reps_min || '';

    setSetForm({ reps: defaultReps, weight: defaultWeight, rpe: '' });
  }, [currentExerciseIdx, loggedSets.length, currentExercise.id]);

  const handleChangeExercise = async (newExercise, reason, targets) => {
    const token = localStorage.getItem('ripfit_token');
    const oldExercise = currentExercise;
    
    const oldNotes = oldExercise.exercise_notes ? `\nPrevious notes (${oldExercise.exercise_name}): ${oldExercise.exercise_notes}` : '';
    const substitutionNote = reason
      ? `Substituted for ${oldExercise.exercise_name}. Reason: ${reason}${oldNotes}`
      : `Substituted for ${oldExercise.exercise_name}${oldNotes}`;
    const targetWeight = targets.weight && !['BW', '0', '-'].includes(targets.weight.toString().toUpperCase())
      ? parseFloat(targets.weight)
      : null;

    try {
      // Delete old exercise from workout
      await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${oldExercise.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      
      // Add new exercise at same position
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          exercise_id: newExercise.id,
          order_index: currentExerciseIdx + 1,
          target_sets: targets.sets ? parseInt(targets.sets) : null,
          target_reps_min: targets.reps ? parseInt(targets.reps) : null,
          target_reps_max: targets.reps ? parseInt(targets.reps) : null,
          target_weight: targetWeight,
        })
      });
      if (!res.ok) throw new Error(`add exercise failed (${res.status})`);
      const data = await res.json();

      // The substitution note goes to the server through the normal note
      // endpoint, so it is still there after a reload or resume (Phase 0B-1).
      await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${data.id}/notes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ notes: substitutionNote }),
      }).catch(err => console.error('Failed to save substitution note:', err));

      const updatedExercises = [...exercises];
      updatedExercises[currentExerciseIdx] = {
        ...data,
        exercise_name: newExercise.name,
        category: newExercise.category,
        equipment_type: newExercise.equipment_type,
        exercise_notes: substitutionNote,
        logged_sets: [],
        template: {
          target_sets: targets.sets ? parseInt(targets.sets) : null,
          target_reps_min: targets.reps ? parseInt(targets.reps) : null,
          target_reps_max: targets.reps ? parseInt(targets.reps) : null,
          target_weight: targetWeight,
        }
      };
      
      setActiveWorkout({ ...workout, exercises: updatedExercises });
      setShowChangeExercise(false);
      setShowToast(true);
      setTimeout(() => setShowToast(false), 3000);
    } catch (err) {
      console.error('Failed to change exercise:', err);
    }
  };

  const adHocExercises = exercises.filter(ex => ex.is_ad_hoc);

  // Called when user clicks Finish — if there were ad-hoc additions, show the
  // routine-save prompt first instead of finishing immediately.
  const handleFinishClick = () => {
    setShowFinishConfirm(false);
    if (adHocExercises.length > 0) {
      const defaults = {};
      adHocExercises.forEach(ex => { defaults[ex.id] = false; });
      setAdHocChoices(defaults);
      setShowSaveToRoutinePrompt(true);
    } else {
      onFinish(workoutNotes, pendingRating, ratingPrefs, cardioSegmentsByExercise);
    }
  };

  const finalizeFinish = async () => {
    const toSave = adHocExercises.filter(ex => adHocChoices[ex.id]);

    if (toSave.length > 0 && workout.workout.routine_id) {
      setSavingToRoutine(true);
      try {
        const token = localStorage.getItem('ripfit_token');
        const detailRes = await fetch(`${API_BASE}/routines/${workout.workout.routine_id}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const detail = await detailRes.json();
        const existingExercises = (detail.exercises || []).map(ex => ({
          exercise_id: ex.exercise_id,
          order_index: ex.order_index,
          target_sets: ex.target_sets,
          target_reps_min: ex.target_reps_min,
          target_reps_max: ex.target_reps_max,
          target_weight: ex.target_weight,
          superset_group: ex.superset_group,
          notes: ex.notes
        }));
        let nextIndex = existingExercises.length + 1;
        const newOnes = toSave.map(ex => ({
          exercise_id: ex.exercise_id,
          order_index: nextIndex++,
          target_sets: ex.template?.target_sets || null,
          target_reps_min: ex.template?.target_reps_min || null,
          target_reps_max: ex.template?.target_reps_max || null,
          target_weight: ex.template?.target_weight || null
        }));

        await fetch(`${API_BASE}/routines/${workout.workout.routine_id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ exercises: [...existingExercises, ...newOnes] })
        });
      } catch (err) {
        console.error('Failed to save ad-hoc exercises to routine:', err);
      }
      setSavingToRoutine(false);
    }

    setShowSaveToRoutinePrompt(false);
    onFinish(workoutNotes, pendingRating, ratingPrefs, cardioSegmentsByExercise);
  };

  const handleAddExercise = async (exercise, targets) => {
    const tok = localStorage.getItem('ripfit_token');
    try {
      const isCardio = exercise.category === 'Cardio';
      // "M:SS" or whole minutes (Phase 0B-2: the box now fills in the colon
      // as digits are typed, so "130" is 1:30; before, the seconds were dropped).
      const goalDurationSecs = (() => {
        if (!targets.duration) return null;
        const str = String(targets.duration);
        if (str.includes(':')) {
          const [m, sec] = str.split(':').map(Number);
          return Math.round((m || 0) * 60 + (sec || 0)) || null;
        }
        return Math.round((parseFloat(str) || 0) * 60) || null;
      })();
      const goalPaceVal = targets.pace ? parsePaceString(targets.pace) : null;

      const addBody = {
        exercise_id: exercise.id,
        order_index: exercises.length + 1,
        ...(isCardio ? {
          goal_duration_seconds: goalDurationSecs,
          goal_distance: targets.distance ? parseFloat(targets.distance) : null,
          goal_distance_unit: 'mi',
          goal_pace: goalPaceVal,
          goal_pace_unit: 'min/mile',
          goal_laps: targets.laps ? parseInt(targets.laps) : null,
          goal_lap_distance: targets.lapDistance ? parseFloat(targets.lapDistance) : null,
        } : {
          target_sets: targets.sets ? parseInt(targets.sets) : null,
          target_reps_min: targets.reps ? parseInt(targets.reps) : null,
          target_reps_max: targets.reps ? parseInt(targets.reps) : null,
          target_weight: targets.weight && !['BW', '0', '-'].includes(targets.weight.toString().toUpperCase())
            ? parseFloat(targets.weight) : null,
        })
      };

      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify(addBody)
      });
      const data = await res.json();

      setActiveWorkout({
        ...workout,
        exercises: [...exercises, {
          ...data,
          exercise_name: exercise.name,
          category: exercise.category,
          subcategory: exercise.subcategory || null,
          equipment_type: exercise.equipment_type,
          logged_sets: [],
          is_ad_hoc: true,
          template: isCardio ? {
            goal_duration_seconds: goalDurationSecs,
            goal_distance: targets.distance ? parseFloat(targets.distance) : null,
            goal_distance_unit: 'mi',
            goal_pace: goalPaceVal,
            goal_pace_unit: 'min/mile',
            goal_laps: targets.laps ? parseInt(targets.laps) : null,
            goal_lap_distance: targets.lapDistance ? parseFloat(targets.lapDistance) : null,
          } : {
            target_sets: targets.sets ? parseInt(targets.sets) : null,
            target_reps_min: targets.reps ? parseInt(targets.reps) : null,
            target_reps_max: targets.reps ? parseInt(targets.reps) : null,
            target_weight: targets.weight && !['BW', '0', '-'].includes(targets.weight.toString().toUpperCase())
              ? parseFloat(targets.weight) : null,
          }
        }]
      });

      // Update workout type dynamically (e.g. cardio session gets strength exercise added → mixed)
      fetch(`${API_BASE}/workouts/${workout.workout.id}/type`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      }).catch(() => {});
      
      setShowAddExercise(false);
      setShowToast(true);
      setTimeout(() => setShowToast(false), 3000);
    } catch (err) {
      console.error('Failed to add exercise:', err);
    }
  };

  const handleLogSet = async () => {
    if (!setForm.reps) {
      alert('Enter reps');
      return;
    }

    // Handle bodyweight indicators
    let weightValue = setForm.weight;
    if (!weightValue || ['BW', '0', '-'].includes(weightValue.toString().toUpperCase())) {
      weightValue = 0;
    }

    const setNumber = loggedSets.length + 1;
    const token = localStorage.getItem('ripfit_token');

    // Auto-save note if there's text in input (before logging set)
    let notesUpdated = false;
    let updatedNotesText = currentExercise.exercise_notes || '';
    if (noteInput.trim()) {
      try {
        const noteWithSet = `Set ${setNumber}: ${noteInput.trim()}`;
        updatedNotesText = updatedNotesText
          ? `${updatedNotesText}\n${noteWithSet}`
          : noteWithSet;

        await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${currentExercise.id}/notes`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ notes: updatedNotesText })
        });
        notesUpdated = true;
        setNoteInput('');
      } catch (err) {
        console.error('Failed to save note:', err);
      }
    }

    // Log set to backend
    try {
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/sets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          workout_exercise_id: currentExercise.id,
          set_number: setNumber,
          reps_completed: parseInt(setForm.reps),
          weight_used: parseFloat(weightValue),
          rpe: setForm.rpe ? parseInt(setForm.rpe) : null,
          // Phase 3-1: the chip selected on the Log Set card.
          set_type: setType
        })
      });

      // Cancelled or finished on another device: nothing more can go in.
      if (res.status === 409) { workoutClosedElsewhere(); return; }
      if (res.ok) {
        // id kept so the set can be corrected in place (Patch 001).
        const saved = await res.json().catch(() => ({}));
        // Single state update with both set and notes
        const updated = [...exercises];
        if (!updated[currentExerciseIdx].logged_sets) {
          updated[currentExerciseIdx].logged_sets = [];
        }
        updated[currentExerciseIdx].logged_sets.push({
          id: saved.id,
          // The server numbers sets (two devices can't both make "Set 2").
          set_number: saved.set_number ?? setNumber,
          reps_completed: parseInt(setForm.reps),
          weight_used: parseFloat(weightValue),
          rpe: setForm.rpe ? parseInt(setForm.rpe) : null,
          set_type: setType
        });
        if (notesUpdated) {
          updated[currentExerciseIdx].exercise_notes = updatedNotesText;
        }
        setActiveWorkout({ ...workout, exercises: updated });
        setSetType('normal'); // chips reset after each logged set
      } else {
        console.error('Failed to log set:', await res.text());
        alert('Failed to log set');
        return;
      }
    } catch (err) {
      console.error('Failed to log set:', err);
      alert('Failed to log set');
      return;
    }

    // Supersets: log A → B (→ C) → rest. Rest only after the last exercise of
    // the round; until then go straight to the next member with sets left.
    const flow = supersetMembers.length >= 2 ? nextInSuperset(setNumber) : null;

    // Start rest timer - timestamp-based so it survives navigation/unmount.
    // The user's override wins; otherwise the routine's cooldown_seconds, then
    // the exercise's rest_timer_seconds, then the user's global default
    // (Phase 3-1, users.rest_default_seconds), then 60s.
    // In a superset that is the last exercise of the round (the one just logged).
    const restEnabled = currentExercise.rest_timer_enabled !== false; // default true
    const restDuration = cooldownOverride ?? baseCooldownFor(currentExercise, prefs.rest_default_seconds);

    if (flow) {
      if (flow.rest && restEnabled) {
        setActiveWorkout(prev => ({
          ...prev,
          workout: { ...prev.workout, rest_ends_at: new Date(Date.now() + restDuration * 1000).toISOString() }
        }));
      }
      if (flow.nextIdx !== currentExerciseIdx) {
        setTimeout(() => goToExerciseIdx(flow.nextIdx), flow.rest ? 750 : 400);
      } else {
        setSetForm({ ...setForm, reps: '', rpe: '' });
      }
      return;
    }

    if (restEnabled) {
      setActiveWorkout(prev => ({
        ...prev,
        workout: { ...prev.workout, rest_ends_at: new Date(Date.now() + restDuration * 1000).toISOString() }
      }));
    }

    // Auto-progress if target sets reached (with brief delay)
    // setNumber = loggedSets.length + 1 = the set we just logged
    const target = currentExercise.template?.target_sets;
    if (target && setNumber >= target && currentExerciseIdx < exercises.length - 1) {
      setTimeout(() => autoNextExercise(), 750);
    } else {
      setSetForm({ ...setForm, reps: '', rpe: '' });
    }
  };

  // ── Drop-set quick-add (Phase 3-1) ──
  // The most recent set with a known weight: this session's last logged set
  // with weight > 0, else the previous session's last such set. Drives the
  // "+3 drop sets −20%" button on the Log Set card.
  const dropParentSet = (() => {
    const logged = currentExercise.logged_sets || [];
    for (let i = logged.length - 1; i >= 0; i--) {
      const w = parseFloat(logged[i].weight_used);
      if (w > 0) return { weight: w, reps: logged[i].reps_completed };
    }
    const prev = currentExercise.last_performance?.sets_completed || [];
    for (let i = prev.length - 1; i >= 0; i--) {
      const w = parseFloat(prev[i].weight);
      if (w > 0) return { weight: w, reps: prev[i].reps };
    }
    return null;
  })();

  // One tap logs three drop sets at 80% of the parent weight with the
  // parent's reps, each as set_type='drop'. Uses the existing log-set
  // endpoint three times; the server numbers each set.
  // Phase 3-1 fix: drop sets follow the user's configured count and reduction
  // (prefs, possibly overridden mid-workout), not a hardcoded 3 at 80%.
  const handleDropSets = async () => {
    if (!dropParentSet || dropSaving) return;
    const count = dropOverride?.count ?? prefs.drop_set_default_count;
    const reduction = dropOverride?.reduction ?? prefs.drop_set_default_reduction;
    const dropWeight = Math.round(dropParentSet.weight * (1 - reduction / 100) * 10) / 10;
    const token = localStorage.getItem('ripfit_token');
    setDropSaving(true);
    try {
      const savedSets = [];
      for (let i = 0; i < count; i++) {
        const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/sets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({
            workout_exercise_id: currentExercise.id,
            reps_completed: dropParentSet.reps,
            weight_used: dropWeight,
            set_type: 'drop'
          })
        });
        if (res.status === 409) { workoutClosedElsewhere(); return; }
        if (!res.ok) { alert('Failed to log drop sets'); return; }
        const saved = await res.json().catch(() => ({}));
        savedSets.push({
          id: saved.id,
          set_number: saved.set_number,
          reps_completed: dropParentSet.reps,
          weight_used: dropWeight,
          rpe: null,
          set_type: 'drop'
        });
      }
      const updated = [...exercises];
      if (!updated[currentExerciseIdx].logged_sets) updated[currentExerciseIdx].logged_sets = [];
      updated[currentExerciseIdx].logged_sets.push(...savedSets);
      setActiveWorkout({ ...workout, exercises: updated });
    } finally {
      setDropSaving(false);
    }
  };

  // ── Supersets (Patch 001) ──
  // Members share template.superset_group; workout order is the round order.
  const supersetGroup = currentExercise.template?.superset_group ?? null;
  const supersetMembers = supersetGroup == null ? [] : exercises
    .map((ex, idx) => ({ ex, idx }))
    .filter(({ ex }) => ex.template?.superset_group === supersetGroup);

  /**
   * Where to go after logging set `setNumber` of the current exercise:
   * the next member (later in order) with sets left — no rest — or, at the
   * end of the round, rest and return to the first member with sets left.
   * Once every member is done, move to the exercise after the group.
   */
  const nextInSuperset = (setNumber) => {
    const remaining = ({ ex, idx }) => {
      const done = idx === currentExerciseIdx ? setNumber : (ex.logged_sets?.length || 0);
      return done < (parseInt(ex.template?.target_sets, 10) || 3);
    };
    const later = supersetMembers.find(m => m.idx > currentExerciseIdx && remaining(m));
    if (later) return { rest: false, nextIdx: later.idx };
    const first = supersetMembers.find(remaining);
    if (first) return { rest: true, nextIdx: first.idx };
    const lastIdx = Math.max(...supersetMembers.map(m => m.idx));
    return { rest: true, nextIdx: lastIdx < exercises.length - 1 ? lastIdx + 1 : currentExerciseIdx };
  };

  const goToExerciseIdx = (idx) => {
    setNoteInput('');
    setEditingNotes(false);
    setEditingSet(null);
    setCurrentExerciseIdx(idx);
  };

  // ── In-workout set correction (Patch 001) ──
  // One logged row at a time: { key, reps, weight, rpe, saving, error }.
  const [editingSet, setEditingSet] = useState(null);

  const startEditSet = (set, idx) => {
    if (!set.id) return;   // not saved yet / unknown id
    setEditingSet({
      key: idx,
      reps: String(set.reps_completed ?? ''),
      weight: String(set.weight_used ?? ''),
      rpe: set.rpe == null ? '' : String(set.rpe),
      saving: false,
      error: '',
    });
  };

  const saveEditSet = async (set, idx) => {
    const reps = parseInt(editingSet.reps, 10);
    const weightRaw = String(editingSet.weight).trim().toUpperCase();
    const weight = ['', 'BW', '-'].includes(weightRaw) ? 0 : parseFloat(weightRaw);
    const rpe = String(editingSet.rpe).trim() === '' ? null : parseInt(editingSet.rpe, 10);
    if (!Number.isInteger(reps) || reps < 0) { setEditingSet(e => ({ ...e, error: 'Reps must be a whole number' })); return; }
    if (!Number.isFinite(weight) || weight < 0) { setEditingSet(e => ({ ...e, error: 'Weight must be 0 or more' })); return; }
    if (rpe !== null && (!Number.isInteger(rpe) || rpe < 1 || rpe > 11)) { setEditingSet(e => ({ ...e, error: 'RPE must be 1–11' })); return; }

    setEditingSet(e => ({ ...e, saving: true, error: '' }));
    try {
      const res = await fetch(`${API_BASE}/workouts/sets/${set.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
        body: JSON.stringify({ reps, weight, rpe }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Save failed');
      const saved = await res.json();
      const exId = currentExercise.id;
      setActiveWorkout(prev => ({
        ...prev,
        exercises: prev.exercises.map(ex => ex.id === exId
          ? {
              ...ex,
              logged_sets: (ex.logged_sets || []).map((st, i) => i === idx
                ? { ...st, reps_completed: saved.reps_completed, weight_used: parseFloat(saved.weight_used), rpe: saved.rpe }
                : st),
            }
          : ex),
      }));
      setEditingSet(null);
    } catch (err) {
      setEditingSet(e => (e ? { ...e, saving: false, error: err.message } : e));
    }
  };

  useEffect(() => { setEditingSet(null); }, [currentExercise.id]);

  // Tapping anywhere outside the row being corrected cancels the edit.
  const editingSetRef = useRef(null);
  const isEditingSet = !!editingSet;
  useEffect(() => {
    if (!isEditingSet) return;
    const onPointerDown = (e) => {
      if (editingSetRef.current && !editingSetRef.current.contains(e.target)) setEditingSet(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [isEditingSet]);

  const skipRest = () => {
    setActiveWorkout(prev => ({
      ...prev,
      workout: { ...prev.workout, rest_ends_at: null }
    }));
  };

  // Derive remaining rest seconds from the persisted timestamp.
  // Recomputed every render tick - survives unmount/remount since the
  // timestamp lives in lifted App.jsx state, not local component state.
  const restEndsAt = workout.workout.rest_ends_at;
  const restSeconds = restEndsAt
    ? Math.max(0, Math.ceil((new Date(restEndsAt).getTime() - Date.now()) / 1000))
    : 0;
  const isResting = restEndsAt && restSeconds > 0;

  // Clear the timestamp once it naturally hits 0 (avoids stale "resting" class)
  useEffect(() => {
    if (restEndsAt && restSeconds === 0) {
      if (navigator.vibrate) navigator.vibrate(200);
      setActiveWorkout(prev => ({
        ...prev,
        workout: { ...prev.workout, rest_ends_at: null }
      }));
    }
  }, [restSeconds, restEndsAt]);

  // Auto-progress version - no unsaved warning prompts
  const autoNextExercise = () => {
    setNoteInput('');
    setEditingNotes(false);
    setCurrentExerciseIdx(prev => {
      if (prev < exercises.length - 1) {
        return prev + 1;
      }
      return prev;
    });
    setSetForm({ reps: '', weight: '', rpe: '' });
  };

  const nextExercise = () => {
    if (editingNotes) {
      if (!confirm('You have unsaved note edits. Discard changes?')) return;
      setEditingNotes(false);
    }
    if (noteInput.trim()) {
      if (!confirm('You have an unsaved note. Discard it?')) return;
      setNoteInput('');
    }
    if (currentExerciseIdx < exercises.length - 1) {
      setCurrentExerciseIdx(currentExerciseIdx + 1);
      setSetForm({ reps: '', weight: '', rpe: '' });
    }
  };

  const prevExercise = () => {
    if (editingNotes) {
      if (!confirm('You have unsaved note edits. Discard changes?')) return;
      setEditingNotes(false);
    }
    if (noteInput.trim()) {
      if (!confirm('You have an unsaved note. Discard it?')) return;
      setNoteInput('');
    }
    if (currentExerciseIdx > 0) {
      setCurrentExerciseIdx(currentExerciseIdx - 1);
    }
  };


  // ── Timers, timer blocks and tempo ──────────────────────────────────────
  const { prefs } = useUserPrefs();
  // Phase 3-1 fix: per-exercise history for the trend squares, and the
  // user's drop-set templates. Both load once per current exercise.
  useEffect(() => {
    const token = localStorage.getItem('ripfit_token');
    const exId = currentExercise?.exercise_id;
    if (!exId) return;
    let cancelled = false;
    fetch(`${API_BASE}/workouts/exercises/${exId}/history`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => (r.ok ? r.json() : { sessions: [] }))
      .then(d => { if (!cancelled) setExerciseHistory(d.sessions || []); })
      .catch(() => { if (!cancelled) setExerciseHistory([]); });
    return () => { cancelled = true; };
  }, [currentExercise?.exercise_id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const token = localStorage.getItem('ripfit_token');
    let cancelled = false;
    fetch(`${API_BASE}/users/me/drop-set-templates`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => (r.ok ? r.json() : { templates: [] }))
      .then(d => { if (!cancelled) setDropTemplates(d.templates || []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Phase 3-1 fix: the effective drop-set config — a mid-workout override
  // (manual edit or template chip) wins over the user's default prefs.
  const dropCount = dropOverride?.count ?? prefs.drop_set_default_count;
  const dropReduction = dropOverride?.reduction ?? prefs.drop_set_default_reduction;
  const dropWeight = dropParentSet
    ? Math.round(dropParentSet.weight * (1 - dropReduction / 100) * 10) / 10
    : null;

  const saveDropTemplate = async () => {
    const name = window.prompt('Template name:');
    if (!name) return;
    const token = localStorage.getItem('ripfit_token');
    try {
      const res = await fetch(`${API_BASE}/users/me/drop-set-templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, set_count: dropCount, reduction_percent: dropReduction }),
      });
      if (res.ok) {
        const saved = await res.json();
        setDropTemplates(ts => [...ts, saved]);
      } else {
        alert('Failed to save template');
      }
    } catch {
      alert('Failed to save template');
    }
  };
  // Log Set position (Phase 0B-1): 'pinned' puts Complete Set in a bar above
  // Previous / Next on phones. While a set field has focus (keypad up) the
  // button goes back inline, so the bar never sits over a field or the keypad.
  const [setFieldFocused, setSetFieldFocused] = useState(false);
  // Re-pin a moment after the field loses focus: tapping Complete Set blurs
  // the field first, and the button must not move away mid-tap.
  const repinTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(repinTimerRef.current), []);
  const logPinned = prefs.log_set_button_position === 'pinned' && !setFieldFocused;
  // "Last session notes" scope: seeded from the saved preference, then a
  // session-only override (never written back).
  const [notesScope, setNotesScope] = useState(prefs.previous_notes_scope || 'all');
  const [timerOpen, setTimerOpen] = useState(false);   // inline timer for the current exercise
  const [blockOpen, setBlockOpen] = useState(false);   // timer block (no exercise yet)
  const [tempoGlow, setTempoGlow] = useState(false);

  // An exercise-bound timer belongs to one exercise; changing exercise closes it.
  useEffect(() => { setTimerOpen(false); }, [currentExercise.id]);

  // Start Set reps (Phase 0B-2): the reps typed in the set form win, else
  // the top of the exercise's target range (8-12 → 12), else the "Reps for
  // this set" field inside the tempo guide.
  const tempoTypedReps = (() => {
    const typed = parseInt(setForm.reps, 10);
    return Number.isInteger(typed) && typed > 0 ? typed : null;
  })();
  const tempoTargetReps = (() => {
    const t = parseInt(currentExercise.template?.target_reps_max ?? currentExercise.template?.target_reps_min, 10);
    return Number.isInteger(t) && t > 0 ? t : null;
  })();

  const tempoGuide = useTempoGuide({
    exerciseKey: currentExercise.id,
    workoutKey: workout.workout.id,
    eccentric: currentExercise.template?.tempo_eccentric,
    pause: currentExercise.template?.tempo_pause,
    concentric: currentExercise.template?.tempo_concentric,
    typedReps: tempoTypedReps,
    targetReps: tempoTargetReps,
    onGlow: setTempoGlow,
  });

  // Tempo track with the Timers (setting, default off; Phase 0B-1b): plays
  // while an exercise timer is running a work phase, stops on rest, pause,
  // finish or close. The timer's Start tap has already unlocked the audio.
  const timerTempoRef = useRef(false);
  const handleTimerRunState = useCallback(({ running, kind }) => {
    if (!prefs.tempo_track_with_timers || !tempoGuide.trackAvailable) return;
    const want = running && kind === 'work';
    if (want && !timerTempoRef.current) {
      timerTempoRef.current = true;
      tempoGuide.startTrack({ withLeadIn: false });
    } else if (!want && timerTempoRef.current) {
      timerTempoRef.current = false;
      tempoGuide.stopTrack();
    }
  }, [prefs.tempo_track_with_timers, tempoGuide.trackAvailable, tempoGuide.startTrack, tempoGuide.stopTrack]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!timerOpen && timerTempoRef.current) { timerTempoRef.current = false; tempoGuide.stopTrack(); }
  }, [timerOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { timerTempoRef.current = false; }, [currentExercise.id]);

  /** Writes one timer-produced set (EMOM minute, Tabata interval, AMRAP result). */
  const logTimerSet = async ({ set_number, reps, setType }) => {
    const tok = localStorage.getItem('ripfit_token');
    const exId = currentExercise.id;
    // Weight comes from the Log Set form if one is entered, else bodyweight.
    const w = parseFloat(setForm.weight);
    const weight = Number.isFinite(w) && w > 0 ? w : 0;
    const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/sets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ workout_exercise_id: exId, set_number, reps_completed: reps, weight_used: weight, set_type: setType }),
    });
    if (res.status === 409) { workoutClosedElsewhere(); throw new Error('Workout closed'); }
    if (!res.ok) throw new Error('Failed to log set');
    const saved = await res.json().catch(() => ({}));
    setActiveWorkout(prev => ({
      ...prev,
      exercises: prev.exercises.map(ex => ex.id === exId
        ? { ...ex, logged_sets: [...(ex.logged_sets || []), { id: saved.id, set_number: saved.set_number ?? set_number, reps_completed: reps, weight_used: weight, rpe: null, set_type: setType }] }
        : ex),
    }));
  };

  /** Appends a "General:" line to the current exercise's notes. */
  const appendExerciseNote = async (text) => {
    const tok = localStorage.getItem('ripfit_token');
    const exId = currentExercise.id;
    const line = `General: ${text}`;
    const current = currentExercise.exercise_notes || '';
    const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${exId}/notes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ notes: current ? `${current}\n${line}` : line }),
    });
    if (!res.ok) throw new Error('Failed to save note');
    const data = await res.json();
    setActiveWorkout(prev => ({
      ...prev,
      exercises: prev.exercises.map(ex => ex.id === exId ? { ...ex, exercise_notes: data.exercise_notes } : ex),
    }));
  };

  /**
   * End of a timer block. With an exercise: add it to the workout and write
   * one set per logged interval/round so the block shows up in stats. Without
   * (Skip): keep the block as a line in the workout-level notes.
   */
  const handleBlockComplete = async (summary) => {
    const tok = localStorage.getItem('ripfit_token');
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` };
    const blockLine = `Timer block — ${summary.label} ${formatDurationDisplay(summary.elapsedSeconds)} · ${summary.detail}`;

    if (!summary.exercise) {
      autosave.cancel('workout-notes'); // this write carries the newest text
      const next = workoutNotes ? `${workoutNotes}\n${blockLine}` : blockLine;
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/notes`, {
        method: 'PUT', headers, body: JSON.stringify({ overall_notes: next }),
      });
      if (!res.ok) throw new Error('Could not save the block to your workout notes');
      setWorkoutNotes(next);
      setWorkoutNotesSaved(true);
      setBlockOpen(false);
      return;
    }

    const ex = summary.exercise;
    const noteLine = `General: ${blockLine}`;
    const addRes = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises`, {
      method: 'POST', headers,
      body: JSON.stringify({ exercise_id: ex.id, order_index: exercises.length + 1, exercise_notes: noteLine }),
    });
    if (!addRes.ok) throw new Error('Could not add the exercise to this workout');
    const created = await addRes.json();

    const logged = [];
    for (const set of summary.sets) {
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/sets`, {
        method: 'POST', headers,
        body: JSON.stringify({
          workout_exercise_id: created.id, set_number: set.ordinal,
          reps_completed: set.reps, weight_used: 0, set_type: set.setType,
        }),
      });
      if (res.status === 409) { workoutClosedElsewhere(); throw new Error('Workout closed'); }
      if (res.ok) {
        const saved = await res.json().catch(() => ({}));
        logged.push({ id: saved.id, set_number: saved.set_number ?? set.ordinal, reps_completed: set.reps, weight_used: 0, rpe: null, set_type: set.setType });
      }
    }

    setActiveWorkout(prev => ({
      ...prev,
      exercises: [...prev.exercises, {
        ...created,
        exercise_name: ex.name,
        category: ex.category,
        equipment_type: ex.equipment_type,
        exercise_notes: noteLine,
        logged_sets: logged,
        is_ad_hoc: true,
        template: {},
      }],
    }));
    fetch(`${API_BASE}/workouts/${workout.workout.id}/type`, { method: 'PUT', headers }).catch(() => {});
    setBlockOpen(false);
    setShowToast(true);
    setTimeout(() => setShowToast(false), 3000);
  };

  const skipCurrentExercise = () => {
    if (loggedSets.length === 0 || window.confirm('Skip this exercise without completing all sets?')) {
      if (currentExerciseIdx < exercises.length - 1) {
        nextExercise();
      }
    }
  };

  // Warm-up / cool-down tag on the current exercise (migration 045, Steve's
  // item 4): tag any exercise of the session, post-hoc. Tapping the active
  // tag again clears it.
  const [roleSaving, setRoleSaving] = useState(false);
  const toggleRole = async (role) => {
    if (roleSaving) return;
    const next = currentExercise.role === role ? null : role;
    setRoleSaving(true);
    try {
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${currentExercise.id}/role`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
        body: JSON.stringify({ role: next }),
      });
      if (!res.ok) throw new Error(`role update failed (${res.status})`);
      const exId = currentExercise.id;
      setActiveWorkout(prev => (prev ? {
        ...prev,
        exercises: prev.exercises.map(ex => (ex.id === exId ? { ...ex, role: next } : ex)),
      } : prev));
    } catch (err) {
      console.error('Failed to update exercise role:', err);
    } finally {
      setRoleSaving(false);
    }
  };

  // Mid-workout RPE target editing (Steve 12/31/26): free-standing workouts
  // only — program days keep their targets fixed. PUT targets endpoint already
  // existed; this is the UI for it. Blank clears the target; 1–11 otherwise.
  const [rpeTargetDraft, setRpeTargetDraft] = useState('');
  const [rpeTargetSaving, setRpeTargetSaving] = useState(false);
  useEffect(() => {
    setRpeTargetDraft(currentExercise?.template?.target_rpe != null ? String(currentExercise.template.target_rpe) : '');
  }, [currentExercise?.id, currentExercise?.template?.target_rpe]);

  const saveRpeTarget = async () => {
    const raw = String(rpeTargetDraft).trim();
    const current = currentExercise?.template?.target_rpe ?? null;
    const revert = () => setRpeTargetDraft(current != null ? String(current) : '');
    if (raw === '') {
      if (current == null) return;               // nothing to clear
    } else {
      const n = parseInt(raw, 10);
      if (!Number.isInteger(n) || n < 1 || n > 11 || String(n) !== raw) { revert(); return; }
      if (n === current) return;                 // unchanged
    }
    const value = raw === '' ? null : parseInt(raw, 10);
    // What the session template showed before this edit. Clearing the row's
    // override makes the server fall back to the routine's target, so the
    // local state reverts to that instead of showing a blank that lies.
    const prevShown = currentExercise.template?.target_rpe ?? null;
    const exId = currentExercise.id;
    setRpeTargetSaving(true);
    try {
      const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${exId}/targets`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
        body: JSON.stringify({ target_rpe: value }),
      });
      if (!res.ok) throw new Error(`target update failed (${res.status})`);
      const shown = value ?? prevShown;
      setActiveWorkout(prev => (prev ? {
        ...prev,
        exercises: prev.exercises.map(ex => (ex.id === exId
          ? { ...ex, template: { ...ex.template, target_rpe: shown } }
          : ex)),
      } : prev));
    } catch (err) {
      console.error('Failed to update RPE target:', err);
      revert();
    } finally {
      setRpeTargetSaving(false);
    }
  };

  // Free Lift (or any workout) started with no exercises yet — render a
  // safe empty state instead of crashing on currentExercise.logged_sets.
  if (exercises.length === 0) {
    return (
      <div className="workout-container">
        <div className="workout-header">
          <h2>{workout.routine_name || 'Open Session'}</h2>
          <div className="header-buttons">
            <WorkoutClockButton showTime={showHeaderClock} isPaused={isPaused} elapsedStr={elapsedStr} onToggle={togglePause} />
            <div className="clock-settings-wrapper">
              <button aria-label="Clock display settings" data-tooltip="Clock display settings" onClick={() => setShowHeaderClockSettings(prev => !prev)} className="clock-settings-btn">⚙</button>
              {showHeaderClockSettings && (
                <div className="clock-settings-dropdown">
                  <label>
                    <input type="checkbox" checked={showHeaderClock} onChange={e => setShowHeaderClock(e.target.checked)} />
                    Show clock in header
                  </label>
                  <label>
                    <input type="checkbox" checked={showNavClock} onChange={e => setShowNavClock(e.target.checked)} />
                    Show clock in nav
                  </label>
                </div>
              )}
            </div>
            <WaterWidget />
            <button onClick={() => setShowFinishConfirm(true)} className="finish-btn" title="Finish workout" aria-label="Finish workout">Finish Workout</button>
          </div>
        </div>

        <div className="current-exercise" style={{ textAlign: 'center', padding: '40px 20px' }}>
          <p style={{ fontSize: '1.1em', color: 'var(--text-secondary)', marginBottom: '20px' }}>
            No exercises yet — add one to get started, or start with a timer.
          </p>
          <div className="aw-empty-actions">
            <button onClick={() => setShowAddExercise(true)} className="add-exercise-btn" style={{ fontSize: '1em', padding: '12px 24px' }}>
              + Add Exercise
            </button>
            {!blockOpen && (
              <button className="aw-timer-block-btn" onClick={() => setBlockOpen(true)}>⏱ Start Timer Block</button>
            )}
          </div>
          {blockOpen && (
            <div style={{ textAlign: 'left' }}>
              <InlineTimer blockMode onClose={() => setBlockOpen(false)} onBlockComplete={handleBlockComplete} />
            </div>
          )}
        </div>

        {showAddExercise && (
          <AddExerciseModal
            onAdd={handleAddExercise}
            onClose={() => setShowAddExercise(false)}
          />
        )}

        {showFinishConfirm && (() => {
          const scale = ratingPrefs.scale || 5;
          return (
            <div className="modal-overlay" onClick={() => setShowFinishConfirm(false)}>
              <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                <h3>Finish Workout</h3>
                <p>No exercises were logged yet.</p>
                <div style={{ marginTop: '12px' }}>
                  <textarea
                    value={workoutNotes}
                    onChange={(e) => changeWorkoutNotes(e.target.value)}
                    placeholder="Workout notes"
                    rows="3"
                    style={{ width: '100%', padding: '10px', marginBottom: '12px', boxSizing: 'border-box' }}
                  />
                </div>
                <div className="session-rating-widget">
                  <div className="session-rating-header">
                    <span className="session-rating-label">{ratingPrefs.label || 'Effort & Vibes'}</span>
                  </div>
                  <div className="session-rating-slider-wrap">
                    <input type="range" min={1} max={scale} step={0.5}
                      value={pendingRating || Math.ceil(scale / 2)}
                      className="session-rating-slider"
                      onChange={e => setPendingRating(parseFloat(e.target.value))} />
                    <div className="session-rating-ticks"><span>1</span><span>{scale}</span></div>
                    {pendingRating && <div className="session-rating-value">{pendingRating} / {scale}</div>}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', marginTop: '16px' }}>
                  <button onClick={() => onFinish(workoutNotes, pendingRating, ratingPrefs, {})} className="finish-btn" style={{ flex: 1, padding: '12px' }}>
                    Finish Anyway
                  </button>
                  <button onClick={() => setShowFinishConfirm(false)} style={{ padding: '12px 16px', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
                    Go Back
                  </button>
                </div>
                <div style={{ textAlign: 'center', marginTop: '12px' }}>
                  <button onClick={() => { setShowFinishConfirm(false); setShowCancelConfirm(true); }}
                    style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: '0.8em', cursor: 'pointer', textDecoration: 'underline' }}>
                    Cancel Workout
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {showCancelConfirm && (
          <div className="modal-overlay" onClick={() => setShowCancelConfirm(false)}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
              <h3>Cancel Workout?</h3>
              <p>This will cancel your current workout.</p>
              <div style={{ display: 'flex', gap: '8px', marginTop: '15px' }}>
                <button onClick={() => { onCancel(); setShowCancelConfirm(false); }} className="cancel-workout-btn" style={{ flex: 1, padding: '12px' }}>
                  Yes, Cancel
                </button>
                <button onClick={() => setShowCancelConfirm(false)} style={{ padding: '12px 16px', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
                  Keep Going
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={`workout-container aw-in-progress ${prefs.log_set_button_position === 'pinned' ? 'aw-log-pinned-room' : ''}`}>
      {/* Mobile only: screen-edge glow for the tempo guide. Always mounted so
          it can fade out rather than vanish. */}
      <div className={`aw-tempo-screen-glow ${tempoGlow ? 'on' : ''}`} aria-hidden="true" />

      {/* Desktop: title · clock (pause/resume) · gear · water … Notes · ☰ · Finish */}
      <div className="workout-header aw-workout-header">
        <div className="aw-header-left">
          <h2>{workout.routine_name}</h2>
          <WorkoutClockButton showTime={showHeaderClock} isPaused={isPaused} elapsedStr={elapsedStr} onToggle={togglePause} />
          <div className="clock-settings-wrapper">
            <button aria-label="Clock display settings" data-tooltip="Clock display settings" onClick={() => setShowHeaderClockSettings(prev => !prev)} className="clock-settings-btn">⚙</button>
            {showHeaderClockSettings && (
              <div className="clock-settings-dropdown">
                <label>
                  <input type="checkbox" checked={showHeaderClock} onChange={e => setShowHeaderClock(e.target.checked)} />
                  Show clock in header
                </label>
                <label>
                  <input type="checkbox" checked={showNavClock} onChange={e => setShowNavClock(e.target.checked)} />
                  Show clock in nav
                </label>
              </div>
            )}
          </div>
          <WaterWidget />
        </div>
        <div className="aw-header-right">
          <button
            onClick={() => setShowWorkoutNotes(true)}
            className="workout-notes-btn"
            title={workoutNotes ? 'Workout notes (has notes)' : 'Workout notes'}
            aria-label={workoutNotes ? 'Workout notes, has notes' : 'Workout notes'}
          >
            <span className="aw-icon-glyph">📝</span>
            <span className="aw-icon-text">Notes</span>
            {workoutNotes && <span className="aw-icon-badge" />}
          </button>
          <button data-tooltip="View all exercises"
            onClick={() => setShowAllExercises(true)}
            className="view-all-btn aw-icon-only"
           
            aria-label="View all exercises"
          >
            ☰
          </button>
          <button
            onClick={() => setShowFinishConfirm(true)}
            className="finish-btn"
            title="Finish workout"
            aria-label="Finish workout"
          >
            Finish
          </button>
        </div>
      </div>

      {/* Circuits (Phase 1A-1 backend): workout-level cards above the exercise
          flow. The active-workout payload carries `circuits`; each mutation
          returns the refreshed circuit and is swapped back in. */}
      <WorkoutCircuits
        circuits={workout.circuits || []}
        workoutId={workout.workout.id}
        onUpdated={c => setActiveWorkout({
          ...workout,
          circuits: (workout.circuits || []).map(x => (x.id === c.id ? c : x)),
        })}
        onError={msg => alert(msg)}
      />

      <div className="exercise-progress">
        Exercise {currentExerciseIdx + 1} of {exercises.length}
      </div>

      {/* Superset: every member's name, target and progress at once; tap to
          switch. The full card below is the current member's. */}
      {supersetMembers.length >= 2 && (
        <div className="aw-superset-strip" role="group" aria-label={`Superset ${supersetLabel(supersetGroup)}`}>
          {supersetMembers.map(({ ex, idx }, i) => {
            const reps = repRangeOf(ex.template);
            const done = ex.logged_sets?.length || 0;
            const target = ex.template?.target_sets;
            return (
              <button
                key={ex.id}
                type="button"
                className={`aw-superset-member ${idx === currentExerciseIdx ? 'active' : ''}`}
                onClick={() => goToExerciseIdx(idx)}
                aria-current={idx === currentExerciseIdx ? 'true' : undefined}
              >
                <span className="aw-superset-tag">
                  <span className="ss-badge">{supersetLabel(supersetGroup)}</span>
                  {String.fromCharCode(65 + i)}
                </span>
                <span className="aw-superset-name">{ex.exercise_name}</span>
                <span className="aw-superset-target">
                  {[target ? `${target} × ${reps || '?'}` : reps, ex.template?.target_weight ? `@ ${parseFloat(ex.template.target_weight)}` : null, ex.template?.target_rpe != null ? `@ RPE ${ex.template.target_rpe}` : null].filter(Boolean).join(' ')}
                  <span className="aw-superset-done"> · {done}/{target || '?'}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className={`current-exercise ${tempoGlow ? 'tempo-glow-on' : ''}`}>
        <div className="exercise-header">
          <h3>
            {supersetMembers.length >= 2 && <span className="ss-badge">{supersetLabel(supersetGroup)}</span>}
            {currentExercise.role === 'warmup' && <span className="role-badge role-warmup">Warm-up</span>}
            {currentExercise.role === 'cooldown' && <span className="role-badge role-cooldown">Cool-down</span>}
            {currentExercise.exercise_name}
          </h3>
          <div className="aw-ex-actions">
            <button data-tooltip="Skip Exercise" type="button" className="aw-ex-action" onClick={skipCurrentExercise}
              aria-label="Skip Exercise">⊘</button>
            <button data-tooltip="Change Exercise" type="button" className="aw-ex-action" onClick={() => setShowChangeExercise(true)}
              aria-label="Change Exercise">↺</button>
            <button data-tooltip="Add Exercise" type="button" className="aw-ex-action" onClick={() => setShowAddExercise(true)}
              aria-label="Add Exercise">+</button>
          </div>
        </div>
        {/* Warm-up / cool-down tagging (migration 045). Tap to tag, tap the
            active one again to clear. */}
        <div className="aw-role-tags" role="group" aria-label="Warm-up / cool-down tag">
          <button
            type="button"
            data-testid="role-tag-warmup"
            aria-pressed={currentExercise.role === 'warmup'}
            className={`aw-role-chip ${currentExercise.role === 'warmup' ? 'active' : ''}`}
            onClick={() => toggleRole('warmup')}
            disabled={roleSaving}
          >Warm-up</button>
          <button
            type="button"
            data-testid="role-tag-cooldown"
            aria-pressed={currentExercise.role === 'cooldown'}
            className={`aw-role-chip ${currentExercise.role === 'cooldown' ? 'active' : ''}`}
            onClick={() => toggleRole('cooldown')}
            disabled={roleSaving}
          >Cool-down</button>
        </div>
        {/* The rest countdown lives on this always-present line, so starting it
            never pushes the Log Set button down the page. */}
        <div className="aw-category-row">
          <p className="category">{currentExercise.category} • {currentExercise.equipment_type}</p>
          {isResting && (
            <span className="aw-rest-pill" role="timer" aria-live="off">
              <span className="aw-rest-label">Rest</span>
              <span className="aw-rest-time">{formatDurationDisplay(restSeconds)}</span>
              <button type="button" onClick={skipRest} className="aw-rest-skip">Skip</button>
            </span>
          )}
        </div>

        {currentExercise.category === 'Cardio' ? (
          // ── Cardio exercise goal display ──
          currentExercise.template && (currentExercise.template.goal_duration_seconds || currentExercise.template.goal_distance || currentExercise.template.goal_pace) ? (
            <div className="template-info">
              <strong>Goal: </strong>
              {currentExercise.template.goal_distance && <span>{currentExercise.template.goal_distance} {currentExercise.template.goal_distance_unit || 'mi'} </span>}
              {currentExercise.template.goal_pace && <span>@ {formatPaceDisplay(currentExercise.template.goal_pace)} {currentExercise.template.goal_pace_unit || 'min/mile'} </span>}
              {currentExercise.template.goal_duration_seconds && <span>→ {formatDurationDisplay(currentExercise.template.goal_duration_seconds)}</span>}
              {currentExercise.template.goal_laps && <span>{currentExercise.template.goal_laps} laps</span>}
              {currentExercise.template.goal_lap_distance && <span> ({currentExercise.template.goal_lap_distance}m/lap)</span>}
            </div>
          ) : null
        ) : (
          // ── Strength exercise target display ──
          currentExercise.template && (
            <div className="template-info">
              <strong>Target:</strong> {currentExercise.template.target_sets} sets × {repRangeOf(currentExercise.template)} reps
              {currentExercise.template.target_weight != null && ` @ ${currentExercise.template.target_weight} lbs`}
              {/* RPE target (migration 035): shown with the other targets. In
                  free-standing workouts the inline editor below replaces this
                  static text (Steve 12/31/26: mid-workout target editing,
                  non-program only). */}
              {currentExercise.template.target_rpe != null && workout.workout.program_id != null && ` @ RPE ${currentExercise.template.target_rpe}`}
            </div>
          )
        )}

        {/* Mid-workout RPE target editor — free-standing (non-program)
            workouts only; program days keep fixed targets. */}
        {currentExercise.category !== 'Cardio' && workout.workout.program_id == null && (
          <div className="aw-target-edit">
            <label className="aw-target-edit-label" htmlFor="aw-rpe-target-input">RPE target</label>
            <input
              id="aw-rpe-target-input"
              type="number" min="1" max="11" inputMode="numeric"
              aria-label="RPE target"
              value={rpeTargetDraft}
              disabled={rpeTargetSaving}
              placeholder="—"
              onChange={e => setRpeTargetDraft(e.target.value)}
              onBlur={saveRpeTarget}
              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
            <span className="aw-target-edit-hint">1–11 · blank reverts to routine</span>
          </div>
        )}

        {currentExercise.last_performance && (
          <div className="last-performance">
            <strong>Last time ({formatWorkoutDate(workout.last_workout_date)}):</strong>
            {currentExercise.last_performance.exercise_notes?.startsWith('Substituted for') && (
              <p style={{fontSize: '0.85em', color: '#ff9800', margin: '4px 0'}}>
                ↔️ {currentExercise.last_performance.exercise_notes.split('\n')[0]}
              </p>
            )}
            <div className="sets-history">
              {currentExercise.last_performance.sets_completed.map((set, idx) => {
                const template = currentExercise.template;
                const underperformed = template && (
                  judgeReps(set.reps, template.target_reps_min, template.target_reps_max) === 'missed' ||
                  parseFloat(set.weight) < parseFloat(template.target_weight || 0)
                );
                const highRPE = set.rpe && parseInt(set.rpe) >= 10;
                const showCaution = underperformed || highRPE;
                
                return (
                  <span key={idx} className={`set-pill ${showCaution ? 'caution' : ''}`}>
                    {showCaution && '⚠️ '}
                    {set.reps} × {set.weight} lbs {set.rpe ? `@ RPE ${set.rpe}` : ''}
                  </span>
                );
              })}
            </div>
            {currentExercise.last_performance.sets_completed.length < (currentExercise.template?.target_sets || 0) && (
              <p className="sets-caution">⚠️ Completed {currentExercise.last_performance.sets_completed.length} of {currentExercise.template.target_sets} target sets</p>
            )}
          </div>
        )}

        <PreviousNotesDropdown
          exerciseId={currentExercise.exercise_id}
          workoutId={workout.workout.id}
          programId={workout.workout.program_id || null}
          scope={notesScope}
          onScopeChange={setNotesScope}
        />

        <WorkoutTimerBar
          exercise={currentExercise}
          cooldownOverride={cooldownOverride}
          onCooldownOverrideChange={setCooldownOverride}
          timerOpen={timerOpen || blockOpen}
          onToggleTimer={() => (blockOpen ? setBlockOpen(false) : setTimerOpen(o => !o))}
          userRestDefault={prefs.rest_default_seconds}
        />

        {currentExercise.category === 'Cardio' ? (
          <CardioSegmentForm
            exercise={currentExercise}
            workoutId={workout.workout.id}
            segments={cardioSegmentsByExercise[currentExercise.id] || []}
            setSegments={(updater) => setCardioSegmentsByExercise(prev => ({
              ...prev,
              [currentExercise.id]: typeof updater === 'function'
                ? updater(prev[currentExercise.id] || [])
                : updater,
            }))}
          />
        ) : (
          <div
            className={`set-form ${isResting ? 'resting' : ''}`}
            onFocus={e => {
              if (e.target.tagName !== 'INPUT') return;
              clearTimeout(repinTimerRef.current);
              setSetFieldFocused(true);
            }}
            onBlur={e => {
              if (e.target.tagName !== 'INPUT') return;
              clearTimeout(repinTimerRef.current);
              repinTimerRef.current = setTimeout(() => setSetFieldFocused(false), 400);
            }}
          >
            <h4>Log Set {loggedSets.length + 1}</h4>
            {/* Phase 3-1: set-type chips. The selected type is sent with the
                logged set and resets to Normal after logging. */}
            <div className="set-type-chips" role="group" aria-label="Set type">
              {[['normal', 'Normal'], ['warmup', 'Warm-up'], ['drop', 'Drop']].map(([v, label]) => (
                <button key={v} type="button" data-testid={`set-chip-${v}`}
                  className={`set-type-chip ${setType === v ? 'active' : ''}`}
                  aria-pressed={setType === v}
                  onClick={() => setSetType(v)}>{label}</button>
              ))}
            </div>
            {/* Phase 3-1 fix: the two trend squares from the mockup sit below
                the set-entry fields — weight and reps trendlines from recent
                sessions; tap copies the latest value into the fields. */}
            <div className="form-row">
              <input
                type="number" min="0"
                inputMode="numeric"
                placeholder={ghostSet?.reps != null ? `Reps (last ${ghostSet.reps})` : 'Reps'}
                value={setForm.reps}
                onChange={(e) => setSetForm({...setForm, reps: e.target.value})}
              />
              <input
                type="number" min="0" step="any"
                inputMode="decimal"
                placeholder={ghostSet?.weight ? `Weight (last ${ghostSet.weight})` : 'Weight (lbs)'}
                value={setForm.weight}
                onChange={(e) => setSetForm({...setForm, weight: e.target.value})}
              />
              <input
                type="number"
                inputMode="numeric"
                placeholder="RPE"
                min="1"
                max="11"
                value={setForm.rpe}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === '' || (parseInt(val) >= 1 && parseInt(val) <= 11)) {
                    setSetForm({...setForm, rpe: val});
                  }
                }}
              />
            </div>
            {exerciseHistory.length > 0 && (
              <div className="trend-squares" data-testid="trend-squares">
                <TrendSquare label="Weight" unit="lbs" field="weight" testId="trend-square-weight"
                  sessions={exerciseHistory}
                  onCopy={v => setSetForm(f => ({ ...f, weight: String(v) }))} />
                <TrendSquare label="Reps" field="reps" testId="trend-square-reps"
                  sessions={exerciseHistory}
                  onCopy={v => setSetForm(f => ({ ...f, reps: String(v) }))} />
              </div>
            )}
            {tempoGuide.tempoLine}
            {tempoGuide.guideView}
            <div className={`aw-log-row ${logPinned ? 'pinned' : ''}`}>
              <button onClick={handleLogSet} className="log-set-btn">Complete Set</button>
            </div>
            {/* Phase 3-1 fix: drop-set quick-add with user-configurable count
                and reduction (prefs defaults, template chips, mid-workout
                edits, save-as-template). */}
            {dropParentSet && (
              <div className="drop-sets-area" data-testid="drop-sets-area">
                <div className="drop-sets-config">
                  <label className="drop-cfg-label">Sets
                    <input type="number" min="1" max="10" data-testid="drop-count-input"
                      value={dropCount}
                      onChange={e => setDropOverride({
                        count: Math.min(10, Math.max(1, parseInt(e.target.value, 10) || 1)),
                        reduction: dropReduction,
                      })} />
                  </label>
                  <label className="drop-cfg-label">Reduce by %
                    <input type="number" min="1" max="90" data-testid="drop-reduction-input"
                      value={dropReduction}
                      onChange={e => setDropOverride({
                        count: dropCount,
                        reduction: Math.min(90, Math.max(1, parseInt(e.target.value, 10) || 1)),
                      })} />
                  </label>
                  {dropTemplates.map(t => (
                    <button key={t.id} type="button" className="drop-template-chip"
                      data-testid="drop-template-chip"
                      title={`${t.set_count} sets at −${t.reduction_percent}%`}
                      onClick={() => setDropOverride({ count: t.set_count, reduction: t.reduction_percent })}>
                      {t.name}
                    </button>
                  ))}
                  <button type="button" className="drop-template-save" data-testid="drop-template-save"
                    onClick={saveDropTemplate}>Save as template</button>
                </div>
                <button type="button" className="drop-sets-btn" data-testid="drop-sets-btn"
                  onClick={handleDropSets} disabled={dropSaving}>
                  {dropSaving ? 'Adding…' : `+${dropCount} drop sets −${dropReduction}% (${dropWeight} lbs)`}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Inline timer (5d): below the set form, above the logged sets. Keyed
            by exercise so an in-flight timer never logs to a different one. */}
        {timerOpen && (
          <InlineTimer
            key={currentExercise.id}
            exerciseName={currentExercise.exercise_name}
            setsBefore={loggedSets.length}
            onClose={() => setTimerOpen(false)}
            onLogSet={logTimerSet}
            onAppendNote={appendExerciseNote}
            onRunState={handleTimerRunState}
            onStartBlock={() => { setTimerOpen(false); setBlockOpen(true); }}
          />
        )}
        {/* Timer block, opened from the Timers panel (Phase 1A-1). */}
        {blockOpen && (
          <InlineTimer blockMode onClose={() => setBlockOpen(false)} onBlockComplete={handleBlockComplete} />
        )}

        {currentExercise.category === 'Cardio' ? (
          // ── Cardio: running total + logged segments ──
          <div className="logged-sets">
            {(() => {
              const segs = cardioSegmentsByExercise[currentExercise.id] || [];
              const totalDist = segs.reduce((s, seg) => s + (parseFloat(seg.distance) || 0), 0);
              const totalSecs = segs.reduce((s, seg) => s + (parseInt(seg.duration_seconds) || 0), 0);
              const goalDist = currentExercise.template?.goal_distance;
              const goalSecs = currentExercise.template?.goal_duration_seconds;
              const distUnit = currentExercise.template?.goal_distance_unit || 'mi';

              return (segs.length > 0 || goalDist || goalSecs) ? (
                <div className="cardio-running-total">
                  {(totalDist > 0 || goalDist) && (
                    <div className="cardio-total-row">
                      <span>Distance: <strong>{totalDist.toFixed(2)} {distUnit}</strong></span>
                      {goalDist && (
                        <>
                          <span> / {goalDist} {distUnit}</span>
                          <div className="cardio-progress-bar">
                            <div className="cardio-progress-fill"
                              style={{ width: `${Math.min(100, (totalDist / goalDist) * 100).toFixed(1)}%` }} />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  {(totalSecs > 0 || goalSecs) && (
                    <div className="cardio-total-row">
                      <span>Time: <strong>{formatDurationDisplay(totalSecs)}</strong></span>
                      {goalSecs && (
                        <>
                          <span> / {formatDurationDisplay(goalSecs)}</span>
                          <div className="cardio-progress-bar">
                            <div className="cardio-progress-fill"
                              style={{ width: `${Math.min(100, (totalSecs / goalSecs) * 100).toFixed(1)}%` }} />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              ) : null;
            })()}

            <h4>{cardioSegmentLabel(currentExercise.subcategory)}s Logged:</h4>
            {(cardioSegmentsByExercise[currentExercise.id] || []).length === 0 ? (
              <p>No {cardioSegmentLabel(currentExercise.subcategory).toLowerCase()}s yet</p>
            ) : (
              (cardioSegmentsByExercise[currentExercise.id] || []).map((seg, idx) => (
                <div key={idx} className="set-entry">
                  {seg.segment_label} {seg.segment_number}:
                  {seg.duration_seconds ? ` ${formatDurationDisplay(seg.duration_seconds)}` : ''}
                  {seg.distance ? ` · ${seg.distance} ${seg.distance_unit || ''}` : ''}
                  {seg.pace ? ` · ${formatPaceDisplay(seg.pace)} ${seg.pace_unit || ''}` : ''}
                  {seg.reps ? ` · ${seg.reps} reps` : ''}
                  {seg.notes ? ` · ${seg.notes}` : ''}
                </div>
              ))
            )}
          </div>
        ) : (
          // ── Strength: logged sets ──
          <div className="logged-sets">
            <h4>Sets Logged:</h4>
            {loggedSets.length === 0 ? (
              <p>No sets yet</p>
            ) : (
              loggedSets.map((set, idx) => {
                const highRPE = set.rpe && parseInt(set.rpe) >= 10;
                const tmpl = currentExercise.template;
                const targetWeight = tmpl?.target_weight;
                const underReps = judgeReps(set.reps_completed, tmpl?.target_reps_min, tmpl?.target_reps_max) === 'missed';
                const underWeight = targetWeight && parseFloat(set.weight_used) < parseFloat(targetWeight);
                const underperformed = underReps || underWeight;

                if (editingSet?.key === idx) {
                  // Inline correction: reps, weight, RPE. Escape or Cancel discards.
                  return (
                    <div
                      key={idx}
                      ref={editingSetRef}
                      className="set-entry set-entry-editing"
                      onKeyDown={e => { if (e.key === 'Escape') setEditingSet(null); if (e.key === 'Enter') saveEditSet(set, idx); }}
                    >
                      <span className="set-edit-label">Set {set.set_number}</span>
                      <label>Reps
                        <input type="number" min="0" inputMode="numeric" autoFocus value={editingSet.reps}
                          onChange={e => setEditingSet(s => ({ ...s, reps: e.target.value }))} />
                      </label>
                      <label>Weight
                        <input type="text" inputMode="decimal" value={editingSet.weight}
                          onChange={e => setEditingSet(s => ({ ...s, weight: e.target.value }))} />
                      </label>
                      <label>RPE
                        <input type="number" inputMode="numeric" min="1" max="11" value={editingSet.rpe}
                          onChange={e => setEditingSet(s => ({ ...s, rpe: e.target.value }))} />
                      </label>
                      <div className="set-edit-actions">
                        <button type="button" className="set-edit-save" onClick={() => saveEditSet(set, idx)} disabled={editingSet.saving}>
                          {editingSet.saving ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" className="set-edit-cancel" onClick={() => setEditingSet(null)} disabled={editingSet.saving}>
                          Cancel
                        </button>
                      </div>
                      {editingSet.error && <p className="set-edit-error">{editingSet.error}</p>}
                    </div>
                  );
                }

                return (
                  <div
                    key={idx}
                    className={`set-entry ${set.id ? 'set-entry-editable' : ''} ${highRPE ? 'rpe-warning' : underperformed ? 'under-target' : ''}`}
                    role={set.id ? 'button' : undefined}
                    tabIndex={set.id ? 0 : undefined}
                    title={set.id ? 'Tap to correct this set' : undefined}
                    onClick={() => startEditSet(set, idx)}
                    onKeyDown={e => { if (e.key === 'Enter') startEditSet(set, idx); }}
                  >
                    Set {set.set_number}: {set.reps_completed} reps × {set.weight_used === 0 ? 'BW' : `${set.weight_used} lbs`}
                    {set.rpe && ` @ RPE ${set.rpe}`}
                    {set.set_type && set.set_type !== 'normal' && ` (${set.set_type})`}
                    {highRPE && ' ⚠️'}
                  </div>
                );
              })
            )}
          </div>
        )}

        <div className="exercise-notes-section">
          <h4>Exercise Notes</h4>
          {currentExercise.last_performance?.exercise_notes && (
            <div className="previous-notes">
              <strong>Previous workout notes:</strong>
              <pre>{formatNotesForDisplay(currentExercise.last_performance.exercise_notes, true)}</pre>
            </div>
          )}
          
          {currentExercise.exercise_notes && (
            <div className="current-notes-log">
              <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px'}}>
                <strong>Today's notes:</strong>
                <button 
                  onClick={() => setEditingNotes(true)}
                  className="edit-notes-btn"
                  style={{fontSize: '0.85em', padding: '4px 8px'}}
                >
                  Edit
                </button>
              </div>
              {editingNotes ? (
                <>
                  <textarea
                    value={editNotesText}
                    onChange={(e) => {
                      // Autosaved as typed; Save closes the editor, Cancel puts
                      // the notes back as they were when Edit was tapped.
                      const value = e.target.value;
                      setEditNotesText(value);
                      autosave.schedule(`exercise-notes:${currentExercise.id}`, exerciseNotesUrl(currentExercise.id), { notes: value });
                    }}
                    rows="4"
                    style={{width: '100%', padding: '8px', marginBottom: '8px'}}
                  />
                  <div style={{display: 'flex', gap: '8px'}}>
                    <button 
                      onClick={async () => {
                        const exId = currentExercise.id;
                        const text = editNotesText;
                        autosave.schedule(`exercise-notes:${exId}`, exerciseNotesUrl(exId), { notes: text });
                        await autosave.flush(`exercise-notes:${exId}`);
                        if (autosave.has(`exercise-notes:${exId}`)) return; // failed; kept for retry
                        setActiveWorkout(prev => ({
                          ...prev,
                          exercises: prev.exercises.map(ex => (ex.id === exId ? { ...ex, exercise_notes: text } : ex)),
                        }));
                        setEditingNotes(false);
                      }}
                      className="save-note-btn"
                    >
                      Save
                    </button>
                    <button 
                      onClick={() => {
                        const exId = currentExercise.id;
                        // Autosave may already have sent the edit: send the
                        // original back.
                        autosave.schedule(`exercise-notes:${exId}`, exerciseNotesUrl(exId), { notes: currentExercise.exercise_notes || '' });
                        autosave.flush(`exercise-notes:${exId}`);
                        setEditingNotes(false);
                        setEditNotesText(currentExercise.exercise_notes);
                      }}
                      style={{padding: '6px 12px'}}
                    >
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <pre>{formatNotesForDisplay(currentExercise.exercise_notes)}</pre>
              )}
            </div>
          )}
          
          <textarea
            className="exercise-notes-input"
            placeholder="Add a note..."
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            rows="2"
          />
          <div className="note-buttons">
            <button 
              onClick={async () => {
                if (!noteInput.trim()) return;
                const token = localStorage.getItem('ripfit_token');
                const setNumber = loggedSets.length + 1;
                
                try {
                  const noteWithSet = `Set ${setNumber}: ${noteInput.trim()}`;
                  const currentNotes = currentExercise.exercise_notes || '';
                  const updatedNotes = currentNotes 
                    ? `${currentNotes}\n${noteWithSet}`
                    : noteWithSet;

                  const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${currentExercise.id}/notes`, {
                    method: 'PUT',
                    headers: {
                      'Content-Type': 'application/json',
                      'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({ notes: updatedNotes })
                  });
                  const data = await res.json();
                  
                  const updated = [...exercises];
                  updated[currentExerciseIdx].exercise_notes = data.exercise_notes;
                  setActiveWorkout({ ...workout, exercises: updated });
                  setNoteInput('');
                } catch (err) {
                  console.error('Failed to save note:', err);
                }
              }}
              className="save-note-btn"
              disabled={!noteInput.trim()}
            >
              Add Note (Set {loggedSets.length + 1})
            </button>
            <button 
              onClick={async () => {
                if (!noteInput.trim()) return;
                const token = localStorage.getItem('ripfit_token');
                
                try {
                  const generalNote = `General: ${noteInput.trim()}`;
                  const currentNotes = currentExercise.exercise_notes || '';
                  const updatedNotes = currentNotes 
                    ? `${currentNotes}\n${generalNote}`
                    : generalNote;

                  const res = await fetch(`${API_BASE}/workouts/${workout.workout.id}/exercises/${currentExercise.id}/notes`, {
                    method: 'PUT',
                    headers: {
                      'Content-Type': 'application/json',
                      'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({ notes: updatedNotes })
                  });
                  const data = await res.json();
                  
                  const updated = [...exercises];
                  updated[currentExerciseIdx].exercise_notes = data.exercise_notes;
                  setActiveWorkout({ ...workout, exercises: updated });
                  setNoteInput('');
                } catch (err) {
                  console.error('Failed to save note:', err);
                }
              }}
              className="save-note-btn general-note-btn"
              disabled={!noteInput.trim()}
            >
              Add General Note
            </button>
          </div>
        </div>

      </div>

      {/* Exercise navigation — pinned to the bottom of the viewport */}
      <div className="aw-action-bar">
        <button
          onClick={prevExercise}
          disabled={currentExerciseIdx === 0}
          className="aw-action-btn aw-action-prev"
        >
          ← Previous
        </button>
        <button
          onClick={nextExercise}
          disabled={currentExerciseIdx === exercises.length - 1}
          className="aw-action-btn aw-action-next"
        >
          Next →
        </button>
      </div>

      {showAddExercise && (
        <AddExerciseModal 
          onAdd={handleAddExercise} 
          onClose={() => setShowAddExercise(false)}
        />
      )}

      {showToast && (
        <div className="success-toast">
          Exercise added!
        </div>
      )}

      {showWorkoutNotes && (
        <div className="modal-overlay" onClick={() => setShowWorkoutNotes(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3>Workout Notes</h3>
            {workout.previous_overall_notes && (
              <div className="previous-notes" style={{marginBottom: '12px'}}>
                <strong>Previous workout notes{workout.last_workout_date && ` (${formatWorkoutDate(workout.last_workout_date)})`}:</strong>
                <pre style={{marginTop: '6px', whiteSpace: 'pre-wrap', fontSize: '0.9em'}}>{workout.previous_overall_notes}</pre>
              </div>
            )}
            <p style={{fontSize: '0.9em', color: '#888', marginBottom: '10px'}}>
              Overall notes for this entire workout session
            </p>
            <textarea
              value={workoutNotes}
              onChange={(e) => changeWorkoutNotes(e.target.value)}
              placeholder="How's the workout going? Energy level, overall feel, things to remember..."
              rows="6"
              style={{width: '100%', padding: '10px', marginBottom: '10px'}}
            />
            <div style={{display: 'flex', gap: '8px', alignItems: 'stretch'}}>
              <button 
                onClick={async () => {
                  // Same write as the autosave, sent now.
                  autosave.schedule('workout-notes', workoutNotesUrl, { overall_notes: workoutNotes }, () => setWorkoutNotesSaved(true));
                  await autosave.flush('workout-notes');
                  if (!autosave.has('workout-notes')) setShowWorkoutNotes(false);
                }}
                className="save-note-btn"
                style={{flex: 1, padding: '12px', fontSize: '1em'}}
              >
                Save Workout Notes
              </button>
              <button 
                onClick={() => {
                  if (workoutNotes && !workoutNotesSaved) {
                    if (!confirm('You have unsaved workout notes. Exit without saving?')) return;
                  }
                  setShowWorkoutNotes(false);
                }}
                style={{padding: '12px 16px', fontSize: '0.85em', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer'}}
              >
                Exit
              </button>
            </div>
          </div>
        </div>
      )}

      {showChangeExercise && (
        <ChangeExerciseModal
          onChange={handleChangeExercise}
          onClose={() => setShowChangeExercise(false)}
          currentExercise={currentExercise}
        />
      )}

      {showFinishConfirm && (() => {
        const incompleteExercises = exercises.filter(ex =>
          ex.category !== 'Cardio' &&
          ex.template?.target_sets &&
          (ex.logged_sets?.length || 0) < ex.template.target_sets
        );
        const scale = ratingPrefs.scale || 5;
        const ticks = Array.from({ length: scale }, (_, i) => i + 1);

        return (
          <div className="modal-overlay" onClick={() => setShowFinishConfirm(false)}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
              <h3>Finish Workout</h3>

              {/* Warning only shown when sets/exercises were missed */}
              {incompleteExercises.length > 0 && (
                <div className="incomplete-warning">
                  <p><strong>⚠️ Incomplete exercises:</strong></p>
                  {incompleteExercises.map((ex, idx) => (
                    <div key={idx} className="incomplete-item">
                      <span>{ex.exercise_name}</span>
                      <span>{ex.logged_sets?.length || 0} / {ex.template.target_sets} sets</span>
                      <button
                        onClick={() => {
                          const exerciseIdx = exercises.findIndex(e => e.id === ex.id);
                          setCurrentExerciseIdx(exerciseIdx);
                          setShowFinishConfirm(false);
                        }}
                        style={{ padding: '4px 8px', fontSize: '0.85em' }}
                      >
                        Go to
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Notes + Rating on one screen */}
              <div style={{ marginTop: '15px' }}>
                <h4>Workout Notes</h4>
                <textarea
                  value={workoutNotes}
                  onChange={(e) => changeWorkoutNotes(e.target.value)}
                  placeholder="How was the workout overall?"
                  rows="3"
                  style={{ width: '100%', padding: '10px', marginBottom: '16px', boxSizing: 'border-box' }}
                />
              </div>

              <div className="session-rating-widget">
                <div className="session-rating-header">
                  <span className="session-rating-label">{ratingPrefs.label}</span>
                </div>
                {ratingPrefs.display === 'stars' ? (
                  <div className="session-rating-stars">
                    {ticks.map(v => (
                      <button data-tooltip={`Rate ${v} out of ${scale}`}
                        key={v}
                        className={`star-btn ${pendingRating >= v ? 'active' : ''}`}
                        onClick={() => setPendingRating(v)}
                        aria-label={`Rate ${v} out of ${scale}`}
                      >★</button>
                    ))}
                  </div>
                ) : ratingPrefs.display === 'number' ? (
                  <div className="session-rating-numbers">
                    {ticks.map(v => (
                      <button
                        key={v}
                        className={`number-btn ${pendingRating === v ? 'active' : ''}`}
                        onClick={() => setPendingRating(v)}
                      >{v}</button>
                    ))}
                  </div>
                ) : (
                  <div className="session-rating-slider-wrap">
                    <input
                      type="range"
                      min={1}
                      max={scale}
                      step={0.5}
                      value={pendingRating || Math.ceil(scale / 2)}
                      className="session-rating-slider"
                      onChange={e => setPendingRating(parseFloat(e.target.value))}
                    />
                    <div className="session-rating-ticks">
                      <span>1</span>
                      <span>{Math.ceil(scale / 2)}</span>
                      <span>{scale}</span>
                    </div>
                    {pendingRating && (
                      <div className="session-rating-value">{pendingRating} / {scale}</div>
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px', marginTop: '16px' }}>
                <button
                  onClick={handleFinishClick}
                  className="finish-btn"
                  style={{ flex: 1, padding: '12px' }}
                >
                  {incompleteExercises.length > 0 ? 'Finish Anyway' : 'Finish Workout'}
                </button>
                <button
                  onClick={() => setShowFinishConfirm(false)}
                  style={{ padding: '12px 16px', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
                >
                  Go Back
                </button>
              </div>
              <div style={{ textAlign: 'center', marginTop: '12px' }}>
                <button
                  onClick={() => { setShowFinishConfirm(false); setShowCancelConfirm(true); }}
                  style={{ background: 'none', border: 'none', color: '#888', fontSize: '0.8em', cursor: 'pointer', textDecoration: 'underline', padding: '4px' }}
                >
                  Cancel Workout
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {showCancelConfirm && (
        <div className="modal-overlay" onClick={() => setShowCancelConfirm(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3>Cancel Workout?</h3>
            <p>This action will log workout progress and cancel your current workout.</p>
            <div style={{display: 'flex', gap: '8px', marginTop: '15px'}}>
              <button
                onClick={() => {
                  onCancel();
                  setShowCancelConfirm(false);
                }}
                className="cancel-workout-btn"
                style={{flex: 1, padding: '12px'}}
              >
                Yes, Cancel Workout
              </button>
              <button
                onClick={() => setShowCancelConfirm(false)}
                style={{padding: '12px 16px', background: '#999', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer'}}
              >
                Keep Going
              </button>
            </div>
          </div>
        </div>
      )}

      {showSaveToRoutinePrompt && (
        <div className="modal-overlay">
          <div className="modal-content">
            <h3>Save additions to routine?</h3>
            <p style={{fontSize: '0.88em', color: '#888'}}>
              You added these exercises during this workout. Save any to the routine for next time, or leave unchecked to keep this workout-only.
            </p>
            <div className="ad-hoc-choice-list">
              {adHocExercises.map(ex => (
                <label key={ex.id} className="ad-hoc-choice-row">
                  <input
                    type="checkbox"
                    checked={!!adHocChoices[ex.id]}
                    onChange={e => setAdHocChoices(prev => ({ ...prev, [ex.id]: e.target.checked }))}
                  />
                  {ex.exercise_name}
                </label>
              ))}
            </div>
            <div style={{display: 'flex', gap: '8px', marginTop: '14px'}}>
              <button onClick={finalizeFinish} disabled={savingToRoutine} className="finish-btn" style={{flex: 1, padding: '12px'}}>
                {savingToRoutine ? 'Saving...' : 'Finish Workout'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showAllExercises && (
        <div className="modal-overlay" onClick={() => setShowAllExercises(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3>All Exercises</h3>
            <DndContext
              sensors={reorderSensors}
              collisionDetection={closestCenter}
              onDragEnd={({ active, over }) => {
                if (!over || active.id === over.id) return;
                const from = exercises.findIndex(e => (e.id ?? `tmp-${exercises.indexOf(e)}`) === active.id);
                const to = exercises.findIndex(e => (e.id ?? `tmp-${exercises.indexOf(e)}`) === over.id);
                if (from >= 0 && to >= 0) moveExercise(from, to);
              }}
            >
              <SortableContext items={exercises.map((e, i) => e.id ?? `tmp-${i}`)} strategy={verticalListSortingStrategy}>
                <div className="exercises-list">
                  {exercises.map((ex, idx) => (
                    <SortableExerciseRow
                      key={ex.id ?? `tmp-${idx}`}
                      ex={ex}
                      index={idx}
                      isActive={idx === currentExerciseIdx}
                      onSelect={() => { setCurrentExerciseIdx(idx); setShowAllExercises(false); }}
                      onMove={moveExercise}
                      isFirst={idx === 0}
                      isLast={idx === exercises.length - 1}
                      dragEnabled={prefs.reorder_mode === 'drag' && exercises.length > 1}
                    >
                      <div className="exercise-info">
                        <strong>
                          {ex.template?.superset_group != null && <span className="ss-badge">{supersetLabel(ex.template.superset_group)}</span>}
                          {ex.role === 'warmup' && <span className="role-badge role-warmup">Warm-up</span>}
                          {ex.role === 'cooldown' && <span className="role-badge role-cooldown">Cool-down</span>}
                          {ex.exercise_name}
                          {ex.exercise_notes && <span className="notes-indicator" title="Has notes">📝</span>}
                        </strong>
                        <span>{ex.logged_sets?.length || 0} / {ex.template?.target_sets || '?'} sets</span>
                      </div>
                    </SortableExerciseRow>
                  ))}
                </div>
              </SortableContext>
            </DndContext>
            <button onClick={() => setShowAllExercises(false)} className="close-btn">Close</button>
          </div>
        </div>
      )}
    </div>
  );
}

// Maps a muscle-filter pill value to the category/subcategory pair the
// backend expects. Shared by AddExerciseModal and ChangeExerciseModal.
function mapMuscleFilterToCategory(value) {
  const map = {
    'biceps':    { category: 'Arms',       subcategory: 'Biceps' },
    'triceps':   { category: 'Arms',       subcategory: 'Triceps' },
    'arms':      { category: 'Arms',       subcategory: '' },
    'chest':     { category: 'Chest',      subcategory: '' },
    'back':      { category: 'Back',       subcategory: '' },
    'shoulders': { category: 'Shoulders',  subcategory: '' },
    'legs':      { category: 'Legs',       subcategory: '' },
    'abs':       { category: 'Abs',        subcategory: '' },
    'core':      { category: 'Abs',        subcategory: '' },
    'cardio':    { category: 'Cardio',     subcategory: '' },
  };
  return map[value.toLowerCase()] || { category: value.charAt(0).toUpperCase() + value.slice(1), subcategory: '' };
}

// Shared page size for exercise results in both modals below.
const RESULTS_LIMIT = 100;

// Fetches one page of exercises. Uses the search endpoint when there's typed
// text (optionally combined with a category/subcategory), otherwise the
// browse endpoint. Shared by AddExerciseModal and ChangeExerciseModal so
// paging logic only needs to be correct in one place.
async function fetchExercisePage({ q, category, subcategory, equipment, offset = 0, token }) {
  const params = new URLSearchParams({ limit: RESULTS_LIMIT, offset });
  let url, headers = {};
  if (q) {
    params.set('q', q);
    if (category) params.set('category', category);
    if (subcategory) params.set('subcategory', subcategory);
    if (equipment) params.set('equipment', equipment);
    url = `${API_BASE}/workouts/exercises/search?${params}`;
  } else {
    if (category) params.set('category', category);
    if (subcategory) params.set('subcategory', subcategory);
    if (equipment) params.set('equipment', equipment);
    url = `${API_BASE}/workouts/exercises/browse?${params}`;
    headers = { Authorization: `Bearer ${token}` };
  }
  const res = await fetch(url, { headers });
  const data = await res.json();
  return { exercises: data.exercises || [], total: data.total ?? (data.exercises || []).length };
}

// Same equipment list used in ExerciseBrowser.jsx, kept in sync with it.
const EQUIPMENT_OPTIONS = ['Barbell', 'Dumbbell', 'Cable', 'Machine', 'Kettlebell', 'Bodyweight', 'Resistance Band', 'Pull-up bar', 'EZ Bar'];

function EquipmentFilterBar({ equipmentFilter, setEquipmentFilter }) {
  return (
    <div className="filter-box">
      <label>Filter by equipment:</label>
      <div className="muscle-filter-pills">
        {['', ...EQUIPMENT_OPTIONS].map(equip => (
          <button
            key={equip || 'all'}
            className={`filter-pill ${equipmentFilter === equip ? 'active' : ''}`}
            onClick={() => setEquipmentFilter(equip)}
          >
            {equip === '' ? 'All' : equip}
          </button>
        ))}
      </div>
    </div>
  );
}

function MuscleFilterBar({ muscleFilter, setMuscleFilter }) {
  const [armsExpanded, setArmsExpanded] = useState(false);

  const handleSelect = (value) => {
    setMuscleFilter(value);
    if (value !== 'arms' && value !== 'biceps' && value !== 'triceps') {
      setArmsExpanded(false);
    }
  };

  const isActive = (value) => muscleFilter === value;

  return (
    <div className="filter-box">
      <label>Filter by muscle:</label>
      <div className="muscle-filter-pills">
        {['', 'chest', 'back', 'shoulders', 'legs', 'abs', 'cardio'].map(cat => (
          <button
            key={cat || 'all'}
            className={`filter-pill ${isActive(cat) ? 'active' : ''}`}
            onClick={() => handleSelect(cat)}
          >
            {cat === '' ? 'All' : cat.charAt(0).toUpperCase() + cat.slice(1)}
          </button>
        ))}
        {/* Arms pill with expand toggle */}
        <button
          className={`filter-pill ${(isActive('arms') || isActive('biceps') || isActive('triceps')) ? 'active' : ''}`}
          onClick={() => {
            setArmsExpanded(prev => !prev);
            if (!armsExpanded) handleSelect('arms');
          }}
        >
          Arms {armsExpanded ? '▾' : '▸'}
        </button>
        {armsExpanded && (
          <>
            <button
              className={`filter-pill filter-pill-sub ${isActive('biceps') ? 'active' : ''}`}
              onClick={() => handleSelect('biceps')}
            >
              ↳ Biceps
            </button>
            <button
              className={`filter-pill filter-pill-sub ${isActive('triceps') ? 'active' : ''}`}
              onClick={() => handleSelect('triceps')}
            >
              ↳ Triceps
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function AddExerciseModal({ onAdd, onClose }) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searchOffset, setSearchOffset] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [selectedExercise, setSelectedExercise] = useState(null);
  const [targets, setTargets] = useState({ sets: '', reps: '', weight: '', duration: '', distance: '', pace: '', laps: '', lapDistance: '' });
  const [muscleFilter, setMuscleFilter] = useState('');
  const [equipmentFilter, setEquipmentFilter] = useState('');
  const [showMuscleFilters, setShowMuscleFilters] = useState(false);
  const [showEquipmentFilters, setShowEquipmentFilters] = useState(false);
  // Phase 2-2: tappable "muscles" entry point on the set-targets step — the
  // owner had never seen the muscle diagram before, so the workout log screen
  // gets a one-tap inline view (fetches the exercise's muscle data on open).
  const [muscleOpen, setMuscleOpen] = useState(false);
  const [muscleData, setMuscleData] = useState(null);
  const [muscleErr, setMuscleErr] = useState('');

  const token = localStorage.getItem('ripfit_token');

  // Fetches a page and either replaces or appends to the current results.
  const runSearch = async ({ category, subcategory, equipment, offset = 0, append = false } = {}) => {
    try {
      const { exercises, total } = await fetchExercisePage({
        q: searchQuery.trim(), category, subcategory, equipment, offset, token
      });
      setSearchOffset(offset);
      setSearchTotal(total);
      setSearchResults(prev => append ? [...prev, ...exercises] : exercises);
    } catch (err) {
      console.error('Exercise fetch failed:', err);
    }
  };

  const searchExercises = async () => {
    if (!searchQuery.trim()) return;
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    await runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter });
  };

  const browseByMuscleFilter = async (value) => {
    setMuscleFilter(value);
    if (!value && !equipmentFilter) {
      if (searchQuery.trim()) await runSearch({});
      else { setSearchResults([]); setSearchTotal(0); }
      return;
    }
    const { category, subcategory } = value ? mapMuscleFilterToCategory(value) : {};
    await runSearch({ category, subcategory, equipment: equipmentFilter });
  };

  const browseByEquipmentFilter = async (value) => {
    setEquipmentFilter(value);
    if (!value && !muscleFilter) {
      if (searchQuery.trim()) await runSearch({});
      else { setSearchResults([]); setSearchTotal(0); }
      return;
    }
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    await runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: value });
  };

  const loadMoreResults = () => {
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter, offset: searchOffset + RESULTS_LIMIT, append: true });
  };

  // Clears the typed text but keeps any active muscle/equipment filter —
  // falls back to a plain browse of whatever filter is still selected.
  const clearSearch = () => {
    setSearchQuery('');
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    if (filter.category || filter.subcategory || equipmentFilter) {
      runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter });
    } else {
      setSearchResults([]);
      setSearchTotal(0);
    }
  };

  const handleSelectExercise = (exercise) => {
    setSelectedExercise(exercise);
    setMuscleOpen(false); setMuscleData(null); setMuscleErr('');
  };

  const toggleMuscles = async () => {
    if (muscleOpen) { setMuscleOpen(false); return; }
    setMuscleOpen(true);
    if (muscleData || muscleErr) return;
    try {
      const res = await fetch(`${API_BASE}/workouts/exercises/${selectedExercise.id}`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('ripfit_token')}` },
      });
      if (!res.ok) throw new Error('Could not load muscles');
      setMuscleData(await res.json());
    } catch {
      setMuscleErr('Could not load muscle data.');
    }
  };

  const handleAddExercise = () => {
    onAdd(selectedExercise, targets);
    setSelectedExercise(null);
    setTargets({ sets: '', reps: '', weight: '', duration: '', distance: '', pace: '', laps: '', lapDistance: '' });
    setSearchQuery('');
    setSearchResults([]);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        {!selectedExercise ? (
          <>
            <h3>Add Exercise</h3>
            <div className="search-box">
              <div className="search-input-wrapper">
                <input
                  type="text"
                  placeholder="Search exercises..."
                  autoFocus
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && searchExercises()}
                />
                {searchQuery && (
                  <button aria-label="Clear search" data-tooltip="Clear search" type="button" className="search-clear-x" onClick={clearSearch}>✕</button>
                )}
              </div>
              <button onClick={searchExercises}>Search</button>
            </div>
            
            <div className="filter-box">
              <div className="muscle-filter-pills">
                <button
                  className={`filter-pill ${showMuscleFilters ? 'active' : ''}`}
                  onClick={() => setShowMuscleFilters(v => !v)}
                >
                  Muscle {showMuscleFilters ? '▾' : '▸'}
                </button>
                <button
                  className={`filter-pill ${showEquipmentFilters ? 'active' : ''}`}
                  onClick={() => setShowEquipmentFilters(v => !v)}
                >
                  Equipment {showEquipmentFilters ? '▾' : '▸'}
                </button>
              </div>
            </div>
            {showMuscleFilters && (
              <MuscleFilterBar muscleFilter={muscleFilter} setMuscleFilter={browseByMuscleFilter} />
            )}
            {showEquipmentFilters && (
              <EquipmentFilterBar equipmentFilter={equipmentFilter} setEquipmentFilter={browseByEquipmentFilter} />
            )}

            <div className="search-results">
              {searchResults.map(ex => (
                <div key={ex.id} className="result-item" onClick={() => handleSelectExercise(ex)}>
                  <strong>{ex.name}</strong>
                  <span>{ex.category}{ex.subcategory ? ` › ${ex.subcategory}` : ''} • {ex.equipment_type}</span>
                </div>
              ))}
              {searchResults.length < searchTotal && (
                <button className="load-more-btn" onClick={loadMoreResults}>
                  Load more ({searchTotal - searchResults.length} remaining)
                </button>
              )}
            </div>
            <button onClick={onClose} className="close-btn">Close</button>
          </>
        ) : (
          <>
            <h3>Set Targets (Optional)</h3>
            <p><strong>{selectedExercise.name}</strong></p>
            <button
              type="button"
              className="aw-muscles-toggle"
              data-testid="aw-muscles-toggle"
              onClick={toggleMuscles}
            >
              Muscles {muscleOpen ? '▴' : '▸'}
            </button>
            {muscleOpen && (
              <div className="aw-muscles-panel" data-testid="aw-muscles-panel">
                {muscleErr ? <p className="exm-error">{muscleErr}</p>
                  : !muscleData ? <p className="admin-loading">Loading…</p>
                  : <MuscleDiagram primary={muscleData.muscles_primary} secondary={muscleData.muscles_secondary} exerciseName={muscleData.name} />}
              </div>
            )}
            <div className="target-form">
              {selectedExercise.category === 'Cardio' ? (
                <>
                  <input
                    {...TIME_INPUT_PROPS}
                    placeholder="Goal Duration (MM:SS)"
                    value={targets.duration}
                    onChange={(e) => setTargets({ ...targets, duration: formatTimeTyping(e.target.value) })}
                  />
                  <input
                    type="number" inputMode="decimal" min="0"
                    step="0.01"
                    placeholder="Goal Distance"
                    value={targets.distance}
                    onChange={(e) => setTargets({ ...targets, distance: e.target.value })}
                  />
                  <input
                    {...TIME_INPUT_PROPS}
                    placeholder="Goal Pace (MM:SS per mile)"
                    value={targets.pace}
                    onChange={(e) => setTargets({ ...targets, pace: formatTimeTyping(e.target.value) })}
                  />
                  {selectedExercise.subcategory === 'Swimming' && (
                    <>
                      <input
                        type="number" inputMode="numeric" min="0"
                        placeholder="Goal Laps"
                        value={targets.laps}
                        onChange={(e) => setTargets({ ...targets, laps: e.target.value })}
                      />
                      <input
                        type="number" inputMode="decimal" min="0"
                        step="0.1"
                        placeholder="Lap distance (m)"
                        value={targets.lapDistance}
                        onChange={(e) => setTargets({ ...targets, lapDistance: e.target.value })}
                      />
                    </>
                  )}
                </>
              ) : (
                <>
                  <input
                    type="number" min="0"
                    inputMode="numeric"
                    placeholder="Target Sets"
                    value={targets.sets}
                    onChange={(e) => setTargets({ ...targets, sets: e.target.value })}
                  />
                  <input
                    type="number" min="0"
                    inputMode="numeric"
                    placeholder="Target Reps"
                    value={targets.reps}
                    onChange={(e) => setTargets({ ...targets, reps: e.target.value })}
                  />
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="Weight (0 or blank = BW)"
                    value={targets.weight}
                    onChange={(e) => setTargets({ ...targets, weight: e.target.value })}
                  />
                </>
              )}
            </div>
            <button onClick={handleAddExercise} className="add-btn">Add Exercise</button>
            <button onClick={() => setSelectedExercise(null)} className="back-btn">Back</button>
          </>
        )}
      </div>
    </div>
  );
}

function ChangeExerciseModal({ onChange, onClose, currentExercise }) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searchOffset, setSearchOffset] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [selectedExercise, setSelectedExercise] = useState(null);
  const [reason, setReason] = useState('');
  const [muscleFilter, setMuscleFilter] = useState('');
  const [equipmentFilter, setEquipmentFilter] = useState('');
  const [showMuscleFilters, setShowMuscleFilters] = useState(false);
  const [showEquipmentFilters, setShowEquipmentFilters] = useState(false);
  const [targets, setTargets] = useState({
    sets: currentExercise?.template?.target_sets || '',
    reps: currentExercise?.template?.target_reps_max || currentExercise?.template?.target_reps_min || '',
    weight: ''
  });

  const token = localStorage.getItem('ripfit_token');

  const runSearch = async ({ category, subcategory, equipment, offset = 0, append = false } = {}) => {
    try {
      const { exercises, total } = await fetchExercisePage({
        q: searchQuery.trim(), category, subcategory, equipment, offset, token
      });
      setSearchOffset(offset);
      setSearchTotal(total);
      setSearchResults(prev => append ? [...prev, ...exercises] : exercises);
    } catch (err) {
      console.error('Exercise fetch failed:', err);
    }
  };

  const searchExercises = async () => {
    if (!searchQuery.trim()) return;
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    await runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter });
  };

  const browseByMuscleFilter = async (value) => {
    setMuscleFilter(value);
    if (!value && !equipmentFilter) {
      if (searchQuery.trim()) await runSearch({});
      else { setSearchResults([]); setSearchTotal(0); }
      return;
    }
    const { category, subcategory } = value ? mapMuscleFilterToCategory(value) : {};
    await runSearch({ category, subcategory, equipment: equipmentFilter });
  };

  const browseByEquipmentFilter = async (value) => {
    setEquipmentFilter(value);
    if (!value && !muscleFilter) {
      if (searchQuery.trim()) await runSearch({});
      else { setSearchResults([]); setSearchTotal(0); }
      return;
    }
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    await runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: value });
  };

  const loadMoreResults = () => {
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter, offset: searchOffset + RESULTS_LIMIT, append: true });
  };

  const clearSearch = () => {
    setSearchQuery('');
    const filter = muscleFilter ? mapMuscleFilterToCategory(muscleFilter) : {};
    if (filter.category || filter.subcategory || equipmentFilter) {
      runSearch({ category: filter.category, subcategory: filter.subcategory, equipment: equipmentFilter });
    } else {
      setSearchResults([]);
      setSearchTotal(0);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        {!selectedExercise ? (
          <>
            <h3>Change Exercise</h3>
            <div className="search-box">
              <div className="search-input-wrapper">
                <input
                  type="text"
                  placeholder="Search for replacement..."
                  autoFocus
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && searchExercises()}
                />
                {searchQuery && (
                  <button aria-label="Clear search" data-tooltip="Clear search" type="button" className="search-clear-x" onClick={clearSearch}>✕</button>
                )}
              </div>
              <button onClick={searchExercises}>Search</button>
            </div>
            
            <div className="filter-box">
              <div className="muscle-filter-pills">
                <button
                  className={`filter-pill ${showMuscleFilters ? 'active' : ''}`}
                  onClick={() => setShowMuscleFilters(v => !v)}
                >
                  Muscle {showMuscleFilters ? '▾' : '▸'}
                </button>
                <button
                  className={`filter-pill ${showEquipmentFilters ? 'active' : ''}`}
                  onClick={() => setShowEquipmentFilters(v => !v)}
                >
                  Equipment {showEquipmentFilters ? '▾' : '▸'}
                </button>
              </div>
            </div>
            {showMuscleFilters && (
              <MuscleFilterBar muscleFilter={muscleFilter} setMuscleFilter={browseByMuscleFilter} />
            )}
            {showEquipmentFilters && (
              <EquipmentFilterBar equipmentFilter={equipmentFilter} setEquipmentFilter={browseByEquipmentFilter} />
            )}
            
            <div className="search-results">
              {searchResults.map(ex => (
                <div key={ex.id} className="result-item" onClick={() => setSelectedExercise(ex)}>
                  <strong>{ex.name}</strong>
                  <span>{ex.category}{ex.subcategory ? ` › ${ex.subcategory}` : ''} • {ex.equipment_type}</span>
                </div>
              ))}
              {searchResults.length < searchTotal && (
                <button className="load-more-btn" onClick={loadMoreResults}>
                  Load more ({searchTotal - searchResults.length} remaining)
                </button>
              )}
            </div>
            <button onClick={onClose} className="close-btn">Cancel</button>
          </>
        ) : (
          <>
            <h3>Reason for Change (Optional)</h3>
            <p><strong>Replacing: {currentExercise?.exercise_name}</strong></p>
            {currentExercise?.template && (
              <div className="original-targets" style={{background: '#f5f5f5', padding: '8px 12px', borderRadius: '4px', marginBottom: '12px', fontSize: '0.9em', color: '#555'}}>
                <strong>Original targets:</strong> {currentExercise.template.target_sets || '?'} sets × {repRangeOf(currentExercise.template) || '?'} reps @ {currentExercise.template.target_weight ? `${currentExercise.template.target_weight} lbs` : 'BW'}
              </div>
            )}
            <p><strong>Replacing with: {selectedExercise.name}</strong></p>
            
            <div className="targets-input">
              <h4>Target Sets/Reps/Weight</h4>
              <div className="target-fields">
                <input
                  type="number" min="0"
                  inputMode="numeric"
                  placeholder="Sets"
                  value={targets.sets}
                  onChange={(e) => setTargets({ ...targets, sets: e.target.value })}
                />
                <input
                  type="number" min="0"
                  inputMode="numeric"
                  placeholder="Reps"
                  value={targets.reps}
                  onChange={(e) => setTargets({ ...targets, reps: e.target.value })}
                />
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="Weight (0 or blank = BW)"
                  value={targets.weight}
                  onChange={(e) => setTargets({ ...targets, weight: e.target.value })}
                />
              </div>
            </div>
            
            <textarea
              placeholder="E.g., shoulder pain, equipment unavailable..."
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows="4"
              className="reason-textarea"
            />
            <button onClick={() => onChange(selectedExercise, reason, targets)} className="add-btn">
              Confirm Change
            </button>
            <button onClick={() => setSelectedExercise(null)} className="back-btn">Back</button>
          </>
        )}
      </div>
    </div>
  );
}

// comment for refresh push on nov 25