import { useState, useEffect, useRef } from 'react';
import SortableList, { newRowKey } from './SortableList';
import { TempoEditor, OverloadEditor, weekTargetsToRows, rowsToWeekTargets } from './RoutineExerciseExtras';
import { useUserPrefs } from '../contexts/UserPrefsContext';
import { reindexSupersets, supersetLabel } from '../utils/repRange';
import './RoutineBuilder.css';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

const numOrNull = v => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * Normalises a routine exercise (from the API or a caller) into editor state:
 * a stable _key for drag reordering, plus overload/tempo fields with defaults.
 * Numeric columns arrive from Postgres as strings ("5", "140.00").
 */
function toEditorExercise(ex) {
  return {
    _key: newRowKey(),
    exercise_id: ex.exercise_id,
    name: ex.name ?? ex.exercise_name,
    category: ex.category,
    target_sets: ex.target_sets ?? '',
    target_reps_min: ex.target_reps_min ?? '',
    target_reps_max: ex.target_reps_max ?? '',
    target_weight: ex.target_weight ?? '',
    target_rpe: ex.target_rpe ?? '',
    cooldown_seconds: ex.cooldown_seconds ?? '',
    role: ex.role ?? null,
    superset_group: ex.superset_group ?? null,
    notes: ex.notes || '',
    overload_strategy: ex.overload_strategy || 'none',
    overload_increment: ex.overload_increment ?? '',
    overload_schedule: ex.overload_schedule || 'linear',
    overload_week_rows: weekTargetsToRows(ex.overload_week_targets),
    tempo_eccentric: numOrNull(ex.tempo_eccentric),
    tempo_pause: numOrNull(ex.tempo_pause),
    tempo_concentric: numOrNull(ex.tempo_concentric),
  };
}

/** "" when blank, else the integer the field holds (null when not a whole number ≥ 1). */
const wholeOrBlank = raw => {
  const t = String(raw ?? '').trim();
  if (t === '') return '';
  return /^\d+$/.test(t) && parseInt(t, 10) >= 1 ? parseInt(t, 10) : null;
};

/**
 * Full-catalog exercise picker for a circuit movement (Steve 12/31/26:
 * "anything could be a circuit" — the picker searches the whole exercise
 * catalog, not just the exercises already on the routine). Type to search,
 * pick a result to link the exercise, or leave blank for a free-text
 * movement. `onSelect` receives { exercise_id, exercise_name } or null when
 * cleared.
 */
