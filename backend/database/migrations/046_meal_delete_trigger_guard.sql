-- 046: Guard the meal_foods summary trigger against an already-deleted meal.
--
-- Bug (queued as 4-1): deleting a meal that contains foods returned a 500.
-- The meals → meal_foods foreign key cascades, and the AFTER DELETE trigger
-- on meal_foods then tried to rebuild the daily summary by looking up the
-- (already gone) meal row — getting NULL user/date and violating the
-- NOT NULL on daily_nutrition_summary.user_id.
--
-- Fix: the trigger function now skips the recalculation when the meal row no
-- longer resolves. Callers that delete a meal (nutritionController.deleteMeal)
-- recalculate the affected day explicitly before/after the delete.
-- Same CREATE OR REPLACE pattern as migration 002; idempotent.

CREATE OR REPLACE FUNCTION trigger_recalculate_daily_nutrition()
RETURNS TRIGGER AS $$
DECLARE
    v_user_id INTEGER;
    v_date    DATE;
BEGIN
    IF TG_OP = 'DELETE' THEN
        SELECT user_id, meal_date INTO v_user_id, v_date FROM meals WHERE id = OLD.meal_id;
    ELSE
        SELECT user_id, meal_date INTO v_user_id, v_date FROM meals WHERE id = NEW.meal_id;
    END IF;

    -- Meal already deleted (cascade) or bad reference: nothing to recalculate.
    IF v_user_id IS NOT NULL AND v_date IS NOT NULL THEN
        PERFORM recalculate_daily_nutrition(v_user_id, v_date);
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
