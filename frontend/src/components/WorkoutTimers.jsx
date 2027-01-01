import { useState, useEffect, useRef } from 'react';
import { playBeep, scheduleCountdownBeeps, scheduleClickPattern, isTimerAudioEnabled, setTimerAudioEnabled, onTimerAudioChange, primeAudio } from './audioCues';
import './WorkoutTimers.css';
import ExerciseVideo from './ExerciseVideo';

// Phase 2-1: the video button's state (shown or hidden) and the male / female
// demo choice are remembered per user (users.exercise_video_visible /
// exercise_video_demo, PUT /users/me/preferences). Default: hidden.
let videoPrefsCache = null;            // { visible, demo } once loaded
let videoPrefsPromise = null;
function loadVideoPrefs() {
  if (videoPrefsCache) return Promise.resolve(videoPrefsCache);
  if (!videoPrefsPromise) {
    const tok = localStorage.getItem('ripfit_token');
    videoPrefsPromise = fetch(`${API_BASE}/users/me`, { headers: { Authorization: `Bearer ${tok}` } })
      .then(r => (r.ok ? r.json() : {}))
      .then(d => (videoPrefsCache = { visible: d.exercise_video_visible === true, demo: d.exercise_video_demo === 'female' ? 'female' : 'male' }))
      .catch(() => (videoPrefsCache = { visible: false, demo: 'male' }))
      .finally(() => { videoPrefsPromise = null; });
  }
  return videoPrefsPromise;
}
function saveVideoPref(patch) {
  videoPrefsCache = { ...(videoPrefsCache || { visible: false, demo: 'male' }), ...patch };
  const body = {};
  if ('visible' in patch) body.exercise_video_visible = patch.visible;
  if ('demo' in patch) body.exercise_video_demo = patch.demo;
  const tok = localStorage.getItem('ripfit_token');
  fetch(`${API_BASE}/users/me/preferences`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body),
  }).catch(() => {});
}

const DEFAULT_COOLDOWN = 60;

/**
 * Cooldown for an exercise before any user override: the routine's
 * cooldown_seconds, then a per-exercise rest_timer_seconds, then the user's
 * global default (Phase 3-1, users.rest_default_seconds), then 60s.
 * Shared with ActiveWorkout so the button label and the rest timer agree.
 */
export function baseCooldownFor(exercise, userRestDefault) {
  // ?? on the routine value: a deliberate 0s rest (set in the routine builder)
  // must stay 0 rather than fall through to the default.
  return exercise?.template?.cooldown_seconds
    ?? (exercise?.cooldown_seconds || exercise?.rest_timer_seconds || userRestDefault || DEFAULT_COOLDOWN);
}

function mmss(totalSeconds) {
  const s = Math.max(0, totalSeconds);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Integer input that lets the user clear and retype freely. Nothing is
 * enforced while typing; on blur an empty, non-integer or below-minimum value
 * snaps to `min`. (A `min` attribute plus clamping in onChange made clearing
 * the field impossible, so typing "20" produced "120".)
 */
function IntField({ label, value, min, onCommit }) {
  const [draft, setDraft] = useState(null);

  const commit = () => {
    if (draft === null) return;
    const n = Number(draft);
    onCommit(draft.trim() !== '' && Number.isInteger(n) && n >= min ? n : min);
    setDraft(null);
  };

  return (
    <label>{label}
      <input
        type="number" min="0"
        inputMode="numeric"
        value={draft ?? value}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
    </label>
  );
}

/** Persistent on/off switch for transition beeps, shown in every timer panel. */
function SoundToggle() {
  const [on, setOn] = useState(isTimerAudioEnabled);
  // Follows a "Turn on" tapped elsewhere (Start Set, Test sound; Phase 0B-2).
  useEffect(() => onTimerAudioChange(setOn), []);
  const toggle = () => {
    setTimerAudioEnabled(!on);
    setOn(!on);
  };
  return (
    <button
      type="button"
      className={`wt-sound-btn ${on ? 'on' : 'off'}`}
      onClick={toggle}
      aria-pressed={on}
      title="Beep at each timer transition"
    >
      {on ? '🔊 Sound: On' : '🔇 Sound: Off'}
    </button>
  );
}

// Per-second clicks (Phase 3-2): a tick every second of a timed phase. An
// option, so off by default; the timer Sound switch still silences every click.
const TIMER_CLICKS_KEY = 'ripfit_timer_clicks';

function isTimerClicksEnabled() {
  try { return localStorage.getItem(TIMER_CLICKS_KEY) === 'true'; } catch { return false; }
}

function setTimerClicksEnabled(on) {
  try { localStorage.setItem(TIMER_CLICKS_KEY, String(!!on)); } catch { /* storage unavailable */ }
}

/** Per-second click option, shown next to the Sound switch in timer panels. */
function ClicksToggle({ on, onToggle }) {
  return (
    <button
      type="button"
      className={`wt-sound-btn ${on ? 'on' : 'off'}`}
      onClick={onToggle}
      aria-pressed={on}
      data-testid="wt-clicks-btn"
      title="One click every second during timed phases"
    >
      {on ? 'Clicks: On' : 'Clicks: Off'}
    </button>
  );
}

export const TIMER_MODES = [
  { key: 'interval', label: 'Interval Timer', info: 'Work for a set duration, rest, repeat for a set number of rounds.' },
  { key: 'emom', label: 'EMOM', info: 'Complete a target number of reps every minute, on the minute.' },
  { key: 'amrap', label: 'AMRAP', info: 'Complete as many rounds as possible within a time cap.' },
  { key: 'tabata', label: 'Tabata', info: '8 rounds of 20 seconds work, 10 seconds rest.' },
];
const modeDef = key => TIMER_MODES.find(m => m.key === key);

/** ⓘ toggle: shows a one-line description inline beneath it (not a modal). */
function InfoToggle({ text, label }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button data-tooltip={`About ${label}`} type="button" className="wt-info-btn" onClick={() => setOpen(o => !o)}
        aria-expanded={open} aria-label={`About ${label}`}>ⓘ</button>
      {open && <p className="wt-info-text">{text}</p>}
    </>
  );
}

