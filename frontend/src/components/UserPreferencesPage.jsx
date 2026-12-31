// frontend/src/components/UserPreferencesPage.jsx
// Full-page user preferences, replacing the cramped dropdown panel.
// Sections: Profile, Body Stats, Units, Goals, Change Password, App Settings (theme).
// Goals section links to GoalsPage for the full multi-select+detail flow.

import './UserPreferencesPage.css';
import { useState, useEffect, useRef, useCallback, memo } from 'react';
import BugReportModal from './BugReportModal';
import { useTheme } from '../contexts/ThemeContext';
import { useUserPrefs, AGE_LIMIT_HOURS_OPTIONS, PAUSE_NOTE_MINUTES_OPTIONS, TEMPO_COUNTDOWN_BEEPS_OPTIONS } from '../contexts/UserPrefsContext';
import ProfileCircle from './ProfileCircle';
import { TestSoundButton } from './TempoGuide';
import './UserPreferencesPage.css';
import { usePersistentState } from '../hooks/usePersistentState';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

const GOAL_TYPES = [
  { id: 'weight_loss',  label: 'Weight Loss' },
  { id: 'muscle_gain',  label: 'Muscle Gain / Body Recomp' },
  { id: 'body_fat',     label: 'Body Fat %' },
  { id: 'speed',        label: 'Improve Speed' },
  { id: 'endurance',    label: 'Endurance' },
  { id: 'rehab',        label: 'Injury Rehab' },
  { id: 'consistency',  label: 'Consistency' },
  { id: 'flexibility',  label: 'Flexibility / Mobility' },
];

function token() { return localStorage.getItem('ripfit_token'); }

const REORDER_OPTIONS = [
  { value: 'drag', label: 'Drag and drop' },
  { value: 'arrows', label: 'Arrow buttons' },
];

const NOTES_SCOPE_OPTIONS = [
  { value: 'all', label: 'All workouts' },
  { value: 'program', label: 'This program only' },
  { value: 'non_program', label: 'Standalone workouts only' },
];

function PrefRadioGroup({ name, label, hint, options, value, onChange, disabled }) {
  return (
    <fieldset className="prefs-field-group prefs-radio-group" disabled={disabled}>
      <legend>{label}</legend>
      {hint && <p className="prefs-radio-hint">{hint}</p>}
      {options.map(opt => (
        <label key={opt.value} className={`prefs-radio ${value === opt.value ? 'checked' : ''}`}>
          <input
            type="radio"
            name={name}
            value={opt.value}
            checked={value === opt.value}
            onChange={() => onChange(opt.value)}
          />
          {opt.label}
        </label>
      ))}
    </fieldset>
  );
}

