// backend/src/controllers/mealPlanController.js
// Phase 1C-2: trainer meal plans (drafts, publish to all or selected clients,
// schedule, tags, tag filter) and client reads of plans published to them.
// A client sees a published plan while they have an active relationship with
// its trainer: audience all_clients = every active client; selected = the
// recipients chosen at publish time.
const { pool } = require('../config/database');
const V = require('../utils/validate');
const T = require('../utils/trainerAccess');
const { displayName } = require('./trainerController');

const { httpError, idOf } = T;
function fail(res, err, what) {
  if ([400, 403, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}
async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
function tagsArg(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw V.badRequest('tags must be a list of short words');
  const out = [...new Set(raw.map(t => (typeof t === 'string' ? t.trim().toLowerCase() : t)))];
  for (const t of out) if (typeof t !== 'string' || !TAG_RE.test(t)) throw V.badRequest('Each tag: letters, digits, - or _, up to 40 characters, starting with a letter or digit');
  if (out.length > 20) throw V.badRequest('At most 20 tags');
  return out;
}

/** Validated items; foods must be ones the trainer can use (public or their own). */
async function itemsArg(db, raw, trainerId) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw V.badRequest('items must be a list');
  if (raw.length > 1000) throw V.badRequest('At most 1000 items');
  const out = [];
  for (const [i, it] of raw.entries()) {
    if (!it || typeof it !== 'object') throw V.badRequest(`items[${i}] must be an object`);
    const foodId = V.take(V.intIn(it.food_id, `items[${i}].food_id`, 1, 2147483647));
    const foodName = V.take(V.text(it.food_name, `items[${i}].food_name`, 255));
    if (!foodId && !foodName) throw V.badRequest(`items[${i}] needs food_id or food_name`);
    if (foodId) {
      const f = await db.query(
        `SELECT id FROM foods WHERE id = $1 AND archived_at IS NULL AND (created_by_user_id IS NULL OR created_by_user_id = $2 OR source <> 'custom')`, [foodId, trainerId]
      );
      if (!f.rows[0]) throw V.badRequest(`items[${i}].food_id is not a food you can use`);
    }
    out.push({
      day_number: V.take(V.intIn(it.day_number ?? 1, `items[${i}].day_number`, 1, 366)),
      meal_slot: V.take(V.intIn(it.meal_slot ?? 1, `items[${i}].meal_slot`, 1, 8)),
      food_id: foodId, food_name: foodName,
      serving_size: V.take(V.numMin(it.serving_size, `items[${i}].serving_size`, 0.01, { max: 100000 })),
      serving_unit: V.take(V.oneOf(it.serving_unit ?? 'g', `items[${i}].serving_unit`, ['g', 'ml', 'oz', 'lb', 'kg', 'serving'])),
      note: V.take(V.text(it.note, `items[${i}].note`, 1000)),
      order_index: i + 1,
    });
  }
  return out;
}

async function planOut(db, plan, { forTrainer }) {
  const items = (await db.query(
    `SELECT i.day_number, i.meal_slot, i.food_id, COALESCE(f.name, i.food_name) AS food_name, f.brand,
            i.serving_size::float AS serving_size, i.serving_unit, i.note, i.order_index,
            f.calories_per_100g::float AS calories_per_100g, f.protein_per_100g::float AS protein_per_100g,
            f.carbs_per_100g::float AS carbs_per_100g, f.fat_per_100g::float AS fat_per_100g
     FROM meal_plan_items i LEFT JOIN foods f ON f.id = i.food_id WHERE i.plan_id = $1 ORDER BY i.day_number, i.meal_slot, i.order_index`, [plan.id]
  )).rows;
  const tags = (await db.query(`SELECT tag FROM meal_plan_tags WHERE plan_id = $1 ORDER BY tag`, [plan.id])).rows.map(r => r.tag);
  const out = {
    id: plan.id, title: plan.title, description: plan.description, status: plan.status, audience: plan.audience,
    starts_on: plan.starts_on_text, ends_on: plan.ends_on_text, is_demo: plan.is_demo, published_at: plan.published_at,
    created_at: plan.created_at, updated_at: plan.updated_at, tags, items,
  };
  if (forTrainer) {
    const rc = await db.query(`SELECT client_user_id FROM meal_plan_recipients WHERE plan_id = $1 ORDER BY client_user_id`, [plan.id]);
    out.recipient_ids = rc.rows.map(r => r.client_user_id);
  } else {
    out.trainer_display_name = await displayName(db, plan.trainer_user_id);
  }
  return out;
}
const P_SELECT = `SELECT p.*, to_char(p.starts_on, 'YYYY-MM-DD') AS starts_on_text, to_char(p.ends_on, 'YYYY-MM-DD') AS ends_on_text FROM meal_plans p`;

async function ownPlan(db, id, uid, { lock = false } = {}) {
  const r = await db.query(`${P_SELECT} WHERE p.id = $1 AND p.trainer_user_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [idOf(id), uid]);
  if (!r.rows[0]) throw httpError(404, 'Meal plan not found');
  return r.rows[0];
}

async function writePlan(db, planId, items, tags) {
  if (items !== undefined) {
    await db.query(`DELETE FROM meal_plan_items WHERE plan_id = $1`, [planId]);
    for (const it of items) {
      await db.query(
        `INSERT INTO meal_plan_items (plan_id, day_number, meal_slot, food_id, food_name, serving_size, serving_unit, note, order_index) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [planId, it.day_number, it.meal_slot, it.food_id, it.food_name, it.serving_size, it.serving_unit, it.note, it.order_index]
      );
    }
  }
  if (tags !== undefined) {
    await db.query(`DELETE FROM meal_plan_tags WHERE plan_id = $1`, [planId]);
    for (const t of tags) await db.query(`INSERT INTO meal_plan_tags (plan_id, tag) VALUES ($1,$2)`, [planId, t]);
  }
}

