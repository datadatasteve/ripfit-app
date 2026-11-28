import Model from 'react-body-highlighter';
import './MuscleDiagram.css';
import { toSlugs, MUSCLE_LABELS } from '../muscles';

// Phase 2-1: one canonical muscle list (src/muscles.js) = the diagram's slugs.
// Older rows may hold the base dataset's names (lats, glutes, shoulders …);
// toSlugs maps them instead of dropping them, which is why muscles were
// missing from the diagram before.
const clean = (list) => toSlugs(list);

/**
 * Front and back body views with the exercise's muscles highlighted.
 *
 * Primary muscles are passed at frequency 2 and secondary at frequency 1, which
 * maps them onto the two entries of highlightedColors. With no muscle data the
 * model still renders, just unhighlighted.
 */
export default function MuscleDiagram({ primary, secondary, exerciseName = 'Exercise' }) {
  const primaryMuscles = clean(primary);
  // A muscle in both lists is shown as primary.
  const secondaryMuscles = clean(secondary).filter(m => !primaryMuscles.includes(m));

  const data = [];
  if (secondaryMuscles.length) data.push({ name: exerciseName, muscles: secondaryMuscles, frequency: 1 });
  if (primaryMuscles.length) data.push({ name: exerciseName, muscles: primaryMuscles, frequency: 2 });

  const hasData = data.length > 0;

  return (
    <div className="muscle-diagram">
      <div className="muscle-diagram-models">
        <div className="muscle-diagram-view">
          <Model
            type="anterior"
            data={data}
            highlightedColors={['#93c5fd', '#2563eb']}
            style={{ width: '100%' }}
          />
          <span className="muscle-diagram-caption">Front</span>
        </div>
        <div className="muscle-diagram-view">
          <Model
            type="posterior"
            data={data}
            highlightedColors={['#93c5fd', '#2563eb']}
            style={{ width: '100%' }}
          />
          <span className="muscle-diagram-caption">Back</span>
        </div>
      </div>

      {hasData ? (
        <div className="muscle-diagram-legend">
          {primaryMuscles.length > 0 && (
            <span className="muscle-diagram-key" data-testid="diagram-primary"><i className="swatch primary" /> Primary: {primaryMuscles.map(m => MUSCLE_LABELS[m] || m).join(', ')}</span>
          )}
          {secondaryMuscles.length > 0 && (
            <span className="muscle-diagram-key" data-testid="diagram-secondary"><i className="swatch secondary" /> Secondary: {secondaryMuscles.map(m => MUSCLE_LABELS[m] || m).join(', ')}</span>
          )}
        </div>
      ) : (
        <p className="muscle-diagram-empty">No muscle data recorded for this exercise yet.</p>
      )}
    </div>
  );
}