/** Panel title row: name, ⓘ (when the mode has a description), sound toggle. */
function PanelHead({ title, info, clicks }) {
  return (
    <div className="wt-panel-head">
      <div className="wt-panel-title-wrap">
        <h4 className="wt-panel-title">{title}</h4>
        {info && <InfoToggle text={info} label={title} />}
      </div>
      {clicks && <ClicksToggle on={clicks.on} onToggle={clicks.onToggle} />}
      <SoundToggle />
    </div>
  );
}

/**
 * Expands a mode config into an ordered list of phases.
 * Each phase: { label, seconds, round, kind } where kind is 'work' | 'rest'.
 */
function buildPhases(mode, cfg) {
  const phases = [];
  if (mode === 'interval') {
    for (let r = 1; r <= cfg.rounds; r++) {
      phases.push({ label: 'Work', seconds: cfg.work, round: r, kind: 'work' });
      if (cfg.rest > 0) phases.push({ label: 'Rest', seconds: cfg.rest, round: r, kind: 'rest' });
    }
  } else if (mode === 'tabata') {
    for (let r = 1; r <= 8; r++) {
      phases.push({ label: 'Work', seconds: 20, round: r, kind: 'work' });
      phases.push({ label: 'Rest', seconds: 10, round: r, kind: 'rest' });
    }
  } else if (mode === 'emom') {
    for (let r = 1; r <= cfg.minutes; r++) {
      phases.push({ label: `Minute ${r}`, seconds: 60, round: r, kind: 'work' });
    }
  } else if (mode === 'amrap') {
    phases.push({ label: 'AMRAP', seconds: cfg.minutes * 60, round: 1, kind: 'work' });
  }
  return phases;
}

/**
 * Countdown engine shared by every timer mode.
 *
 * Time comes from a wall-clock deadline, not accumulated ticks, so a
 * backgrounded tab resumes on the right second. Phase boundaries chain from
 * the previous deadline. Side effects (beep, onPhaseEnd) run in the interval
 * callback — never inside a state updater, which React may call twice.
 *
 * `phases` must be a stable reference (state), or null before setup.
 */
function useCountdown(phases, { onPhaseEnd, onComplete, clicksOn = false }) {
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [running, setRunning] = useState(false);
  const [finished, setFinished] = useState(false);
  const deadlineRef = useRef(null);
  const idxRef = useRef(0);
  const autoStartRef = useRef(false);
  const cbRef = useRef({ onPhaseEnd, onComplete });
  cbRef.current = { onPhaseEnd, onComplete };
  // Read inside the interval callback without adding clicksOn to the effect's
  // dependency list: toggling clicks mid-run must not restart the interval.
  const clicksOnRef = useRef(clicksOn);
  clicksOnRef.current = clicksOn;

  // A new phase list starts from its first phase — and runs straight away
  // when armed by `startWith` (the old code kept remaining at 0 here, so the
  // first phase was skipped the moment it started).
  useEffect(() => {
    const first = phases?.[0]?.seconds ?? 0;
    idxRef.current = 0;
    setPhaseIdx(0);
    setRemaining(first);
    setFinished(false);
    if (autoStartRef.current && phases?.length) {
      autoStartRef.current = false;
      deadlineRef.current = Date.now() + first * 1000;
      setRunning(true);
    } else {
      deadlineRef.current = null;
      setRunning(false);
    }
  }, [phases]);

  useEffect(() => {
    if (!running || finished || !phases?.length) return undefined;

    const id = setInterval(() => {
      if (deadlineRef.current === null) return;
      const left = Math.ceil((deadlineRef.current - Date.now()) / 1000);
      if (left > 0) {
        setRemaining(left);
        return;
      }

      // Phase boundary reached. With per-second clicks on, the next phase's
      // accent click marks the change instead of the transition beep.
      if (!clicksOnRef.current) playBeep({ frequency: 880 });   // no-op when timer audio is off
      if (navigator.vibrate) navigator.vibrate(150);

      const endedIdx = idxRef.current;
      cbRef.current.onPhaseEnd?.(phases[endedIdx], endedIdx);

      const nextIdx = endedIdx + 1;
      if (nextIdx >= phases.length) {
        deadlineRef.current = null;
        setRunning(false);
        setFinished(true);
        setRemaining(0);
        cbRef.current.onComplete?.();
        return;
      }
      idxRef.current = nextIdx;
      deadlineRef.current += phases[nextIdx].seconds * 1000;
      setPhaseIdx(nextIdx);
      setRemaining(Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000)));
    }, 250);

    return () => clearInterval(id);
  }, [running, finished, phases]);

  const start = () => {
    if (finished || !phases?.length) return;
    deadlineRef.current = Date.now() + remaining * 1000;
    setRunning(true);
  };

  const pause = () => {
    if (deadlineRef.current !== null) {
      setRemaining(Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000)));
    }
    deadlineRef.current = null;
    setRunning(false);
  };

  const reset = () => {
    deadlineRef.current = null;
    idxRef.current = 0;
    setRunning(false);
    setFinished(false);
    setPhaseIdx(0);
    setRemaining(phases?.[0]?.seconds ?? 0);
  };

  /** Stop here and treat the timer as complete (AMRAP / block "Finish"). */
  const finishNow = () => {
    if (deadlineRef.current !== null) {
      setRemaining(Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000)));
    }
    deadlineRef.current = null;
    setRunning(false);
    setFinished(true);
  };

  /** Arms an immediate start for the next phase list the caller sets. */
  const armStart = () => { autoStartRef.current = true; };

  return { phaseIdx, remaining, running, finished, start, pause, reset, finishNow, armStart };
}