function scheduleArgs(b, cur = {}) {
  const starts = 'starts_on' in b ? V.take(V.dateStr(b.starts_on, 'starts_on')) : cur.starts_on_text ?? null;
  const ends = 'ends_on' in b ? V.take(V.dateStr(b.ends_on, 'ends_on')) : cur.ends_on_text ?? null;
  if (starts && ends && ends < starts) throw V.badRequest('ends_on must be on or after starts_on');
  return { starts, ends };
}

// GET /trainer/meal-plans?tag=&status=
const listPlans = async (req, res) => {
  try {
    const tag = req.query.tag ? V.take(V.text(String(req.query.tag).toLowerCase(), 'tag', 40)) : null;
    const status = V.take(V.oneOf(req.query.status, 'status', ['draft', 'published']));
    const r = await pool.query(
      `${P_SELECT} WHERE p.trainer_user_id = $1 AND ($2::text IS NULL OR p.status = $2)
         AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM meal_plan_tags t WHERE t.plan_id = p.id AND t.tag = $3))
       ORDER BY p.updated_at DESC, p.id DESC`,
      [req.user.userId, status, tag]
    );
    res.json({ meal_plans: await Promise.all(r.rows.map(p => planOut(pool, p, { forTrainer: true }))) });
  } catch (err) { fail(res, err, 'list meal plans'); }
};