function MovementPicker({ exerciseId, exerciseName, ariaLabel, onSelect }) {
  const token = localStorage.getItem('ripfit_token');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [open, setOpen] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => {
      fetch(
        query.trim()
          ? `${API_BASE}/workouts/exercises/search?q=${encodeURIComponent(query.trim())}&limit=20`
          : `${API_BASE}/workouts/exercises/browse?limit=20`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
        .then(r => (r.ok ? r.json() : null))
        .then(d => setResults(d?.exercises || []))
        .catch(() => setResults([]));
    }, 150);
    return () => clearTimeout(t);
  }, [query, open, token]);

  // Click outside closes the dropdown.
  useEffect(() => {
    if (!open) return undefined;
    const away = e => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const pick = ex => {
    onSelect(ex ? { exercise_id: String(ex.id), exercise_name: ex.name } : null);
    setQuery('');
    setOpen(false);
  };

  return (
    <div className="rb-move-picker" ref={boxRef}>
      <input
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        placeholder={exerciseId ? (exerciseName || 'Linked exercise') : 'Search catalog… (blank = free-text)'}
        value={open ? query : (exerciseId ? (exerciseName || '') : '')}
        onFocus={() => setOpen(true)}
        onChange={e => { setQuery(e.target.value); setOpen(true); }}
        onKeyDown={e => e.key === 'Escape' && setOpen(false)}
      />
      {exerciseId && !open && (
        <button type="button" className="rb-move-picker-clear" aria-label={`${ariaLabel} clear`}
          onClick={() => onSelect(null)}>✕</button>
      )}
      {open && (
        <div className="rb-move-picker-results" role="listbox">
          {results.length === 0 && <div className="rb-move-picker-empty">No matches</div>}
          {results.map(ex => (
            <div key={ex.id} role="option" aria-selected={String(ex.id) === String(exerciseId)}
              className={`rb-move-picker-option ${String(ex.id) === String(exerciseId) ? 'is-selected' : ''}`}
              onClick={() => pick(ex)}>
              <span>{ex.name}</span>
              <span className="rb-move-picker-meta">{ex.category}</span>
            </div>
          ))}
          <div role="option" aria-selected={!exerciseId}
            className={`rb-move-picker-option rb-move-picker-free ${!exerciseId ? 'is-selected' : ''}`}
            onClick={() => pick(null)}>
            (free-text movement)
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Full-page routine builder, used for both create and edit (Patch 001).
 * Rendered in place of the hub; `layer` wraps it in a full-screen layer for
 * callers that must stay mounted underneath (Exercise Browser).
 */
export default function RoutineBuilder({ initialExercises, existingRoutine, onClose, onSaved, onDeleted, layer = false }) {
  const isEditing = !!existingRoutine;

  const [name, setName] = useState(existingRoutine?.name || '');
  const [description, setDescription] = useState(existingRoutine?.description || '');
  const [exercises, setExercises] = useState(
    () => (existingRoutine?.exercises || initialExercises || []).map(toEditorExercise)
  );
  const { prefs } = useUserPrefs();
  // Tempo templates: null until first needed, then shared by every row.
  const [tempoTemplates, setTempoTemplates] = useState(null);
  const [templatesRequested, setTemplatesRequested] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [armsExpanded, setArmsExpanded] = useState(false);
  const [subcategoryFilter, setSubcategoryFilter] = useState('');
  const [searchOffset, setSearchOffset] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [error, setError] = useState('');
  // Superset multi-select: keys of the rows currently selected.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  // Steve 12/31/26 (warm-up sections): when set, exercises added from the
  // picker are tagged warm-up / cool-down as they land, so a whole section
  // can be entered in one go. Sticky until toggled off or switched.
  const [addRole, setAddRole] = useState(null);

  // Circuits on the routine (Phase 1A-1): editor rows kept beside the
  // exercises; server ids are tracked so saving can update or remove in
  // place. Loaded once when editing; synced through the circuits API right
  // after the routine itself saves.
  const [circuits, setCircuits] = useState([]);
  const circuitIdsAtLoad = useRef(null);
  // Id of a routine created by this builder session, so a failed circuit sync
  // can be retried with a PUT instead of duplicating the routine.
  const createdRoutineId = useRef(null);

  const token = localStorage.getItem('ripfit_token');

  // Load the routine's existing circuits once when editing.
  useEffect(() => {
    if (!isEditing) return undefined;
    let cancelled = false;
    fetch(`${API_BASE}/routines/${existingRoutine.id}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled || !d) return;
        circuitIdsAtLoad.current = new Set((d.circuits || []).map(c => c.id));
        setCircuits((d.circuits || []).map(c => ({
          _key: newRowKey(), id: c.id, name: c.name, logging_mode: c.logging_mode,
          rounds: c.rounds ?? '',
          movements: (c.movements || []).map(m => ({
            _key: newRowKey(), id: m.id, exercise_id: m.exercise_id ?? '',
            exercise_name: m.exercise_name || '',
            name: m.name || '', target_reps: m.target_reps ?? '',
          })),
        })));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isEditing, existingRoutine?.id, token]);

  const addCircuit = () => setCircuits(prev => [
    ...prev, { _key: newRowKey(), id: null, name: '', logging_mode: 'completion', rounds: '', movements: [] },
  ]);
  const updateCircuit = (idx, patch) => setCircuits(prev => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  const removeCircuit = (idx) => setCircuits(prev => prev.filter((_, i) => i !== idx));
  const addMovement = (idx) => setCircuits(prev => prev.map((c, i) => (
    i === idx ? { ...c, movements: [...c.movements, { _key: newRowKey(), id: null, exercise_id: '', exercise_name: '', name: '', target_reps: '' }] } : c
  )));
  const updateMovement = (cIdx, mIdx, patch) => setCircuits(prev => prev.map((c, i) => (
    i === cIdx ? { ...c, movements: c.movements.map((m, j) => (j === mIdx ? { ...m, ...patch } : m)) } : c
  )));
  const removeMovement = (cIdx, mIdx) => setCircuits(prev => prev.map((c, i) => (
    i === cIdx ? { ...c, movements: c.movements.filter((_, j) => j !== mIdx) } : c
  )));

  /** Persists the circuit editor after the routine itself saved.
   *  Steve 1/1/27: circuits must not fail silently. Returns how many circuits
   *  failed; newly created circuits get their server ids written back into
   *  state so pressing Save again updates them instead of duplicating. */
  const syncCircuits = async (routineId) => {
    const jsonHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    // Removals: circuits that existed at load but are gone from the editor.
    const keepIds = new Set(circuits.map(c => c.id).filter(Boolean));
    for (const id of circuitIdsAtLoad.current || []) {
      if (!keepIds.has(id)) {
        await fetch(`${API_BASE}/circuits/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
      }
    }
    let failed = 0;
    const newIds = new Map(); // _key -> created circuit id
    for (const c of circuits) {
      const body = {
        name: c.name.trim(),
        logging_mode: c.logging_mode,
        rounds: String(c.rounds ?? '').trim() !== '' ? parseInt(c.rounds, 10) : null,
        movements: c.movements.map((m, i) => ({
          ...(m.id ? { id: m.id } : {}),
          exercise_id: m.exercise_id === '' ? null : Number(m.exercise_id),
          name: m.name?.trim() || null,
          order_index: i + 1,
          target_reps: String(m.target_reps ?? '').trim() !== '' ? parseInt(m.target_reps, 10) : null,
        })),
      };
      try {
        if (c.id) {
          const r = await fetch(`${API_BASE}/circuits/${c.id}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(body) });
          if (!r.ok) failed++;
        } else {
          const r = await fetch(`${API_BASE}/circuits`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ routine_id: routineId, ...body }) });
          if (!r.ok) { failed++; continue; }
          const d = await r.json();
          if (d?.circuit?.id) newIds.set(c._key, d.circuit.id);
        }
      } catch (_) {
        failed++;
      }
    }
    if (newIds.size > 0) {
      setCircuits(prev => prev.map(c => (newIds.has(c._key) ? { ...c, id: newIds.get(c._key) } : c)));
    }
    circuitIdsAtLoad.current = null;
    return failed;
  };

  const RESULTS_LIMIT = 100;

  const searchExercises = async (cat = categoryFilter, subcat = subcategoryFilter, newOffset = 0, append = false) => {
    const q = searchQuery.trim();
    if (!q && !cat) {
      setSearchResults([]);
      setSearchTotal(0);
      return;
    }
    try {
      let url;
      if (q) {
        url = `${API_BASE}/workouts/exercises/search?q=${encodeURIComponent(q)}&limit=${RESULTS_LIMIT}&offset=${newOffset}`;
      } else {
        const params = new URLSearchParams({ limit: RESULTS_LIMIT, offset: newOffset });
        if (cat) params.set('category', cat);
        if (subcat) params.set('subcategory', subcat);
        url = `${API_BASE}/workouts/exercises/browse?${params}`;
      }
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      let results = data.exercises || [];
      // If both a text query and a category pill are active, narrow client-side
      if (q && cat) {
        results = results.filter(ex => ex.category === cat && (!subcat || ex.subcategory === subcat));
      }
      setSearchOffset(newOffset);
      setSearchTotal(data.total ?? results.length);
      setSearchResults(prev => append ? [...prev, ...results] : results);
    } catch (err) {
      console.error('Search failed:', err);
    }
  };

  const loadMoreResults = () => {
    searchExercises(categoryFilter, subcategoryFilter, searchOffset + RESULTS_LIMIT, true);
  };

  const handleCategoryClick = (cat) => {
    if (cat === 'Arms') {
      const expanding = !armsExpanded;
      setArmsExpanded(expanding);
      setCategoryFilter('Arms');
      setSubcategoryFilter('');
      searchExercises('Arms', '');
    } else {
      const newCat = cat === categoryFilter ? '' : cat;
      setCategoryFilter(newCat);
      setSubcategoryFilter('');
      setArmsExpanded(false);
      searchExercises(newCat, '');
    }
  };

  const handleSubcategoryClick = (sub) => {
    setSubcategoryFilter(sub);
    setCategoryFilter('Arms');
    searchExercises('Arms', sub);
  };

  const loadTemplates = async () => {
    if (templatesRequested) return;
    setTemplatesRequested(true);
    try {
      const res = await fetch(`${API_BASE}/users/me/tempo-templates`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      setTempoTemplates(data.templates || []);
    } catch (err) {
      console.error('Failed to load tempo templates:', err);
      setTempoTemplates([]);
    }
  };

  const addExercise = (ex) => {
    setExercises(prev => [
      ...prev,
      toEditorExercise({ exercise_id: ex.id, name: ex.name, category: ex.category, role: addRole }),
    ]);
    setSearchResults([]);
    setSearchQuery('');
  };

  const removeExercise = (idx) => {
    const key = exercises[idx]?._key;
    setExercises(prev => reindexSupersets(prev.filter((_, i) => i !== idx)));
    setSelectedKeys(prev => { const next = new Set(prev); next.delete(key); return next; });
  };

  // ── Supersets ──
  const toggleSelected = (key) => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const exitSelectMode = () => { setSelectMode(false); setSelectedKeys(new Set()); };

  // Selected rows become one group and are pulled together at the first
  // selected row's position, so a superset is always contiguous in order.
  const linkSelected = () => {
    setExercises(prev => {
      const picked = prev.filter(ex => selectedKeys.has(ex._key));
      if (picked.length < 2) return prev;
      const firstIdx = prev.findIndex(ex => selectedKeys.has(ex._key));
      const used = prev.filter(ex => !selectedKeys.has(ex._key)).map(ex => ex.superset_group || 0);
      const group = Math.max(0, ...used) + 1;
      const rest = prev.filter(ex => !selectedKeys.has(ex._key));
      const insertAt = prev.slice(0, firstIdx).filter(ex => !selectedKeys.has(ex._key)).length;
      rest.splice(insertAt, 0, ...picked.map(ex => ({ ...ex, superset_group: group })));
      return reindexSupersets(rest);
    });
    exitSelectMode();
  };

  const unlinkSelected = () => {
    setExercises(prev => reindexSupersets(
      prev.map(ex => (selectedKeys.has(ex._key) ? { ...ex, superset_group: null } : ex))
    ));
    exitSelectMode();
  };

  // Bulk warm-up / cool-down tagging (Steve item 4): several rows at once.
  const setRoleForSelected = role => {
    setExercises(prev => prev.map(ex => (selectedKeys.has(ex._key) ? { ...ex, role } : ex)));
    exitSelectMode();
  };

  const selectedCount = selectedKeys.size;
  const selectedHasGroup = exercises.some(ex => selectedKeys.has(ex._key) && ex.superset_group != null);

  const moveExercise = (idx, direction) => {
    setExercises(prev => {
      const next = [...prev];
      const swapIdx = idx + direction;
      if (swapIdx < 0 || swapIdx >= next.length) return prev;
      [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
      return reindexSupersets(next);
    });
  };

  const updateExerciseField = (idx, field, value) => {
    setExercises(prev => prev.map((ex, i) => i === idx ? { ...ex, [field]: value } : ex));
  };

  const updateExercise = (idx, patch) => {
    setExercises(prev => prev.map((ex, i) => i === idx ? { ...ex, ...patch } : ex));
  };

  // Drag reorder: move one row from `from` to `to`.
  const moveExerciseTo = (from, to) => {
    setExercises(prev => {
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return reindexSupersets(next);
    });
  };

  const handleSave = async () => {
    if (!name.trim()) {
      setError('Routine name is required.');
      return;
    }
    if (exercises.length === 0) {
      setError('Add at least one exercise.');
      return;
    }

    // Targets are optional, but anything entered must be sane. Sets/reps are
    // positive integers; weight is a positive number or blank.
    for (const [i, ex] of exercises.entries()) {
      const label = ex.name || `Exercise ${i + 1}`;

      if (wholeOrBlank(ex.target_sets) === null) {
        setError(`${label}: sets must be a whole number of 1 or more.`);
        return;
      }
      const repsMin = wholeOrBlank(ex.target_reps_min);
      const repsMax = wholeOrBlank(ex.target_reps_max);
      if (repsMin === null || repsMax === null) {
        setError(`${label}: reps must be whole numbers of 1 or more.`);
        return;
      }
      if (repsMin !== '' && repsMax !== '' && repsMax < repsMin) {
        setError(`${label}: max reps must be at least min reps.`);
        return;
      }
      const restRaw = String(ex.cooldown_seconds ?? '').trim();
      if (restRaw !== '' && (!/^\d+$/.test(restRaw))) {
        setError(`${label}: rest must be a whole number of seconds.`);
        return;
      }

      const weightRaw = String(ex.target_weight ?? '').trim();
      if (weightRaw !== '') {
        const weight = Number(weightRaw);
        if (!Number.isFinite(weight) || weight <= 0) {
          setError(`${label}: weight must be a positive number, or left blank.`);
          return;
        }
      }

      // RPE target (migration 035): whole number 1–11, or blank. Same range
      // the DB CHECK and the server validator (V.rpeTarget) enforce.
      const rpeRaw = String(ex.target_rpe ?? '').trim();
      if (rpeRaw !== '') {
        const rpe = Number(rpeRaw);
        if (!Number.isInteger(rpe) || rpe < 1 || rpe > 11) {
          setError(`${label}: RPE target must be a whole number from 1 to 11, or left blank.`);
          return;
        }
      }

      if (ex.overload_strategy && ex.overload_strategy !== 'none') {
        const wholeOnly = ex.overload_strategy !== 'weight';
        const unit = ex.overload_strategy;
        const incRaw = String(ex.overload_increment ?? '').trim();
        if (incRaw !== '') {
          const inc = Number(incRaw);
          if (!Number.isFinite(inc) || inc <= 0 || (wholeOnly && !Number.isInteger(inc))) {
            setError(`${label}: overload increment must be a positive ${wholeOnly ? 'whole number' : 'number'} of ${unit}, or blank to use the program default.`);
            return;
          }
        }
        if (ex.overload_schedule === 'custom') {
          for (const r of ex.overload_week_rows || []) {
            if (r.value === '' || r.value === null) continue;
            const v = Number(r.value);
            if (!Number.isFinite(v) || v < 0 || (wholeOnly && !Number.isInteger(v))) {
              setError(`${label}: week ${r.week} increment must be ${wholeOnly ? 'a whole number' : 'a number'} of 0 or more.`);
              return;
            }
          }
        }
      }
    }

    // Circuits: a name is required; rounds and per-movement reps are optional
    // whole numbers; every movement needs an exercise or a free-text name.
    for (const [i, c] of circuits.entries()) {
      const label = c.name.trim() || `Circuit ${i + 1}`;
      if (!c.name.trim()) {
        setError(`Circuit ${i + 1}: give the circuit a name.`);
        return;
      }
      const roundsRaw = String(c.rounds ?? '').trim();
      if (roundsRaw !== '' && (!/^\d+$/.test(roundsRaw) || Number(roundsRaw) < 1)) {
        setError(`${label}: rounds must be a whole number of 1 or more, or blank.`);
        return;
      }
      if (!c.movements.length) {
        setError(`${label}: add at least one movement.`);
        return;
      }
      for (const [j, m] of c.movements.entries()) {
        if (!m.exercise_id && !String(m.name ?? '').trim()) {
          setError(`${label}: movement ${j + 1} needs an exercise or a name.`);
          return;
        }
        const repsRaw = String(m.target_reps ?? '').trim();
        if (repsRaw !== '' && !/^\d+$/.test(repsRaw)) {
          setError(`${label}: movement ${j + 1} reps must be a whole number, or blank.`);
          return;
        }
      }
    }

    setError('');
    setSaving(true);

    try {
      // Retry-safe (Steve 1/1/27): if a circuit sync failed, the builder stays
      // open but the routine itself already saved — remember the created id so
      // a retry updates it instead of creating a second routine.
      const routineId = isEditing ? existingRoutine.id : createdRoutineId.current;
      const url = routineId ? `${API_BASE}/routines/${routineId}` : `${API_BASE}/routines`;
      const method = routineId ? 'PUT' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          exercises: reindexSupersets(exercises).map((ex, idx) => {
            const overloadOn = ex.overload_strategy && ex.overload_strategy !== 'none';
            // Only Min filled → single target (max = min); likewise only Max.
            const repsMin = ex.target_reps_min !== '' ? parseInt(ex.target_reps_min) : null;
            const repsMax = ex.target_reps_max !== '' ? parseInt(ex.target_reps_max) : null;
            return {
              exercise_id: ex.exercise_id,
              order_index: idx + 1,
              target_sets: ex.target_sets ? parseInt(ex.target_sets) : null,
              target_reps_min: repsMin ?? repsMax,
              target_reps_max: repsMax ?? repsMin,
              target_weight: ex.target_weight ? parseFloat(ex.target_weight) : null,
              target_rpe: String(ex.target_rpe ?? '').trim() !== '' ? parseInt(ex.target_rpe) : null,
              cooldown_seconds: String(ex.cooldown_seconds ?? '').trim() !== '' ? parseInt(ex.cooldown_seconds) : null,
              role: ex.role ?? null,
              superset_group: ex.superset_group ?? null,
              notes: ex.notes || null,
              // Sent explicitly (including nulls) so clearing a value in the
              // editor actually clears it; the server preserves omitted keys.
              overload_strategy: overloadOn ? ex.overload_strategy : 'none',
              overload_increment: overloadOn && ex.overload_increment !== '' ? Number(ex.overload_increment) : null,
              overload_schedule: overloadOn ? (ex.overload_schedule || 'linear') : 'linear',
              overload_week_targets: overloadOn && ex.overload_schedule === 'custom'
                ? rowsToWeekTargets(ex.overload_week_rows)
                : null,
              tempo_eccentric: ex.tempo_eccentric,
              tempo_pause: ex.tempo_pause,
              tempo_concentric: ex.tempo_concentric,
            };
          })
        })
      });

      if (!res.ok) throw new Error('Save failed');
      const data = await res.json();
      // POST returns { routine }; PUT returns the routine itself.
      const savedRoutine = data.routine || data;
      if (!routineId && savedRoutine.id) createdRoutineId.current = savedRoutine.id;
      // Circuits ride behind the routine save (separate endpoints).
      const circuitFailures = await syncCircuits(savedRoutine.id);
      if (circuitFailures > 0) {
        // Routine itself saved; warn instead of closing so the user can retry.
        setSaving(false);
        setError(
          `Routine saved, but ${circuitFailures} circuit${circuitFailures > 1 ? 's' : ''} failed to save. `
          + 'Fix or retry — press Save again (anything that did save will be updated, not duplicated).'
        );
        return;
      }
      onSaved?.(isEditing ? data : savedRoutine);
    } catch (err) {
      console.error('Failed to save routine:', err);
      setError('Failed to save routine. Try again.');
    }
    setSaving(false);
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      const res = await fetch(`${API_BASE}/routines/${existingRoutine.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) throw new Error('Delete failed');
      onDeleted?.(existingRoutine.id);
    } catch (err) {
      console.error('Failed to delete routine:', err);
      setError('Failed to delete routine. Try again.');
      setDeleting(false);
    }
  };

  const picker = (
    <section className="rb-panel rb-picker" aria-label="Add exercises">
      <h3 className="rb-panel-title">Add exercises</h3>
      <div className="rb-add-role-row" role="group" aria-label="Tag exercises as added">
        <span className="rb-add-role-label">Add as:</span>
        <button
          type="button"
          data-testid="rb-add-as-warmup"
          className={`rb-ss-btn rb-ss-btn-secondary ${addRole === 'warmup' ? 'is-active' : ''}`}
          aria-pressed={addRole === 'warmup'}
          onClick={() => setAddRole(addRole === 'warmup' ? null : 'warmup')}
        >
          Warm-up
        </button>
        <button
          type="button"
          data-testid="rb-add-as-cooldown"
          className={`rb-ss-btn rb-ss-btn-secondary ${addRole === 'cooldown' ? 'is-active' : ''}`}
          aria-pressed={addRole === 'cooldown'}
          onClick={() => setAddRole(addRole === 'cooldown' ? null : 'cooldown')}
        >
          Cool-down
        </button>
      </div>
      <div className="routine-builder-search">
        <input
          type="text"
          placeholder="Search exercises to add..."
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && searchExercises()}
        />
        <button onClick={() => searchExercises()}>Search</button>
      </div>

      <div className="routine-builder-category-pills">
        {['Chest', 'Back', 'Shoulders', 'Arms', 'Legs', 'Abs', 'Cardio'].map(cat => (
          <div key={cat} className="rb-pill-wrapper">
            <button
              className={`rb-cat-pill ${categoryFilter === cat ? 'active' : ''}`}
              onClick={() => handleCategoryClick(cat)}
            >
              {cat === 'Arms' ? `Arms ${armsExpanded ? '▾' : '▸'}` : cat}
            </button>
            {cat === 'Arms' && armsExpanded && (
              <div className="rb-subcat-pills">
                <button
                  className={`rb-cat-pill rb-cat-pill-sub ${subcategoryFilter === 'Biceps' ? 'active' : ''}`}
                  onClick={() => handleSubcategoryClick('Biceps')}
                >↳ Biceps</button>
                <button
                  className={`rb-cat-pill rb-cat-pill-sub ${subcategoryFilter === 'Triceps' ? 'active' : ''}`}
                  onClick={() => handleSubcategoryClick('Triceps')}
                >↳ Triceps</button>
              </div>
            )}
          </div>
        ))}
      </div>

      {searchResults.length > 0 && (
        <div className="routine-builder-search-results">
          {searchResults.map(ex => (
            <div key={ex.id} className="search-result-row" onClick={() => addExercise(ex)}>
              <span>{ex.name}</span>
              <span className="search-result-meta">{ex.category}{ex.subcategory ? ` › ${ex.subcategory}` : ''}</span>
            </div>
          ))}
          {searchResults.length < searchTotal && (
            <button className="rb-load-more-btn" onClick={loadMoreResults}>
              Load more ({searchTotal - searchResults.length} remaining)
            </button>
          )}
        </div>
      )}
    </section>
  );

  const list = (
    <section className="rb-panel rb-list" aria-label="Routine exercises">
      <div className="rb-list-head">
        <h3 className="rb-panel-title">Exercises ({exercises.length})</h3>
        {exercises.length >= 2 && (
          selectMode
            ? <button type="button" className="rb-select-toggle" onClick={exitSelectMode}>Done</button>
            : <button type="button" className="rb-select-toggle" onClick={() => setSelectMode(true)}>Select for superset</button>
        )}
      </div>

      {selectMode && (
        <div className="rb-select-bar" role="toolbar" aria-label="Superset actions">
          <span className="rb-select-count">{selectedCount} selected</span>
          <button type="button" className="rb-ss-btn" onClick={linkSelected} disabled={selectedCount < 2}>
            Link as Superset
          </button>
          {selectedHasGroup && (
            <button type="button" className="rb-ss-btn rb-ss-btn-secondary" onClick={unlinkSelected}>
              Unlink
            </button>
          )}
          <button type="button" className="rb-ss-btn rb-ss-btn-secondary" onClick={() => setRoleForSelected('warmup')} disabled={selectedCount < 1}>
            Mark as Warm-up
          </button>
          <button type="button" className="rb-ss-btn rb-ss-btn-secondary" onClick={() => setRoleForSelected('cooldown')} disabled={selectedCount < 1}>
            Mark as Cool-down
          </button>
          <button type="button" className="rb-ss-btn rb-ss-btn-secondary" onClick={() => setRoleForSelected(null)} disabled={selectedCount < 1}>
            Clear tag
          </button>
        </div>
      )}

      <div className="routine-builder-exercise-list">
        {exercises.length === 0 && (
          <p className="routine-builder-empty">No exercises added yet. Search to add some.</p>
        )}
        <SortableList
          items={exercises}
          getKey={ex => ex._key}
          onMove={moveExerciseTo}
          mode={prefs.reorder_mode}
          handleLabel={ex => `Reorder ${ex.name}`}
          renderItem={(ex, idx, { handle, overlay }) => {
            const selected = selectedKeys.has(ex._key);
            // Bracket tagged runs (Steve 12/31/26): a section header shows
            // above the first row of each contiguous warm-up / cool-down
            // block, so the routine reads as warm-up → main → cool-down.
            const sectionHead = ex.role && exercises[idx - 1]?.role !== ex.role
              ? (ex.role === 'warmup' ? 'Warm-up' : 'Cool-down')
              : null;
            return (
              <>
                {sectionHead && (
                  <div className={`rb-section-head rb-section-${ex.role}`} data-testid={`rb-section-${ex.role}`}>
                    {sectionHead}
                  </div>
                )}
                <div className={`routine-builder-exercise-row ${ex.superset_group != null ? 'in-superset' : ''} ${selected ? 'is-selected' : ''}`}>
                <div className="routine-builder-exercise-main">
                  {selectMode ? (
                    <input
                      type="checkbox"
                      className="rb-select-check"
                      checked={selected}
                      onChange={() => toggleSelected(ex._key)}
                      aria-label={`Select ${ex.name}`}
                    />
                  ) : (handle || (
                    <div className="routine-builder-reorder">
                      <button data-tooltip={`Move ${ex.name} up`} onClick={() => moveExercise(idx, -1)} disabled={idx === 0} aria-label={`Move ${ex.name} up`}>▲</button>
                      <button data-tooltip={`Move ${ex.name} down`} onClick={() => moveExercise(idx, 1)} disabled={idx === exercises.length - 1} aria-label={`Move ${ex.name} down`}>▼</button>
                    </div>
                  ))}
                  <div
                    className="routine-builder-exercise-info"
                    onClick={selectMode ? () => toggleSelected(ex._key) : undefined}
                  >
                    <strong>
                      {ex.superset_group != null && <span className="ss-badge">{supersetLabel(ex.superset_group)}</span>}
                      {ex.role === 'warmup' && <span className="role-badge role-warmup">Warm-up</span>}
                      {ex.role === 'cooldown' && <span className="role-badge role-cooldown">Cool-down</span>}
                      {ex.name}
                    </strong>
                    <span className="routine-builder-exercise-cat">{ex.category}</span>
                    <select
                      className="rb-role-select"
                      value={ex.role || ''}
                      onChange={e => updateExerciseField(idx, 'role', e.target.value || null)}
                      onClick={e => e.stopPropagation()}
                      aria-label={`${ex.name} warm-up / cool-down tag`}
                    >
                      <option value="">Regular exercise</option>
                      <option value="warmup">Warm-up</option>
                      <option value="cooldown">Cool-down</option>
                    </select>
                  </div>
                  <button data-tooltip={`Remove ${ex.name}`} className="routine-builder-remove" onClick={() => removeExercise(idx)} aria-label={`Remove ${ex.name}`}>✕</button>
                </div>

                <div className="routine-builder-exercise-targets">
                  <label className="rb-target">
                    <span>Sets</span>
                    <input
                      type="number" min="0"
                      inputMode="numeric"
                      value={ex.target_sets}
                      onChange={e => updateExerciseField(idx, 'target_sets', e.target.value)}
                    />
                  </label>
                  <div className="rb-target rb-target-reps">
                    <span>Reps</span>
                    <div className="rb-reps-range">
                      <input
                        type="number" min="0"
                        inputMode="numeric"
                        placeholder="Min"
                        aria-label={`${ex.name} min reps`}
                        value={ex.target_reps_min}
                        onChange={e => updateExerciseField(idx, 'target_reps_min', e.target.value)}
                      />
                      <span aria-hidden="true">–</span>
                      <input
                        type="number" min="0"
                        inputMode="numeric"
                        placeholder="Max"
                        aria-label={`${ex.name} max reps`}
                        value={ex.target_reps_max}
                        onChange={e => updateExerciseField(idx, 'target_reps_max', e.target.value)}
                      />
                    </div>
                  </div>
                  <label className="rb-target">
                    <span>Weight</span>
                    <input
                      type="number" min="0" step="any"
                      inputMode="decimal"
                     
                      value={ex.target_weight}
                      onChange={e => updateExerciseField(idx, 'target_weight', e.target.value)}
                    />
                  </label>
                  <label className="rb-target">
                    <span>RPE</span>
                    <input
                      type="number" min="1" max="11"
                      inputMode="numeric"
                      placeholder="—"
                      aria-label={`${ex.name} target RPE`}
                      value={ex.target_rpe}
                      onChange={e => updateExerciseField(idx, 'target_rpe', e.target.value)}
                    />
                  </label>
                  <label className="rb-target">
                    <span>Rest (s)</span>
                    <input
                      type="number" min="0"
                      inputMode="numeric"
                      placeholder="default"
                      value={ex.cooldown_seconds}
                      onChange={e => updateExerciseField(idx, 'cooldown_seconds', e.target.value)}
                    />
                  </label>
                </div>

                {!overlay && (
                  <div className="routine-builder-exercise-extras">
                    <TempoEditor
                      exercise={ex}
                      onChange={patch => updateExercise(idx, patch)}
                      templates={tempoTemplates}
                      loadTemplates={loadTemplates}
                      onTemplateSaved={t => setTempoTemplates(list => [...(list || []), t].sort((a, b) => a.name.localeCompare(b.name)))}
                    />
                    <OverloadEditor exercise={ex} onChange={patch => updateExercise(idx, patch)} />
                  </div>
                )}
                </div>
              </>
            );
          }}
        />
      </div>
    </section>
  );

  const page = (
    <div className="routine-builder-page">
      <div className="routine-builder-header">
        <button type="button" className="rb-back" onClick={onClose}>← Back</button>
        <h2>{isEditing ? 'Edit Routine' : 'Create New Routine'}</h2>
      </div>

      <div className="routine-builder-form-top">
        <input
          type="text"
          placeholder="Routine name (e.g. Push Day A)"
          value={name}
          onChange={e => setName(e.target.value)}
          className="routine-name-input"
        />
        <input
          type="text"
          placeholder="Description (optional)"
          value={description}
          onChange={e => setDescription(e.target.value)}
          className="routine-description-input"
        />
      </div>

      <div className="rb-columns">
        {list}
        {picker}
      </div>

      {/* Circuits (Phase 1A-1): blocks of movements done back to back for a
          number of rounds. Saved through the circuits API right after the
          routine itself. Movements pick from the exercises already in the
          routine (or carry a free-text name for time-based moves). */}
      <section className="rb-circuits" data-testid="rb-circuits-section">
        <div className="rb-circuits-head">
          <h3>Circuits</h3>
          <button type="button" onClick={addCircuit} className="rb-circuit-add">+ Add Circuit</button>
        </div>
        {circuits.map((c, ci) => (
          <div key={c._key} className="rb-circuit" data-testid={`rb-circuit-${ci}`}>
            <div className="rb-circuit-row">
              <input
                type="text"
                placeholder="Circuit name (e.g. Metcon Finisher)"
                aria-label={`Circuit ${ci + 1} name`}
                value={c.name}
                onChange={e => updateCircuit(ci, { name: e.target.value })}
              />
              <select
                aria-label={`Circuit ${ci + 1} logging mode`}
                value={c.logging_mode}
                onChange={e => updateCircuit(ci, { logging_mode: e.target.value })}
              >
                <option value="completion">Completion</option>
                <option value="full">Full (reps &amp; weight)</option>
              </select>
              <label className="rb-target">
                <span>Rounds</span>
                <input
                  type="number" min="1"
                  inputMode="numeric"
                  aria-label={`Circuit ${ci + 1} rounds`}
                  value={c.rounds}
                  onChange={e => updateCircuit(ci, { rounds: e.target.value })}
                />
              </label>
              <button type="button" className="routine-builder-remove" aria-label={`Remove circuit ${ci + 1}`}
                onClick={() => removeCircuit(ci)}>✕</button>
            </div>
            {c.movements.map((m, mi) => (
              <div key={m._key} className="rb-circuit-move">
                <MovementPicker
                  exerciseId={m.exercise_id}
                  exerciseName={m.exercise_name}
                  ariaLabel={`Circuit ${ci + 1} movement ${mi + 1} exercise`}
                  onSelect={sel => updateMovement(ci, mi, {
                    exercise_id: sel?.exercise_id ?? '',
                    exercise_name: sel?.exercise_name ?? '',
                  })}
                />
                <input
                  type="text"
                  placeholder="or name (e.g. Burpees)"
                  aria-label={`Circuit ${ci + 1} movement ${mi + 1} name`}
                  value={m.name}
                  onChange={e => updateMovement(ci, mi, { name: e.target.value })}
                />
                <input
                  type="number" min="0"
                  inputMode="numeric"
                  placeholder="Reps"
                  aria-label={`Circuit ${ci + 1} movement ${mi + 1} target reps`}
                  value={m.target_reps}
                  onChange={e => updateMovement(ci, mi, { target_reps: e.target.value })}
                />
                <button type="button" className="routine-builder-remove" aria-label={`Remove movement ${mi + 1}`}
                  onClick={() => removeMovement(ci, mi)}>✕</button>
              </div>
            ))}
            <button type="button" onClick={() => addMovement(ci)} className="rb-circuit-add-move">+ Add Movement</button>
          </div>
        ))}
      </section>

      {showDeleteConfirm && (
        <div className="routine-delete-confirm">
          <p>Delete "{existingRoutine.name}"? This cannot be undone.</p>
          <div className="routine-builder-actions">
            <button onClick={handleDelete} disabled={deleting} className="routine-builder-delete-confirm-btn">
              {deleting ? 'Deleting...' : 'Yes, Delete'}
            </button>
            <button onClick={() => setShowDeleteConfirm(false)} className="routine-builder-cancel">
              Keep Routine
            </button>
          </div>
        </div>
      )}

      <div className="rb-sticky-actions">
        {error && <p className="routine-builder-error">{error}</p>}
        <div className="routine-builder-actions">
          <button onClick={handleSave} disabled={saving} className="routine-builder-save">
            {saving ? 'Saving...' : isEditing ? 'Save Changes' : 'Save Routine'}
          </button>
          <button onClick={onClose} className="routine-builder-cancel">Cancel</button>
          {isEditing && (
            <button onClick={() => setShowDeleteConfirm(true)} className="routine-builder-delete">
              Delete
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return layer ? <div className="routine-builder-layer">{page}</div> : page;
}