/**
 * Setup + live view for one timer mode, rendered inline in the exercise card.
 *
 * Exercise mode: EMOM confirmations and Tabata intervals are written as
 * workout_sets through onLogSet as they happen; AMRAP logs its result at the
 * end. Block mode (no exercise yet): work is collected and handed to
 * onBlockComplete, which runs the "attach an exercise?" step.
 */
function TimerRunner({ mode, exerciseName, blockMode, setsBefore = 0, onClose, onLogSet, onAppendNote, onBlockComplete, onRunState }) {
  const [cfg, setCfg] = useState({ work: 30, rest: 30, rounds: 8, reps: 10, minutes: 10, movement: '' });
  const [phases, setPhases] = useState(null);
  const [hasStarted, setHasStarted] = useState(false);
  const [emomPending, setEmomPending] = useState([]);   // minutes awaiting yes/no
  const [emomDone, setEmomDone] = useState([]);         // confirmed minutes
  const [amrapRounds, setAmrapRounds] = useState(0);
  const [amrapFinalReps, setAmrapFinalReps] = useState('');
  const [amrapLogged, setAmrapLogged] = useState(false);
  const [tabataReps, setTabataReps] = useState({});     // round → reps typed
  const [tabataLog, setTabataLog] = useState([]);       // [{ round, reps }] completed
  const [intervalRounds, setIntervalRounds] = useState(0);
  const [logError, setLogError] = useState('');
  // Per-second clicks option (Phase 3-2), owned here so the engine and the
  // panel toggle share one source of truth. The whole schedule is built in
  // the Start tap (like the tempo track), never in an effect, so React's
  // double-invoked effects (StrictMode, dev) can't queue it twice.
  const [clicksOn, setClicksOn] = useState(isTimerClicksEnabled);
  const clickCtrlRef = useRef(null);
  const cancelClicks = () => { clickCtrlRef.current?.(); clickCtrlRef.current = null; };

  /** Seconds of the schedule gone by when the timer sits `remaining` into phase `phaseIdx`. */
  const elapsedFor = (phasesList, phaseIdx, remaining) => {
    const before = (phasesList || []).slice(0, phaseIdx).reduce((a, p) => a + p.seconds, 0);
    const phase = phasesList?.[phaseIdx];
    return before + (phase ? Math.max(0, phase.seconds - remaining) : 0);
  };

  /**
   * Queues one click per second of the whole phase list: a tick every second,
   * an accent on the first second of every phase but the first (the lead-in's
   * "go" beep marks that moment). `fromSecond` skips what already ran (a
   * resume); `startDelay` waits out a lead-in. Queued through the shared
   * look-ahead scheduler, so a long run doesn't queue thousands of nodes and
   * muting the Sound switch mid-run silences later clicks.
   */
  const scheduleWorkoutClicks = (phasesList, { fromSecond = 0, startDelay = 0 } = {}) => {
    cancelClicks();
    if (!isTimerClicksEnabled() || !phasesList?.length) return;
    const beats = [];
    let at = 0;
    phasesList.forEach((p, i) => {
      for (let s = 0; s < p.seconds; s++) {
        if (i === 0 && s === 0) continue;             // the lead-in's "go" covers it
        beats.push({ at: at + s, sound: s === 0 ? 'accent' : 'tick' });
      }
      at += p.seconds;
    });
    const remainingBeats = beats.filter(b => b.at >= fromSecond);
    const total = at - fromSecond;
    if (!remainingBeats.length || total <= 0) return;
    clickCtrlRef.current = scheduleClickPattern({
      beats: remainingBeats.map(b => ({ ...b, at: b.at - fromSecond })),
      cycleSeconds: total,
      cycles: 1,
      startDelay,
    });
  };

  const toggleClicks = () => {
    const next = !clicksOn;
    setClicksOn(next);
    setTimerClicksEnabled(next);
    if (!next) { cancelClicks(); return; }
    // Toggled on mid-run: queue the seconds still to come.
    if (timer.running && phases?.length && !timer.finished) {
      scheduleWorkoutClicks(phases, { fromSecond: elapsedFor(phases, timer.phaseIdx, timer.remaining) });
    }
  };
  const clicksProps = { on: clicksOn, onToggle: toggleClicks };
  // 3-2-1 lead-in before the first phase (Phase 3-2): seconds remaining, or
  // null when no lead-in is running. The beeps are scheduled once, inside
  // the Start tap, on the audio clock; this countdown follows them visually.
  const LEAD_IN_COUNT = 3;
  const [leadIn, setLeadIn] = useState(null);
  const tabataRepsRef = useRef(tabataReps);
  tabataRepsRef.current = tabataReps;
  // set_number = minute / interval number, offset by sets this exercise already
  // had when the timer started so the two never collide.
  const setBaseRef = useRef(setsBefore);

  const def = modeDef(mode);

  const record = async ({ ordinal, reps, setType }) => {
    if (blockMode) return;   // block work is written only once an exercise is attached
    try {
      await onLogSet({ set_number: setBaseRef.current + ordinal, reps, setType });
      setLogError('');
    } catch {
      setLogError('Could not save a set — check your connection.');
    }
  };

  const timer = useCountdown(phases, {
    clicksOn,
    onPhaseEnd: (phase) => {
      if (!phase) return;
      if (mode === 'emom') {
        setEmomPending(p => [...p, phase.round]);
      } else if (mode === 'tabata' && phase.kind === 'rest') {
        // An interval is complete once its rest ends, which leaves the 10 s
        // rest to type the rep count. 0 when nothing was entered.
        const reps = parseInt(tabataRepsRef.current[phase.round], 10) || 0;
        setTabataLog(l => [...l, { round: phase.round, reps }]);
        record({ ordinal: phase.round, reps, setType: 'tabata' });
      } else if (mode === 'interval' && phase.kind === 'work') {
        setIntervalRounds(n => n + 1);
      }
    },
  });

  const current = phases?.[timer.phaseIdx];

  // Run state for the tempo track tie-in (Phase 0B-1b): running or not, and
  // whether the current phase is work or rest. Nothing here changes the timer.
  const runStateRef = useRef(onRunState);
  runStateRef.current = onRunState;
  const isRunning = timer.running && !timer.finished;
  const phaseKind = current?.kind || null;
  useEffect(() => {
    runStateRef.current?.({ running: isRunning, kind: phaseKind, mode });
  }, [isRunning, phaseKind, timer.phaseIdx, mode]);
  useEffect(() => () => runStateRef.current?.({ running: false, kind: null, mode }), [mode]);

  const totalRounds = mode === 'tabata' ? 8 : mode === 'interval' ? cfg.rounds : mode === 'emom' ? cfg.minutes : 1;
  const amrapElapsed = mode === 'amrap' && phases ? cfg.minutes * 60 - timer.remaining : 0;

  const startTimer = () => {
    primeAudio();   // unlock audio inside the tap (iOS), for beeps and a tempo track
    // 3-2-1 lead-in: three ticks one second apart, then the "go" beep exactly
    // when the first phase begins (Phase 3-2). The visual countdown below
    // follows the same schedule.
    scheduleCountdownBeeps(LEAD_IN_COUNT);
    // Clicks (Phase 3-2) begin with the lead-in and run through every phase.
    scheduleWorkoutClicks(buildPhases(mode, cfg), { startDelay: LEAD_IN_COUNT });
    setLeadIn(LEAD_IN_COUNT);
  };

  // The visual lead-in: one number per second, then the run begins as the
  // "go" beep sounds. Cancelled by Reset / Close / Cancel, which set it to null.
  useEffect(() => {
    if (leadIn === null) return undefined;
    if (leadIn <= 0) {
      setLeadIn(null);
      setBaseRef.current = setsBefore;
      timer.armStart();
      setPhases(buildPhases(mode, cfg));   // new list → engine resets and starts
      setHasStarted(true);
      return undefined;
    }
    const id = setTimeout(() => setLeadIn(n => n - 1), 1000);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadIn]);

  // Anything still queued when the panel goes away (exercise change, tab
  // switch) is cancelled; Close and Reset cancel through their own handlers.
  useEffect(() => () => cancelClicks(), []);   // eslint-disable-line react-hooks/exhaustive-deps

  const pauseTimer = () => { cancelClicks(); timer.pause(); };

  const resumeTimer = () => {
    primeAudio();
    // Clicks resume with the seconds still to come in the schedule.
    if (clicksOn && phases?.length) {
      scheduleWorkoutClicks(phases, { fromSecond: elapsedFor(phases, timer.phaseIdx, timer.remaining) });
    }
    timer.start();
  };

  const finishTimer = () => { cancelClicks(); timer.finishNow(); };

  const resetTimer = () => {
    setLeadIn(null);
    cancelClicks();
    timer.reset();
    setHasStarted(false);
    setEmomPending([]);
    setEmomDone([]);
    setAmrapRounds(0);
    setAmrapFinalReps('');
    setAmrapLogged(false);
    setTabataReps({});
    setTabataLog([]);
    setIntervalRounds(0);
  };

  const closeTimer = () => {
    setLeadIn(null);
    cancelClicks();
    setHasStarted(false);
    onClose();
  };

  const confirmEmom = (minute, yes) => {
    setEmomPending(p => p.filter(m => m !== minute));
    if (!yes) return;
    setEmomDone(d => [...d, minute]);
    record({ ordinal: minute, reps: cfg.reps, setType: 'emom' });
  };

  const logAmrap = async () => {
    const partial = parseInt(amrapFinalReps, 10) || 0;
    const detail = `AMRAP ${mmss(amrapElapsed)}${cfg.movement ? ` (${cfg.movement})` : ''}: ${amrapRounds} round${amrapRounds === 1 ? '' : 's'} + ${partial} rep${partial === 1 ? '' : 's'}`;
    try {
      await onLogSet({ set_number: setBaseRef.current + 1, reps: amrapRounds, setType: 'amrap' });
      await onAppendNote?.(detail);
      setAmrapLogged(true);
      setLogError('');
    } catch {
      setLogError('Could not save the AMRAP result — try again.');
    }
  };

  /** Everything this block produced, for the attach step. */
  const blockSummary = () => {
    const sets = [];
    let detail = '';
    if (mode === 'emom') {
      emomDone.forEach(m => sets.push({ ordinal: m, reps: cfg.reps, setType: 'emom' }));
      detail = `${emomDone.length} of ${cfg.minutes} minutes confirmed at ${cfg.reps} reps`;
    } else if (mode === 'tabata') {
      tabataLog.forEach(t => sets.push({ ordinal: t.round, reps: t.reps, setType: 'tabata' }));
      const total = tabataLog.reduce((a, t) => a + t.reps, 0);
      detail = `${tabataLog.length} intervals${total ? `, ${total} reps` : ''}`;
    } else if (mode === 'interval') {
      for (let r = 1; r <= intervalRounds; r++) sets.push({ ordinal: r, reps: 0, setType: 'interval' });
      detail = `${intervalRounds} of ${cfg.rounds} rounds (${cfg.work}s work / ${cfg.rest}s rest)`;
    } else if (mode === 'amrap') {
      const partial = parseInt(amrapFinalReps, 10) || 0;
      sets.push({ ordinal: 1, reps: amrapRounds, setType: 'amrap' });
      detail = `${amrapRounds} rounds + ${partial} reps${cfg.movement ? ` (${cfg.movement})` : ''}`;
    }
    const elapsed = mode === 'amrap'
      ? amrapElapsed
      : (phases || []).slice(0, timer.finished ? phases.length : timer.phaseIdx).reduce((a, p) => a + p.seconds, 0);
    return { mode, label: def.label, sets, detail, elapsedSeconds: elapsed };
  };

  // ── Lead-in screen (Phase 3-2): 3-2-1 before the first phase ──
  if (leadIn !== null) {
    return (
      <div className="wt-panel" data-testid="wt-leadin">
        <PanelHead title={def.label} info={def.info} clicks={clicksProps} />
        <div className="wt-clock work">
          <div className="wt-clock-phase">Get ready</div>
          <div className="wt-clock-time" data-testid="wt-leadin-count">{leadIn > 0 ? leadIn : 'Go'}</div>
        </div>
        <div className="wt-panel-actions">
          <button className="wt-btn" onClick={closeTimer}>Cancel</button>
        </div>
      </div>
      );
  }

  // ── Setup screen ──
  if (!phases) {
    return (
      <div className="wt-panel">
        <PanelHead title={def.label} info={def.info} clicks={clicksProps} />
        {exerciseName && <p className="wt-panel-sub">{exerciseName}</p>}

        {mode === 'interval' && (
          <div className="wt-fields">
            <IntField label="Work (sec)" value={cfg.work} min={1}
              onCommit={v => setCfg(c => ({ ...c, work: v }))} />
            <IntField label="Rest (sec)" value={cfg.rest} min={0}
              onCommit={v => setCfg(c => ({ ...c, rest: v }))} />
            <IntField label="Rounds" value={cfg.rounds} min={1}
              onCommit={v => setCfg(c => ({ ...c, rounds: v }))} />
          </div>
        )}

        {mode === 'emom' && (
          <div className="wt-fields">
            <IntField label="Reps per minute" value={cfg.reps} min={1}
              onCommit={v => setCfg(c => ({ ...c, reps: v }))} />
            <IntField label="Total minutes" value={cfg.minutes} min={1}
              onCommit={v => setCfg(c => ({ ...c, minutes: v }))} />
          </div>
        )}

        {mode === 'amrap' && (
          <div className="wt-fields">
            <IntField label="Time cap (min)" value={cfg.minutes} min={1}
              onCommit={v => setCfg(c => ({ ...c, minutes: v }))} />
            <label className="wt-field-wide">Movements
              <input type="text" placeholder="e.g. 5 pull-ups, 10 push-ups, 15 squats"
                value={cfg.movement} onChange={e => setCfg({ ...cfg, movement: e.target.value })} />
            </label>
          </div>
        )}

        {mode === 'tabata' && (
          <p className="wt-fixed-note">Fixed protocol: 20s work / 10s rest × 8 rounds (4:00 total).</p>
        )}

        {!blockMode && (mode === 'emom' || mode === 'tabata') && (
          <p className="wt-fixed-note">
            {mode === 'emom' ? 'Each minute you confirm' : 'Each completed interval'} is logged as a set on this exercise.
          </p>
        )}

        <div className="wt-panel-actions">
          <button className="wt-btn wt-btn-primary" onClick={startTimer}>Start</button>
          <button className="wt-btn" onClick={closeTimer}>Cancel</button>
        </div>
      </div>
    );
  }

  const emomPrompt = emomPending[0];
  const tabataRound = current?.round;
  const tabataTotal = tabataLog.reduce((a, t) => a + t.reps, 0);
  const showBlockAttach = blockMode && timer.finished && emomPending.length === 0;

  // ── Running screen ──
  return (
    <div className="wt-panel">
      <PanelHead title={def.label} info={def.info} clicks={clicksProps} />
      {mode === 'amrap' && cfg.movement && <p className="wt-panel-sub">{cfg.movement}</p>}

      <div className={`wt-clock ${current?.kind === 'rest' ? 'rest' : 'work'} ${timer.finished ? 'done' : ''}`}>
        <div className="wt-clock-phase">{timer.finished ? 'Complete' : current?.label}</div>
        <div className="wt-clock-time">{mmss(timer.remaining)}</div>
        {mode !== 'amrap' && (
          <div className="wt-clock-round">Round {current?.round ?? totalRounds} of {totalRounds}</div>
        )}
        {mode === 'emom' && <div className="wt-clock-round">{cfg.reps} reps this minute</div>}
      </div>

      {mode === 'amrap' && (
        <div className="wt-amrap">
          <div className="wt-amrap-count">Rounds: <strong>{amrapRounds}</strong></div>
          {!timer.finished && (
            <div className="wt-amrap-buttons">
              <button aria-label="Remove a round" data-tooltip="Remove a round" className="wt-btn" onClick={() => setAmrapRounds(r => Math.max(0, r - 1))}>−</button>
              <button className="wt-btn wt-btn-primary" onClick={() => setAmrapRounds(r => r + 1)}>+ Round</button>
            </div>
          )}
          {timer.finished && (
            <div className="wt-amrap-final">
              <label>Final partial reps
                <input type="number" inputMode="numeric" min="0" value={amrapFinalReps}
                  disabled={amrapLogged}
                  onChange={e => setAmrapFinalReps(e.target.value)} />
              </label>
              {!blockMode && (
                amrapLogged
                  ? <p className="wt-logged">✓ Logged: {amrapRounds} rounds + {parseInt(amrapFinalReps, 10) || 0} reps</p>
                  : <button className="wt-btn wt-btn-primary" onClick={logAmrap}>Log result</button>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'emom' && emomPrompt !== undefined && (
        <div className="wt-prompt">
          <span>Completed {cfg.reps} reps in minute {emomPrompt}?</span>
          <div className="wt-prompt-actions">
            <button className="wt-btn wt-btn-primary" onClick={() => confirmEmom(emomPrompt, true)}>Yes</button>
            <button className="wt-btn" onClick={() => confirmEmom(emomPrompt, false)}>No</button>
          </div>
        </div>
      )}

      {mode === 'emom' && emomDone.length > 0 && (
        <p className="wt-panel-sub">
          Confirmed: {emomDone.length} / {cfg.minutes} minutes{!blockMode && ' — logged as sets'}
        </p>
      )}

      {mode === 'tabata' && !timer.finished && tabataRound && (
        <div className="wt-prompt">
          <label>Reps in interval {tabataRound}
            <input type="number" inputMode="numeric" min="0" value={tabataReps[tabataRound] ?? ''}
              onChange={e => setTabataReps({ ...tabataReps, [tabataRound]: e.target.value })} />
          </label>
        </div>
      )}

      {mode === 'tabata' && tabataLog.length > 0 && (
        <p className="wt-panel-sub wt-tabata-total">
          {tabataLog.length} interval{tabataLog.length === 1 ? '' : 's'} completed
          {tabataTotal > 0 && ` · ${tabataTotal} reps`}
          {!blockMode && ' — logged as sets'}
        </p>
      )}

      {logError && <p className="wt-error">{logError}</p>}

      {showBlockAttach ? (
        <BlockAttach
          summary={blockSummary()}
          onAttach={async (exercise) => { await onBlockComplete({ ...blockSummary(), exercise }); onClose(); }}
          onSkip={async () => { await onBlockComplete({ ...blockSummary(), exercise: null }); onClose(); }}
        />
      ) : (
        <div className="wt-panel-actions">
          {!timer.finished && (
            timer.running
              ? <button className="wt-btn" onClick={pauseTimer}>Pause</button>
              : <button className="wt-btn wt-btn-primary" onClick={hasStarted ? resumeTimer : startTimer}>
                  {hasStarted ? 'Resume' : 'Start'}
                </button>
          )}
          {!timer.finished && (mode === 'amrap' || blockMode) && (
            <button className="wt-btn" onClick={finishTimer} title="Stop now and record what you've done">
              Finish
            </button>
          )}
          <button className="wt-btn" onClick={resetTimer}>Reset</button>
          <button className="wt-btn" onClick={closeTimer}>Close</button>
        </div>
      )}
    </div>
  );
}

// ── Timer block: attach an exercise afterwards ─────────────────────────────

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';
const authJson = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${localStorage.getItem('ripfit_token')}`,
});

/**
 * "Attach an exercise to this block?" — search the database, type any name
 * (created as a user-generated exercise if it doesn't exist), or skip and keep
 * the block as a workout note.
 */
function BlockAttach({ summary, onAttach, onSkip }) {
  const [tab, setTab] = useState('search');   // 'search' | 'type'
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    setError('');
    try {
      const res = await fetch(`${API_BASE}/workouts/exercises/search?q=${encodeURIComponent(q)}&limit=20&offset=0`, {
        headers: authJson(),
      });
      const data = await res.json();
      setResults(data.exercises || []);
    } catch {
      setError('Search failed — try again.');
    }
  };

  const attach = async (exercise) => {
    setBusy(true);
    setError('');
    try {
      await onAttach(exercise);
    } catch (err) {
      setError(err.message || 'Could not attach the exercise.');
      setBusy(false);
    }
  };

  const attachTyped = async () => {
    const name = typed.trim();
    if (!name) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/workouts/exercises/find-or-create`, {
        method: 'POST',
        headers: authJson(),
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not create the exercise');
      await onAttach(data);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="wt-attach">
      <p className="wt-attach-title">Attach an exercise to this block?</p>
      <p className="wt-panel-sub">{summary.label} · {mmss(summary.elapsedSeconds)} · {summary.detail}</p>

      <div className="wt-attach-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'search'} className={tab === 'search' ? 'active' : ''}
          onClick={() => setTab('search')}>Search</button>
        <button role="tab" aria-selected={tab === 'type'} className={tab === 'type' ? 'active' : ''}
          onClick={() => setTab('type')}>Type a name</button>
      </div>

      {tab === 'search' ? (
        <>
          <div className="wt-attach-row">
            <input type="text" placeholder="Search exercises…" value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && search()} />
            <button className="wt-btn wt-btn-sm" onClick={search} disabled={!query.trim()}>Search</button>
          </div>
          {results && (
            <ul className="wt-attach-results">
              {results.length === 0 && <li className="wt-panel-sub">No matches — try “Type a name”.</li>}
              {results.map(ex => (
                <li key={ex.id}>
                  <button disabled={busy} onClick={() => attach(ex)}>
                    <strong>{ex.name}</strong> <span>{ex.category}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <div className="wt-attach-row">
          <input type="text" placeholder="e.g. Sandbag carry" value={typed}
            onChange={e => setTyped(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && attachTyped()} />
          <button className="wt-btn wt-btn-sm wt-btn-primary" onClick={attachTyped} disabled={!typed.trim() || busy}>
            Attach
          </button>
        </div>
      )}

      {error && <p className="wt-error">{error}</p>}

      <button className="wt-btn wt-attach-skip" disabled={busy} onClick={async () => { setBusy(true); await onSkip(); }}>
        Skip — save as a workout note
      </button>
    </div>
  );
}

/**
 * Inline timer inside the exercise card (5d): a mode selector that collapses
 * into the chosen timer. `blockMode` runs it without an exercise (5e).
 */
export function InlineTimer({ exerciseName, blockMode = false, setsBefore = 0, onClose, onLogSet, onAppendNote, onBlockComplete, onRunState, onStartBlock }) {
  const [mode, setMode] = useState(null);

  if (!mode) {
    return (
      <div className="wt-inline">
        <div className="wt-panel">
          <PanelHead title={blockMode ? 'Timer Block' : 'Timer Modes'} />
          <p className="wt-panel-sub">
            {blockMode ? 'Run a timer first — attach an exercise when it ends.' : exerciseName}
          </p>
          <div className="wt-mode-grid">
            {TIMER_MODES.map(m => (
              <div key={m.key} className="wt-mode-cell">
                <div className="wt-mode-row">
                  <button className="wt-mode-btn" onClick={() => setMode(m.key)}>{m.label}</button>
                  <InfoToggle text={m.info} label={m.label} />
                </div>
              </div>
            ))}
          </div>
          {/* Phase 1A-1: the card's separate "Start Timer Block" button was
              merged into Timers. A timer block runs without an exercise and
              asks which one to attach when it ends. */}
          {!blockMode && onStartBlock && (
            <div className="wt-panel-actions">
              <button className="wt-btn" onClick={onStartBlock}>Timer block (pick exercise after)</button>
            </div>
          )}
          <div className="wt-panel-actions">
            <button className="wt-btn" onClick={onClose}>Close</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wt-inline">
      <TimerRunner
        mode={mode}
        exerciseName={exerciseName}
        blockMode={blockMode}
        setsBefore={setsBefore}
        onClose={onClose}
        onLogSet={onLogSet}
        onAppendNote={onAppendNote}
        onBlockComplete={onBlockComplete}
        onRunState={onRunState}
      />
    </div>
  );
}

/** Inline demo video player — male/female toggle when both URLs exist. */
function VideoPanel({ exercise, demo, onDemoChange, onClose }) {
  const male = exercise.video_url_male;
  const female = exercise.video_url_female;
  // The remembered choice when both demos exist; otherwise whichever exists.
  const which = male && female ? demo : (male ? 'male' : 'female');
  const src = which === 'male' ? male : female;

  return (
    <div className="wt-video" data-testid="wt-video">
      <div className="wt-video-bar">
        {male && female && (
          <div className="wt-video-toggle" role="group" aria-label="Demo">
            <button className={which === 'male' ? 'active' : ''} onClick={() => onDemoChange('male')}>Male</button>
            <button className={which === 'female' ? 'active' : ''} onClick={() => onDemoChange('female')}>Female</button>
          </div>
        )}
        <button className="wt-btn wt-btn-sm" onClick={onClose}>Hide</button>
      </div>
      <ExerciseVideo className="wt-video-player" src={src} title={`${exercise.exercise_name || exercise.name || 'Exercise'} demo`} />
    </div>
  );
}

/**
 * Compact toolbar rendered inside the active workout: cooldown length, timer
 * modes, and the demo video toggle.
 *
 * The cooldown override is owned by the parent (WorkoutInProgress) so the rest
 * timer it starts after each set uses the same value. It lasts until the
 * exercise changes and is never written back to routine_exercises.
 */
export default function WorkoutTimerBar({ exercise, cooldownOverride, onCooldownOverrideChange, timerOpen, onToggleTimer, userRestDefault }) {
  // Remembered per user (Phase 2-1), so it no longer resets on each exercise.
  const [showVideo, setShowVideo] = useState(videoPrefsCache?.visible ?? false);
  const [demo, setDemo] = useState(videoPrefsCache?.demo ?? 'male');
  const [editingCooldown, setEditingCooldown] = useState(false);

  useEffect(() => {
    let live = true;
    loadVideoPrefs().then(p => { if (live) { setShowVideo(p.visible); setDemo(p.demo); } });
    return () => { live = false; };
  }, []);
  const toggleVideo = () => { const next = !showVideo; setShowVideo(next); saveVideoPref({ visible: next }); };
  const chooseDemo = d => { setDemo(d); saveVideoPref({ demo: d }); };

  const effectiveCooldown = cooldownOverride ?? baseCooldownFor(exercise, userRestDefault);
  const hasVideo = !!(exercise?.video_url_male || exercise?.video_url_female);

  if (!exercise?.id) return null;

  return (
    <div className="wt-bar-wrap">
      <div className="wt-bar">
        <button className={`wt-bar-btn ${timerOpen ? 'active' : ''}`} onClick={onToggleTimer} aria-expanded={!!timerOpen}>
          ⏱ Timers
        </button>

        {editingCooldown ? (
          <span className="wt-bar-cooldown-edit">
            <input
              type="number" inputMode="numeric"
              min="0"
              autoFocus
              value={effectiveCooldown}
              onChange={e => onCooldownOverrideChange(Math.max(0, parseInt(e.target.value) || 0))}
              onBlur={() => setEditingCooldown(false)}
              onKeyDown={e => { if (e.key === 'Enter') setEditingCooldown(false); }}
            />
            <span>s</span>
          </span>
        ) : (
          <button
            className={`wt-bar-btn ${cooldownOverride !== null ? 'overridden' : ''}`}
            onClick={() => setEditingCooldown(true)}
            title="Cooldown for this exercise — not saved to the routine"
          >
            Cooldown {effectiveCooldown}s
          </button>
        )}

        {hasVideo && (
          <button className={`wt-bar-btn ${showVideo ? 'active' : ''}`} onClick={toggleVideo} aria-expanded={showVideo} data-testid="wt-video-btn">
            {showVideo ? '▼ Video' : '▶ Video'}
          </button>
        )}
      </div>

      {showVideo && hasVideo && (
        <VideoPanel exercise={exercise} demo={demo} onDemoChange={chooseDemo} onClose={() => { setShowVideo(false); saveVideoPref({ visible: false }); }} />
      )}

    </div>
  );
}
