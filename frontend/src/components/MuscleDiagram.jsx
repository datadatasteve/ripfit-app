import { front, back, CREDIT } from 'muscle-map';
import { MuscleMap } from 'muscle-map/react';
import './MuscleDiagram.css';
import { toSlugs, toRegions, MUSCLE_LABELS } from '../muscles';

// Phase 2-2: the diagram is Humanome's muscle-map package (code MIT, artwork
// CC BY-SA 4.0 — the credit line below is required; it also lives on the
// Credits page). Older rows may hold the base dataset's names (lats, glutes,
// shoulders …); toSlugs maps them instead of dropping them.
//
// Colors: primary muscles get the dark accent, secondary the light accent —
// the same two colors as the legend swatches. The body is a neutral mannequin
// gray that reads on both the light and dark themes.

const PRIMARY_COLOR = '#2563eb';
const SECONDARY_COLOR = '#93c5fd';
const BASE_COLOR = '#b9b2ab';   // unhighlighted muscles
const BODY_COLOR = '#d6d1cb';   // head, hands, feet
const LINE_COLOR = '#8f8880';   // line between muscles

const clean = (list) => toSlugs(list);

/** Region ids for a slug list at one level; later calls win (primary over secondary). */
function paintInto(highlight, slugs, color) {
  for (const region of toRegions(slugs)) highlight[region] = color;
  return highlight;
}

/**
 * Front and back body views with the exercise's muscles highlighted.
 * With no muscle data the model still renders, just unhighlighted.
 */
export default function MuscleDiagram({ primary, secondary, exerciseName = 'Exercise' }) {
  const primaryMuscles = clean(primary);
  // A muscle in both lists is shown as primary.
  const secondaryMuscles = clean(secondary).filter(m => !primaryMuscles.includes(m));

  const frontHighlight = paintInto(paintInto({}, secondaryMuscles, SECONDARY_COLOR), primaryMuscles, PRIMARY_COLOR);
  const backHighlight = frontHighlight; // same highlight object; each view draws the regions it has

  const hasData = primaryMuscles.length > 0 || secondaryMuscles.length > 0;

  return (
    <div className="muscle-diagram">
      <div className="muscle-diagram-models">
        <div className="muscle-diagram-view">
          <MuscleMap
            map={front}
            highlight={frontHighlight}
            base={BASE_COLOR}
            body={BODY_COLOR}
            line={LINE_COLOR}
            label={`${exerciseName} — front view`}
            style={{ width: '100%' }}
          />
          <span className="muscle-diagram-caption">Front</span>
        </div>
        <div className="muscle-diagram-view">
          <MuscleMap
            map={back}
            highlight={backHighlight}
            base={BASE_COLOR}
            body={BODY_COLOR}
            line={LINE_COLOR}
            label={`${exerciseName} — back view`}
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

      <p className="muscle-diagram-credit">{CREDIT}</p>
    </div>
  );
}