export default function UserPreferencesPage({ onBack }) {
  const { themeMode, setThemeMode } = useTheme();
  const { prefs, prefsLoaded, updatePrefs } = useUserPrefs();
  const [prefMsg, setPrefMsg] = useState('');
  const [prefMsgType, setPrefMsgType] = useState('ok');
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeSection, setActiveSection] = usePersistentState('prefs:section', 'profile', v => typeof v === 'string');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');
  const [saveMsgType, setSaveMsgType] = useState('ok'); // 'ok' | 'error'
  const fileInputRef = useRef(null);

  const [form, setForm] = useState({
    display_name: '', initials: '', height_cm: '', weight_kg: '',
    date_of_birth: '', gender: '', units_weight: 'lbs',
    units_distance: 'mi', goals: [],
  });
  const [pwForm, setPwForm] = useState({ current: '', next: '', confirm: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [pwMsgType, setPwMsgType] = useState('ok');
  const [picMsg, setPicMsg] = useState('');
  const [showBugReport, setShowBugReport] = useState(false);

  useEffect(() => { fetchProfile(); }, []);

  async function fetchProfile() {
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/users/me`, {
        headers: { Authorization: `Bearer ${token()}` },
      });
      const data = await res.json();
      setUser(data);
      setForm({
        display_name:   data.display_name  || '',
        initials:       data.initials      || '',
        height_cm:      data.height_cm     || '',
        weight_kg:      data.weight_kg     || '',
        date_of_birth:  data.date_of_birth ? data.date_of_birth.split('T')[0] : '',
        gender:         data.gender        || '',
        units_weight:   data.units_weight  || 'lbs',
        units_distance: data.units_distance|| 'mi',
        goals:          data.goals         || [],
      });
    } catch (err) {
      console.error('Failed to load profile:', err);
    } finally {
      setLoading(false);
    }
  }

  function showMsg(msg, type = 'ok', setter = setSaveMsg, typeSetter = setSaveMsgType) {
    typeSetter(type);
    setter(msg);
    setTimeout(() => setter(''), 4000);
  }

  async function savePref(patch) {
    try {
      await updatePrefs(patch);
      showMsg('Saved.', 'ok', setPrefMsg, setPrefMsgType);
    } catch (err) {
      showMsg(err.message || 'Failed to save.', 'error', setPrefMsg, setPrefMsgType);
    }
  }

  async function saveProfile() {
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE}/users/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setUser(prev => ({ ...prev, ...data }));
      showMsg('Saved.', 'ok');
    } catch (err) {
      showMsg(err.message || 'Failed to save.', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function savePassword() {
    if (pwForm.next !== pwForm.confirm) {
      showMsg('New passwords do not match', 'error', setPwMsg, setPwMsgType);
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/users/me/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify({ current_password: pwForm.current, new_password: pwForm.next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showMsg('Password updated.', 'ok', setPwMsg, setPwMsgType);
      setPwForm({ current: '', next: '', confirm: '' });
    } catch (err) {
      showMsg(err.message || 'Failed to update password.', 'error', setPwMsg, setPwMsgType);
    }
  }

  function resizeImage(file, maxW, maxH, quality = 0.8) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, maxW / img.width, maxH / img.height);
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Failed to load image'));
      img.src = url;
    });
  }

  async function handlePictureUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) { setPicMsg('Please select an image file'); return; }
    setPicMsg('Processing…');
    try {
      let base64 = await resizeImage(file, 300, 300, 0.8);
      if (base64.length > 1_000_000) base64 = await resizeImage(file, 200, 200, 0.6);
      const res = await fetch(`${API_BASE}/users/me/picture`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify({ image: base64 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setUser(prev => ({ ...prev, profile_picture: base64 }));
      setPicMsg('Photo updated.');
    } catch (err) {
      setPicMsg(err.message || 'Failed to upload.');
    } finally {
      setTimeout(() => setPicMsg(''), 3000);
    }
  }

  async function removePhoto() {
    setPicMsg('Removing…');
    try {
      const res = await fetch(`${API_BASE}/users/me/picture`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token()}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setUser(prev => ({ ...prev, profile_picture: null }));
      setPicMsg('Photo removed.');
    } catch (err) {
      setPicMsg(err.message || 'Failed to remove.');
    } finally {
      setTimeout(() => setPicMsg(''), 3000);
    }
  }

  // Goal helpers
  function toggleGoal(goalId) {
    setForm(prev => {
      const exists = prev.goals.find(g => g.type === goalId);
      return exists
        ? { ...prev, goals: prev.goals.filter(g => g.type !== goalId) }
        : { ...prev, goals: [...prev.goals, { type: goalId, details: {} }] };
    });
  }

  const updateGoalDetail = useCallback((goalId, field, value) => {
    setForm(prev => ({
      ...prev,
      goals: prev.goals.map(g =>
        g.type === goalId ? { ...g, details: { ...g.details, [field]: value } } : g
      ),
    }));
  }, []);

  function getGoalDetails(goalId) {
    return form.goals.find(g => g.type === goalId)?.details || {};
  }

  const SECTIONS = [
    { id: 'profile',   label: 'Profile' },
    { id: 'body',      label: 'Body Stats' },
    { id: 'goals',     label: 'Goals' },
    { id: 'password',  label: 'Password' },
    { id: 'settings',  label: 'App Settings' },
  ];

  if (loading) return <div className="prefs-page"><p className="prefs-loading">Loading…</p></div>;

  return (
    <div className="prefs-page">
      {/* Header */}
      <div className="prefs-header">
        <button className="prefs-back-btn" onClick={onBack}>← Back</button>
        <h2 className="prefs-title">User Preferences</h2>
      </div>

      <div className="prefs-layout">
        {/* Sidebar nav */}
        <nav className="prefs-sidebar">
          {SECTIONS.map(s => (
            <button
              key={s.id}
              className={`prefs-nav-btn ${activeSection === s.id ? 'active' : ''}`}
              onClick={() => setActiveSection(s.id)}
            >{s.label}</button>
          ))}
        </nav>

        {/* Content */}
        <div className="prefs-content">

          {/* ── Profile section ── */}
          {activeSection === 'profile' && (
            <div className="prefs-section">
              <h3>Profile</h3>

              {/* Photo */}
              <div className="prefs-field-group">
                <label>Profile Photo</label>
                <div className="prefs-photo-row">
                  <ProfileCircle user={user} size={64} onClick={() => fileInputRef.current?.click()} />
                  <div className="prefs-photo-actions">
                    <button className="prefs-btn-secondary" onClick={() => fileInputRef.current?.click()}>
                      {user?.profile_picture ? 'Change photo' : 'Upload photo'}
                    </button>
                    {user?.profile_picture && (
                      <button className="prefs-btn-danger" onClick={removePhoto}>Remove</button>
                    )}
                  </div>
                  <input type="file" accept="image/*" ref={fileInputRef} style={{ display: 'none' }} onChange={handlePictureUpload} />
                </div>
                {picMsg && <p className="prefs-msg">{picMsg}</p>}
              </div>

              <div className="prefs-field-group">
                <label>Display Name</label>
                <input type="text" value={form.display_name} onChange={e => setForm(f => ({ ...f, display_name: e.target.value }))} placeholder="How you want to be called" />
              </div>

              <div className="prefs-field-group">
                <label>Initials <span className="prefs-label-hint">(shown on plate icon)</span></label>
                <input
                  type="text" maxLength={3}
                  value={form.initials}
                  onChange={e => setForm(f => ({ ...f, initials: e.target.value.toUpperCase() }))}
                  placeholder="e.g. SR"
                  style={{ width: '80px' }}
                />
              </div>

              <div className="prefs-field-group">
                <label>Date of Birth</label>
                <input type="date" value={form.date_of_birth} onChange={e => setForm(f => ({ ...f, date_of_birth: e.target.value }))} />
              </div>

              <div className="prefs-field-group">
                <label>Gender</label>
                <select value={form.gender} onChange={e => setForm(f => ({ ...f, gender: e.target.value }))}>
                  <option value="">Prefer not to say</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                  <option value="non-binary">Non-binary</option>
                </select>
              </div>

              <div className="prefs-field-group">
                <label>Units</label>
                <div className="prefs-units-row">
                  <div className="prefs-toggle-group">
                    <span>Weight</span>
                    {['lbs', 'kg'].map(u => (
                      <button key={u} className={`prefs-toggle-btn ${form.units_weight === u ? 'active' : ''}`} onClick={() => setForm(f => ({ ...f, units_weight: u }))}>{u}</button>
                    ))}
                  </div>
                  <div className="prefs-toggle-group">
                    <span>Distance</span>
                    {['mi', 'km'].map(u => (
                      <button key={u} className={`prefs-toggle-btn ${form.units_distance === u ? 'active' : ''}`} onClick={() => setForm(f => ({ ...f, units_distance: u }))}>{u}</button>
                    ))}
                  </div>
                </div>
              </div>

              <button className="prefs-btn-primary" onClick={saveProfile} disabled={saving}>
                {saving ? 'Saving…' : 'Save Profile'}
              </button>
              {saveMsg && <p className={`prefs-msg ${saveMsgType === 'error' ? 'error' : ''}`}>{saveMsg}</p>}
            </div>
          )}

          {/* ── Body Stats section ── */}
          {activeSection === 'body' && (
            <div className="prefs-section">
              <h3>Body Stats</h3>
              <p className="prefs-hint">Used for calculations like estimated calorie burn, macro targets, and progress tracking.</p>

              <div className="prefs-field-row">
                <div className="prefs-field-group">
                  <label>Height</label>
                  {form.units_weight === 'lbs' ? (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        type="number" inputMode="decimal" min={0} max={9}
                        value={form.height_cm ? Math.floor(form.height_cm / 30.48) : ''}
                        onChange={e => {
                          const ft = parseInt(e.target.value) || 0;
                          const curIn = form.height_cm ? Math.round((form.height_cm / 2.54) % 12) : 0;
                          setForm(f => ({ ...f, height_cm: Math.round((ft * 12 + curIn) * 2.54) }));
                        }}
                        style={{ width: 64 }}
                        placeholder="ft"
                      />
                      <span style={{ color: 'var(--text-secondary)', fontSize: '0.85em' }}>ft</span>
                      <input
                        type="number" inputMode="decimal" min={0} max={11}
                        value={form.height_cm ? Math.round((form.height_cm / 2.54) % 12) : ''}
                        onChange={e => {
                          const inches = parseInt(e.target.value) || 0;
                          const curFt = form.height_cm ? Math.floor(form.height_cm / 30.48) : 0;
                          setForm(f => ({ ...f, height_cm: Math.round((curFt * 12 + inches) * 2.54) }));
                        }}
                        style={{ width: 64 }}
                        placeholder="in"
                      />
                      <span style={{ color: 'var(--text-secondary)', fontSize: '0.85em' }}>in</span>
                    </div>
                  ) : (
                    <input
                      type="number" inputMode="decimal" min="0"
                      value={form.height_cm}
                      onChange={e => setForm(f => ({ ...f, height_cm: e.target.value }))}
                      placeholder="cm"
                      style={{ maxWidth: 120 }}
                    />
                  )}
                </div>
                <div className="prefs-field-group">
                  <label>Weight ({form.units_weight})</label>
                  <input type="number" inputMode="decimal" min="0" step="0.1" value={form.weight_kg} onChange={e => setForm(f => ({ ...f, weight_kg: e.target.value }))} style={{ maxWidth: 120 }} />
                </div>
              </div>

              <button className="prefs-btn-primary" onClick={saveProfile} disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              {saveMsg && <p className={`prefs-msg ${saveMsgType === 'error' ? 'error' : ''}`}>{saveMsg}</p>}
            </div>
          )}

          {/* ── Goals section ── */}
          {activeSection === 'goals' && (
            <div className="prefs-section">
              <h3>Goals</h3>
              <p className="prefs-hint">Select all that apply. The more detail you fill in, the better RipFit can guide your programming and nutrition.</p>

              <div className="prefs-goals-list">
                {GOAL_TYPES.map(goal => {
                  const active = form.goals.some(g => g.type === goal.id);
                  const details = getGoalDetails(goal.id);
                  return (
                    <div key={goal.id} className={`prefs-goal-item ${active ? 'active' : ''}`}>
                      <button className="prefs-goal-toggle" onClick={() => toggleGoal(goal.id)}>
                        <span className={`prefs-goal-check ${active ? 'checked' : ''}`}>{active ? '✓' : '+'}</span>
                        {goal.label}
                      </button>
                      {active && (
                        <div className="prefs-goal-details">
                          <GoalDetails
                            key={goal.id}
                            goalId={goal.id}
                            details={details}
                            onChange={updateGoalDetail}
                            unitsWeight={form.units_weight}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <button className="prefs-btn-primary" onClick={saveProfile} disabled={saving} style={{ marginTop: 20 }}>
                {saving ? 'Saving…' : 'Save Goals'}
              </button>
              {saveMsg && <p className={`prefs-msg ${saveMsgType === 'error' ? 'error' : ''}`}>{saveMsg}</p>}
            </div>
          )}

          {/* ── Password section ── */}
          {activeSection === 'password' && (
            <div className="prefs-section">
              <h3>Change Password</h3>
              <div className="prefs-field-group">
                <label>Current Password</label>
                <input type="password" value={pwForm.current} onChange={e => setPwForm(f => ({ ...f, current: e.target.value }))} />
              </div>
              <div className="prefs-field-group">
                <label>New Password</label>
                <input type="password" value={pwForm.next} onChange={e => setPwForm(f => ({ ...f, next: e.target.value }))} />
              </div>
              <div className="prefs-field-group">
                <label>Confirm New Password</label>
                <input type="password" value={pwForm.confirm} onChange={e => setPwForm(f => ({ ...f, confirm: e.target.value }))} />
              </div>
              <p className="prefs-hint">Min 8 chars, uppercase, lowercase, number, special character.</p>
              <button
                className="prefs-btn-primary"
                onClick={savePassword}
                disabled={!pwForm.current || !pwForm.next || !pwForm.confirm}
              >Update Password</button>
              {pwMsg && <p className={`prefs-msg ${pwMsgType === 'error' ? 'error' : ''}`}>{pwMsg}</p>}
            </div>
          )}

          {/* ── App Settings section ── */}
          {activeSection === 'settings' && (
            <div className="prefs-section">
              <h3>App Settings</h3>

              <div className="prefs-field-group">
                <label>Theme</label>
                <div className="prefs-toggle-group">
                  {['light', 'dark', 'system'].map(t => (
                    <button
                      key={t}
                      className={`prefs-toggle-btn ${themeMode === t ? 'active' : ''}`}
                      onClick={() => setThemeMode(t)}
                    >{t.charAt(0).toUpperCase() + t.slice(1)}</button>
                  ))}
                </div>
              </div>

              <PrefRadioGroup
                name="reorder_mode"
                label="Reorder method"
                hint="How you reorder routine exercises, program days and meditation segments."
                options={REORDER_OPTIONS}
                value={prefs.reorder_mode}
                onChange={v => savePref({ reorder_mode: v })}
                disabled={!prefsLoaded}
              />

              <PrefRadioGroup
                name="previous_notes_scope"
                label="Previous workout notes"
                hint="Which past workouts “Last session notes” draws from during a workout."
                options={NOTES_SCOPE_OPTIONS}
                value={prefs.previous_notes_scope}
                onChange={v => savePref({ previous_notes_scope: v })}
                disabled={!prefsLoaded}
              />

              {/* Phase 3-1: global fallback for the post-set rest timer when
                  the routine and the exercise set no cooldown. */}
              <div className="prefs-field-group">
                <label htmlFor="pref-rest-default">Rest timer default (seconds)</label>
                <select
                  id="pref-rest-default"
                  className="prefs-select"
                  value={prefs.rest_default_seconds}
                  onChange={e => savePref({ rest_default_seconds: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {[0, 30, 45, 60, 90, 120, 180, 300, 600].map(s => (
                    <option key={s} value={s}>{s === 0 ? '0 (no rest)' : `${s} seconds`}{s === 60 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">How long the rest timer runs after a logged set when the routine and the exercise don't set their own cooldown. The per-exercise override in the workout still wins.</p>
              </div>

              {/* Item 4: what the post-workout set comparison uses as its
                  target (migration 045). Nothing is highlighted mid-workout. */}
              <div className="prefs-field-group">
                <label htmlFor="pref-target-source">Set target source</label>
                <select
                  id="pref-target-source"
                  className="prefs-select"
                  value={prefs.set_target_source}
                  onChange={e => savePref({ set_target_source: e.target.value })}
                  disabled={!prefsLoaded}
                >
                  <option value="stored">Stored target (default)</option>
                  <option value="previous">Previous session</option>
                  <option value="off">Off — don't compare</option>
                </select>
                <p className="prefs-hint">What your logged sets are compared against after a workout: the target saved on the routine/exercise, the numbers from your last session of that exercise, or no comparison. Warm-up and cool-down exercises are never compared, and sets you've tagged yourself (warm-up, drop, failure) keep your tag.</p>
              </div>

              {/* Phase 3-1 fix: drop-set quick-add defaults and templates
                  (migration 044). The same controls live mid-workout. */}
              <div className="prefs-field-group">
                <label htmlFor="pref-drop-count">Drop sets: number of sets</label>
                <select
                  id="pref-drop-count"
                  className="prefs-select"
                  value={prefs.drop_set_default_count}
                  onChange={e => savePref({ drop_set_default_count: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
                    <option key={n} value={n}>{n}{n === 3 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">How many drop sets the one-tap drop-set button logs.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-drop-reduction">Drop sets: reduce weight by (%)</label>
                <select
                  id="pref-drop-reduction"
                  className="prefs-select"
                  value={prefs.drop_set_default_reduction}
                  onChange={e => savePref({ drop_set_default_reduction: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {[5, 10, 15, 20, 25, 30, 40, 50].map(p => (
                    <option key={p} value={p}>{p}%{p === 20 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">Percentage taken off the parent set's weight for each drop set.</p>
              </div>

              <DropSetTemplateManager />

              <div className="prefs-field-group">
                <label htmlFor="pref-age-limit">Auto-cancel and resume window (hours)</label>
                <select
                  id="pref-age-limit"
                  className="prefs-select"
                  value={prefs.workout_age_limit_hours}
                  onChange={e => savePref({ workout_age_limit_hours: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {AGE_LIMIT_HOURS_OPTIONS.map(h => (
                    <option key={h} value={h}>{h}{h === 24 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">An unfinished workout with no activity for this long is cancelled, and a cancelled workout can be resumed for this long.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-pause-note">Note pauses of at least (minutes)</label>
                <select
                  id="pref-pause-note"
                  className="prefs-select"
                  value={prefs.pause_note_minutes}
                  onChange={e => savePref({ pause_note_minutes: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {PAUSE_NOTE_MINUTES_OPTIONS.map(m => (
                    <option key={m} value={m}>{m}{m === 15 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">Pauses this long are listed on the workout's detail page. Paused time never counts toward duration.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-log-set-position">Log Set button position</label>
                <select
                  id="pref-log-set-position"
                  className="prefs-select"
                  value={prefs.log_set_button_position}
                  onChange={e => savePref({ log_set_button_position: e.target.value })}
                  disabled={!prefsLoaded}
                >
                  <option value="inline">Inline, under the set fields (default)</option>
                  <option value="pinned">Pinned to the bottom of the screen</option>
                </select>
                <p className="prefs-hint">Pinned applies on phones. While you're typing in a set field the button moves back under the fields, so it never covers them.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-tempo-beeps">Tempo lead-in beeps</label>
                <select
                  id="pref-tempo-beeps"
                  className="prefs-select"
                  value={prefs.tempo_countdown_beeps}
                  onChange={e => savePref({ tempo_countdown_beeps: Number(e.target.value) })}
                  disabled={!prefsLoaded}
                >
                  {TEMPO_COUNTDOWN_BEEPS_OPTIONS.map(n => (
                    <option key={n} value={n}>{n === 0 ? 'Off' : n}{n === 3 ? ' (default)' : ''}</option>
                  ))}
                </select>
                <p className="prefs-hint">Countdown beeps before the first rep of a tempo set, then a higher "go" beep. Follows the timer Sound switch.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-tempo-track">Tempo click track</label>
                <select
                  id="pref-tempo-track"
                  className="prefs-select"
                  value={prefs.tempo_click_track_enabled === false ? 'off' : 'on'}
                  onChange={e => savePref({ tempo_click_track_enabled: e.target.value === 'on' })}
                  disabled={!prefsLoaded}
                >
                  <option value="on">On (default)</option>
                  <option value="off">Off</option>
                </select>
                <p className="prefs-hint">The clicks of the Start Set button on exercises that have a tempo: a click every second of each phase (3-1-2 = 3, 1 and 2 clicks), a sharper click at each phase change, and a half-second beep at the end of every rep. Off keeps Start Set's count and glow but makes it silent. You can also turn the clicks off for one workout from the exercise's Tempo Guide.</p>
              </div>

              <div className="prefs-field-group">
                <label>Test sound</label>
                <TestSoundButton />
                <p className="prefs-hint">Plays a click, an accent click and the end-of-rep beep, so you can check your phone is playing the workout sounds.</p>
              </div>

              <div className="prefs-field-group">
                <label htmlFor="pref-tempo-timers">Play the tempo track with the Timers</label>
                <select
                  id="pref-tempo-timers"
                  className="prefs-select"
                  value={prefs.tempo_track_with_timers ? 'on' : 'off'}
                  onChange={e => savePref({ tempo_track_with_timers: e.target.value === 'on' })}
                  disabled={!prefsLoaded}
                >
                  <option value="off">Off (default)</option>
                  <option value="on">On</option>
                </select>
                <p className="prefs-hint">When on, starting an Interval, EMOM, AMRAP or Tabata timer on an exercise with a tempo also starts its click track. It plays during work, stops during rest, and stops when the timer is paused or ends.</p>
              </div>

              {prefMsg && <p className={`prefs-msg ${prefMsgType}`}>{prefMsg}</p>}

              <div className="prefs-field-group" style={{ marginTop: 24 }}>
                <label>Email</label>
                <p className="prefs-value">{user?.email}</p>
                {user && !user.email_verified && (
                  <span className="prefs-unverified">Email not verified</span>
                )}
              </div>

              <div className="prefs-field-group">
                <label>Account</label>
                <p className="prefs-value">@{user?.username}</p>
              </div>

              <div className="prefs-field-group" style={{ marginTop: 24 }}>
                <label>Support</label>
                <button className="prefs-btn-secondary" onClick={() => setShowBugReport(true)} style={{ alignSelf: 'flex-start' }}>
                  Report a Bug
                </button>
                <p style={{ fontSize: 'var(--font-size-xs)', color: 'var(--text-tertiary)', marginTop: 6 }}>
                  Describe any issues you encounter and we'll look into it.
                </p>
              </div>

              {showBugReport && (
                <BugReportModal
                  onClose={() => setShowBugReport(false)}
                  currentView="settings"
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}


// ── GoalField: standalone component, never defined inside another component ──
// This is critical — defining components inside render functions causes React
// to treat them as new component types on every render, unmounting/remounting
// inputs and losing focus. GoalField lives at module scope permanently.
// Goal number fields that take whole numbers (numeric keypad, Phase 0B-2);
// every other goal number field is a weight, measure or % (decimal keypad).
const WHOLE_NUMBER_GOAL_FIELDS = new Set(['sessions_per_week', 'minutes_per_day']);

function GoalField({ label, field, type, placeholder, step, value, onFieldChange, onFieldBlur }) {
  return (
    <div className="prefs-goal-field">
      <label>{label}</label>
      <input
        type={type || 'text'}
        step={step}
        {...(type === 'number' ? { inputMode: WHOLE_NUMBER_GOAL_FIELDS.has(field) ? 'numeric' : 'decimal', min: '0' } : {})}
        placeholder={placeholder || ''}
        value={value}
        onChange={e => onFieldChange(field, e.target.value)}
        onBlur={e => onFieldBlur(field, e.target.value)}
      />
    </div>
  );
}

// GoalDetails is memoized so it only re-renders when its own props change,
// not when the parent form state updates other fields.
const GoalDetails = memo(function GoalDetails({ goalId, details, onChange, unitsWeight }) {
  const wUnit = unitsWeight || 'lbs';
  const dimUnit = wUnit === 'lbs' ? 'in' : 'cm';

  // Local draft — initialized once, updated as user types.
  // Syncs to parent only on blur to avoid re-render on every keystroke.
  const [draft, setDraft] = useState(() => ({ ...details }));

  const handleChange = useCallback((field, value) => {
    setDraft(d => ({ ...d, [field]: value }));
  }, []);

  const handleBlur = useCallback((field, value) => {
    onChange(goalId, field, value);
  }, [goalId, onChange]);

  // Helper to render a GoalField with all shared props pre-filled.
  // Written as a regular function (not JSX component) so it never gets
  // a new identity and never triggers unmount/remount.
  const f = (label, field, type, placeholder, step) => (
    <GoalField
      key={field}
      label={label}
      field={field}
      type={type || 'text'}
      placeholder={placeholder || ''}
      step={step}
      value={draft[field] || ''}
      onFieldChange={handleChange}
      onFieldBlur={handleBlur}
    />
  );

  switch (goalId) {
    case 'weight_loss': return (
      <div className="prefs-goal-field-set">
        <p className="prefs-goal-hint">Used to calculate your target weekly deficit.</p>
        {f(`Current weight (${wUnit})`, 'current_weight', 'number')}
        {f(`Target weight (${wUnit})`, 'target_weight', 'number')}
        {f('Target date', 'target_date', 'date')}
        <WeightLossCalc details={draft} unit={wUnit} />
      </div>
    );
    case 'muscle_gain': return (
      <div className="prefs-goal-field-set">
        <p className="prefs-goal-hint">Track weight, measurements, and key lift targets.</p>
        {f(`Current weight (${wUnit})`, 'current_weight', 'number')}
        {f(`Target weight (${wUnit})`, 'target_weight', 'number')}
        {f('Target date', 'target_date', 'date')}
        {f(`Waist (${dimUnit})`, 'waist', 'number')}
        {f(`Chest (${dimUnit})`, 'chest', 'number')}
        {f(`Arm (${dimUnit})`, 'arm', 'number')}
        {f(`Squat current 1RM (${wUnit})`, 'squat_current', 'number')}
        {f(`Squat target 1RM (${wUnit})`, 'squat_target', 'number')}
        {f(`Bench current 1RM (${wUnit})`, 'bench_current', 'number')}
        {f(`Bench target 1RM (${wUnit})`, 'bench_target', 'number')}
        {f(`Deadlift current 1RM (${wUnit})`, 'deadlift_current', 'number')}
        {f(`Deadlift target 1RM (${wUnit})`, 'deadlift_target', 'number')}
      </div>
    );
    case 'body_fat': return (
      <div className="prefs-goal-field-set">
        {f('Current body fat %', 'current_bf', 'number', '', '0.1')}
        {f('Target body fat %', 'target_bf', 'number', '', '0.1')}
        {f('Target date', 'target_date', 'date')}
        {f('Measurement source', 'source', 'text', 'DEXA, calipers, scale…')}
      </div>
    );
    case 'speed': return (
      <div className="prefs-goal-field-set">
        {f('Event / distance', 'event', 'text', '100m, 5K, mile…')}
        {f('Current best time', 'current_time', 'text', 'e.g. 12.4s')}
        {f('Target time', 'target_time', 'text', 'e.g. 11.9s')}
        {f('Target date', 'target_date', 'date')}
        {f('Notes', 'notes', 'text', 'mid-race slump, acceleration…')}
      </div>
    );
    case 'endurance': return (
      <div className="prefs-goal-field-set">
        {f('Event / distance', 'event', 'text', 'half marathon, century ride…')}
        {f('Current capability', 'current', 'text', 'can run 8mi comfortably')}
        {f('Target finish time', 'target_time', 'text', 'sub-2hr')}
        {f('Race / event date', 'target_date', 'date')}
      </div>
    );
    case 'rehab': return (
      <div className="prefs-goal-field-set">
        <p className="prefs-goal-hint">Your trainer can add more specific programming once connected.</p>
        {f('Injury / area', 'injury', 'text', 'left knee, rotator cuff…')}
        {f('Target outcome', 'target', 'text', 'return to sport, pain-free squat…')}
        {f('Notes', 'notes')}
      </div>
    );
    case 'consistency': return (
      <div className="prefs-goal-field-set">
        {f('Sessions per week', 'sessions_per_week', 'number')}
        {f('Or: minutes per day', 'minutes_per_day', 'number')}
      </div>
    );
    case 'flexibility': return (
      <div className="prefs-goal-field-set">
        {f('Focus area', 'focus', 'text', 'hip flexors, hamstrings…')}
        {f('Current limitation', 'current', 'text', "can't touch toes")}
        {f('Target', 'target', 'text', 'full splits, overhead squat…')}
      </div>
    );
    default: return null;
  }
}); // end memo(GoalDetails)

function WeightLossCalc({ details, unit }) {
  const current = parseFloat(details.current_weight);
  const target  = parseFloat(details.target_weight);
  const date    = new Date(details.target_date);
  const today   = new Date();
  if (isNaN(current) || isNaN(target) || isNaN(date.getTime()) || target >= current) return null;
  const weeks   = Math.max(1, Math.round((date - today) / (7 * 24 * 60 * 60 * 1000)));
  const perWeek = ((current - target) / weeks).toFixed(2);
  const aggressive = parseFloat(perWeek) > 2;
  return (
    <div className={`prefs-calc ${aggressive ? 'aggressive' : ''}`}>
      <strong>~{perWeek} {unit}/week</strong> over {weeks} weeks
      {aggressive && <p className="prefs-calc-warning">That's an aggressive pace. Consider extending your timeline or consulting a registered dietitian.</p>}
    </div>
  );
}

/**
 * Phase 3-1 fix: named drop-set presets (count + reduction), managed here
 * outside a workout. The same templates appear as tap-to-apply chips on the
 * drop-set controls inside an active workout. Mirrors the tempo-template UI.
 */
function DropSetTemplateManager() {
  const [templates, setTemplates] = useState([]);
  const [form, setForm] = useState({ name: '', set_count: 3, reduction_percent: 20 });
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/users/me/drop-set-templates`, {
        headers: { Authorization: `Bearer ${token()}` },
      });
      if (res.ok) setTemplates((await res.json()).templates || []);
    } catch { /* leave the list as-is */ }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function addTemplate(e) {
    e.preventDefault();
    setMsg('');
    try {
      const res = await fetch(`${API_BASE}/users/me/drop-set-templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify({
          name: form.name,
          set_count: Number(form.set_count),
          reduction_percent: Number(form.reduction_percent),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setForm({ name: '', set_count: 3, reduction_percent: 20 });
      await load();
    } catch (err) {
      setMsg(err.message || 'Failed to save template');
    }
  }

  async function removeTemplate(id) {
    try {
      await fetch(`${API_BASE}/users/me/drop-set-templates/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token()}` },
      });
      await load();
    } catch { /* leave the list as-is */ }
  }

  return (
    <div className="prefs-field-group" data-testid="drop-template-manager">
      <label>Drop-set templates</label>
      <p className="prefs-hint">Named count + reduction presets. They appear as chips on the drop-set controls during a workout.</p>
      {templates.length > 0 && (
        <ul className="drop-template-list">
          {templates.map(t => (
            <li key={t.id}>
              <span>{t.name} — {t.set_count} sets at −{t.reduction_percent}%</span>
              <button type="button" className="prefs-btn-secondary" onClick={() => removeTemplate(t.id)}
                aria-label={`Delete template ${t.name}`}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      <form className="drop-template-form" onSubmit={addTemplate}>
        <input
          type="text" placeholder="Template name" aria-label="Template name" required
          value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
        />
        <input
          type="number" min="1" max="10" aria-label="Template set count"
          value={form.set_count} onChange={e => setForm(f => ({ ...f, set_count: e.target.value }))}
        />
        <input
          type="number" min="1" max="90" aria-label="Template reduction percent"
          value={form.reduction_percent} onChange={e => setForm(f => ({ ...f, reduction_percent: e.target.value }))}
        />
        <button type="submit" className="prefs-btn-secondary">Add</button>
      </form>
      {msg && <p className="prefs-msg error">{msg}</p>}
    </div>
  );
}