// POST /trainer/meal-plans  { title, description?, starts_on?, ends_on?, tags?, items? } — always a draft
const createPlan = async (req, res) => {
  const uid = req.user.userId;
  try {
    const b = req.body || {};
    const title = V.take(V.text(b.title, 'title', 200, { required: true }));
    const description = V.take(V.text(b.description, 'description', 5000));
    const { starts, ends } = scheduleArgs(b);
    const tags = tagsArg(b.tags) ?? [];
    const items = (await itemsArg(pool, b.items, uid)) ?? [];
    const plan = await tx(async db => {
      const p = (await db.query(`INSERT INTO meal_plans (trainer_user_id, title, description, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [uid, title, description, starts, ends])).rows[0];
      await writePlan(db, p.id, items, tags);
      return planOut(db, await ownPlan(db, p.id, uid), { forTrainer: true });
    });
    res.status(201).json({ meal_plan: plan });
  } catch (err) { fail(res, err, 'create meal plan'); }
};

const getPlan = async (req, res) => {
  try { res.json({ meal_plan: await planOut(pool, await ownPlan(pool, req.params.id, req.user.userId), { forTrainer: true }) }); }
  catch (err) { fail(res, err, 'get meal plan'); }
};

// PUT /trainer/meal-plans/:id — edits apply to a published plan too (clients see the new version)
const updatePlan = async (req, res) => {
  const uid = req.user.userId;
  try {
    const b = req.body || {};
    const plan = await tx(async db => {
      const cur = await ownPlan(db, req.params.id, uid, { lock: true });
      const title = 'title' in b ? V.take(V.text(b.title, 'title', 200, { required: true })) : cur.title;
      const description = 'description' in b ? V.take(V.text(b.description, 'description', 5000)) : cur.description;
      const { starts, ends } = scheduleArgs(b, cur);
      const tags = tagsArg(b.tags);
      const items = await itemsArg(db, b.items, uid);
      await db.query(`UPDATE meal_plans SET title = $2, description = $3, starts_on = $4, ends_on = $5, updated_at = NOW() WHERE id = $1`, [cur.id, title, description, starts, ends]);
      await writePlan(db, cur.id, items, tags);
      return planOut(db, await ownPlan(db, cur.id, uid), { forTrainer: true });
    });
    res.json({ meal_plan: plan });
  } catch (err) { fail(res, err, 'update meal plan'); }
};

const deletePlan = async (req, res) => {
  try {
    const r = await pool.query(`DELETE FROM meal_plans WHERE id = $1 AND trainer_user_id = $2 RETURNING id`, [idOf(req.params.id), req.user.userId]);
    if (!r.rows[0]) throw httpError(404, 'Meal plan not found');
    res.json({ message: 'Meal plan deleted', id: r.rows[0].id });
  } catch (err) { fail(res, err, 'delete meal plan'); }
};

// POST /trainer/meal-plans/:id/publish  { audience: all_clients|selected, client_ids? }
const publishPlan = async (req, res) => {
  const uid = req.user.userId;
  try {
    const b = req.body || {};
    const audience = V.take(V.oneOf(b.audience, 'audience', ['all_clients', 'selected'], { required: true }));
    let ids = [];
    if (audience === 'selected') {
      if (!Array.isArray(b.client_ids) || !b.client_ids.length) throw V.badRequest('client_ids is required for selected clients');
      ids = [...new Set(b.client_ids.map((x, i) => V.take(V.intIn(x, `client_ids[${i}]`, 1, 2147483647, { required: true }))))];
      for (const c of ids) if (!(await T.activeRelationship(pool, uid, c))) throw V.badRequest(`client ${c} is not one of your active clients`);
    } else if (b.client_ids !== undefined) throw V.badRequest('client_ids is only for selected clients');
    const out = await tx(async db => {
      const cur = await ownPlan(db, req.params.id, uid, { lock: true });
      await db.query(`UPDATE meal_plans SET status = 'published', audience = $2, published_at = NOW(), updated_at = NOW() WHERE id = $1`, [cur.id, audience]);
      await db.query(`DELETE FROM meal_plan_recipients WHERE plan_id = $1`, [cur.id]);
      for (const c of ids) await db.query(`INSERT INTO meal_plan_recipients (plan_id, client_user_id) VALUES ($1,$2)`, [cur.id, c]);
      const who = audience === 'selected' ? ids
        : (await db.query(`SELECT client_user_id FROM trainer_client_relationships WHERE trainer_user_id = $1 AND status = 'active'`, [uid])).rows.map(r => r.client_user_id);
      const name = await displayName(db, uid);
      for (const c of who) await T.notify(db, c, 'meal_plan_published', `${name} shared a meal plan: ${cur.title}`, null, { meal_plan_id: cur.id });
      return { plan: await planOut(db, await ownPlan(db, cur.id, uid), { forTrainer: true }), notified: who.length };
    });
    res.json({ meal_plan: out.plan, notified: out.notified });
  } catch (err) { fail(res, err, 'publish meal plan'); }
};

// POST /trainer/meal-plans/:id/unpublish — back to draft; clients no longer see it
const unpublishPlan = async (req, res) => {
  const uid = req.user.userId;
  try {
    const out = await tx(async db => {
      const cur = await ownPlan(db, req.params.id, uid, { lock: true });
      await db.query(`UPDATE meal_plans SET status = 'draft', audience = NULL, published_at = NULL, updated_at = NOW() WHERE id = $1`, [cur.id]);
      await db.query(`DELETE FROM meal_plan_recipients WHERE plan_id = $1`, [cur.id]);
      return planOut(db, await ownPlan(db, cur.id, uid), { forTrainer: true });
    });
    res.json({ meal_plan: out });
  } catch (err) { fail(res, err, 'unpublish meal plan'); }
};

// PUT /trainer/meal-plans/:id/demo  { is_demo }
const setPlanDemo = async (req, res) => {
  try {
    const flag = V.take(V.bool(req.body?.is_demo, 'is_demo'));
    if (flag === null) throw V.badRequest('is_demo must be true or false');
    const r = await pool.query(`UPDATE meal_plans SET is_demo = $3, updated_at = NOW() WHERE id = $1 AND trainer_user_id = $2 RETURNING id, title, is_demo`,
      [idOf(req.params.id), req.user.userId, flag]);
    if (!r.rows[0]) throw httpError(404, 'Meal plan not found');
    res.json({ item: r.rows[0] });
  } catch (err) { fail(res, err, 'set demo flag'); }
};

// ── Client side ──────────────────────────────────────────────────────────────
const VISIBLE_TO = `p.status = 'published' AND EXISTS (
    SELECT 1 FROM trainer_client_relationships r WHERE r.trainer_user_id = p.trainer_user_id AND r.client_user_id = $1 AND r.status = 'active')
  AND (p.audience = 'all_clients' OR EXISTS (SELECT 1 FROM meal_plan_recipients x WHERE x.plan_id = p.id AND x.client_user_id = $1))`;

// GET /meal-plans?tag= — plans published to me
const listMyPlans = async (req, res) => {
  try {
    const tag = req.query.tag ? String(req.query.tag).toLowerCase() : null;
    const r = await pool.query(
      `${P_SELECT} WHERE ${VISIBLE_TO} AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM meal_plan_tags t WHERE t.plan_id = p.id AND t.tag = $2))
       ORDER BY p.published_at DESC, p.id DESC`, [req.user.userId, tag]
    );
    res.json({ meal_plans: await Promise.all(r.rows.map(p => planOut(pool, p, { forTrainer: false }))) });
  } catch (err) { fail(res, err, 'list meal plans'); }
};

const getMyPlan = async (req, res) => {
  try {
    const r = await pool.query(`${P_SELECT} WHERE p.id = $2 AND ${VISIBLE_TO}`, [req.user.userId, idOf(req.params.id)]);
    if (!r.rows[0]) throw httpError(404, 'Meal plan not found');
    res.json({ meal_plan: await planOut(pool, r.rows[0], { forTrainer: false }) });
  } catch (err) { fail(res, err, 'get meal plan'); }
};

// GET /demo/meal-plans, /demo/meal-plans/:id — demo plans of trainers, for any user
const listDemoPlans = async (req, res) => {
  try {
    const r = await pool.query(`${P_SELECT} JOIN users u ON u.id = p.trainer_user_id WHERE p.is_demo AND u.is_trainer ORDER BY p.updated_at DESC, p.id DESC`);
    res.json({ meal_plans: await Promise.all(r.rows.map(p => planOut(pool, p, { forTrainer: false }))) });
  } catch (err) { fail(res, err, 'list demo meal plans'); }
};
const getDemoPlan = async (req, res) => {
  try {
    const r = await pool.query(`${P_SELECT} JOIN users u ON u.id = p.trainer_user_id WHERE p.id = $1 AND p.is_demo AND u.is_trainer`, [idOf(req.params.id)]);
    if (!r.rows[0]) throw httpError(404, 'Demo meal plan not found');
    res.json({ meal_plan: await planOut(pool, r.rows[0], { forTrainer: false }) });
  } catch (err) { fail(res, err, 'get demo meal plan'); }
};

module.exports = { listPlans, createPlan, getPlan, updatePlan, deletePlan, publishPlan, unpublishPlan, setPlanDemo, listMyPlans, getMyPlan, listDemoPlans, getDemoPlan };
