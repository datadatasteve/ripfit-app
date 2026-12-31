// backend/src/controllers/exerciseCoverageController.js
// Phase 2-1: admin coverage tables — exercises with / without video, and with /
// without muscle mapping — with filters, paging and inline edit.
const { pool } = require('../config/database');
const V = require('../utils/validate');
const { checkVideoLink } = require('../utils/videoLink');
const { CANONICAL_MUSCLES, CANONICAL_SET } = require('../utils/muscles');

function fail(res, err, what) {
  if ([400, 403, 404].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}
const httpError = (code, message) => Object.assign(new Error(message), { statusCode: code });

async function requireAdmin(req) {
  const r = await pool.query('SELECT is_admin FROM users WHERE id = $1', [req.user.userId]);
  if (!r.rows[0]?.is_admin) throw httpError(403, 'Admin access required');
}

const HAS_VIDEO = `(NULLIF(btrim(e.video_url_male), '') IS NOT NULL OR NULLIF(btrim(e.video_url_female), '') IS NOT NULL)`;
const HAS_MUSCLES = `(COALESCE(cardinality(e.muscles_primary), 0) > 0)`;

// GET /admin/coverage/exercises?coverage=video|muscles&has=with|without|all&review=draft|reviewed|all&q=&category=&page=&page_size=
const listCoverage = async (req, res) => {
  try {
    await requireAdmin(req);
    const q = req.query;
    const coverage = V.take(V.oneOf(q.coverage ?? 'video', 'coverage', ['video', 'muscles'], { required: true }));
    const has = V.take(V.oneOf(q.has ?? 'all', 'has', ['with', 'without', 'all'], { required: true }));
    const review = V.take(V.oneOf(q.review ?? 'all', 'review', ['draft', 'reviewed', 'all'], { required: true }));
    const search = V.take(V.text(q.q, 'q', 100));
    const category = V.take(V.text(q.category, 'category', 50));
    const page = V.take(V.intIn(q.page ?? 1, 'page', 1, 100000));
    const size = V.take(V.intIn(q.page_size ?? 50, 'page_size', 1, 200));
    const flag = coverage === 'video' ? HAS_VIDEO : HAS_MUSCLES;
    const where = [`NOT COALESCE(e.is_custom, FALSE)`];
    const params = [];
    if (has === 'with') where.push(flag);
    if (has === 'without') where.push(`NOT ${flag}`);
    if (review !== 'all') { params.push(review); where.push(`e.review_status = $${params.length}`); }
    if (search) { params.push(`%${search.toLowerCase()}%`); where.push(`lower(e.name) LIKE $${params.length}`); }
    if (category) { params.push(category.toLowerCase()); where.push(`lower(e.category) = $${params.length}`); }
    const w = where.join(' AND ');
    const base = [`NOT COALESCE(e.is_custom, FALSE)`];
    const counts = (await pool.query(
      `SELECT COUNT(*) FILTER (WHERE ${flag})::int AS with, COUNT(*) FILTER (WHERE NOT ${flag})::int AS without, COUNT(*)::int AS all FROM exercises e WHERE ${base.join(' AND ')}`
    )).rows[0];
    const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM exercises e WHERE ${w}`, params)).rows[0].n;
    params.push(size, (page - 1) * size);
    const rows = (await pool.query(
      `SELECT e.id, e.name, e.category, e.subcategory, e.equipment_type, e.video_url_male, e.video_url_female,
              COALESCE(e.muscles_primary, '{}') AS muscles_primary, COALESCE(e.muscles_secondary, '{}') AS muscles_secondary, e.muscles_source,
              e.review_status, e.source_name, e.source_license, e.attribution_text,
              ${HAS_VIDEO} AS has_video, ${HAS_MUSCLES} AS has_muscles
       FROM exercises e WHERE ${w} ORDER BY lower(e.name), e.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )).rows;
    res.json({ coverage, has, page, page_size: size, total, counts, muscles: CANONICAL_MUSCLES, exercises: rows });
  } catch (err) { fail(res, err, 'list coverage'); }
};

function musclesArg(raw, field) {
  if (raw === null) return [];
  if (!Array.isArray(raw)) throw V.badRequest(`${field} must be a list of muscles`);
  const out = [...new Set(raw.map(m => String(m).trim().toLowerCase()).filter(Boolean))];
  const bad = out.filter(m => !CANONICAL_SET.has(m));
  if (bad.length) throw V.badRequest(`${field} has unknown muscle(s): ${bad.join(', ')}. Use: ${CANONICAL_MUSCLES.join(', ')}`);
  return out;
}

// PATCH /admin/coverage/exercises/:id  { video_url_male?, video_url_female?, muscles_primary?, muscles_secondary?, review_status? }
const updateCoverage = async (req, res) => {
  try {
    await requireAdmin(req);
    const b = req.body || {};
    const allowed = ['video_url_male', 'video_url_female', 'muscles_primary', 'muscles_secondary', 'review_status'];
    const unknown = Object.keys(b).filter(k => !allowed.includes(k));
    if (unknown.length) throw V.badRequest(`Unknown field(s): ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`);
    if (!Object.keys(b).length) throw V.badRequest('Nothing to change');
    const sets = [], params = [];
    if ('review_status' in b) {
      const rs = V.take(V.oneOf(b.review_status, 'review_status', ['reviewed', 'draft'], { required: true }));
      params.push(rs); sets.push(`review_status = $${params.length}`);
    }
    for (const k of ['video_url_male', 'video_url_female']) {
      if (!(k in b)) continue;
      const r = checkVideoLink(b[k], k === 'video_url_male' ? 'Male video link' : 'Female video link');
      if (r.error) throw V.badRequest(r.error);
      params.push(r.value); sets.push(`${k} = $${params.length}`);
    }
    let prim, sec;
    if ('muscles_primary' in b) prim = musclesArg(b.muscles_primary, 'muscles_primary');
    if ('muscles_secondary' in b) sec = musclesArg(b.muscles_secondary, 'muscles_secondary');
    if (prim) { params.push(prim); sets.push(`muscles_primary = $${params.length}`); }
    if (sec) { params.push(sec); sets.push(`muscles_secondary = $${params.length}`); }
    if (prim || sec) sets.push(`muscles_source = 'admin'`);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw httpError(404, 'Exercise not found');
    params.push(id);
    const r = await pool.query(
      `UPDATE exercises e SET ${sets.join(', ')} WHERE e.id = $${params.length}
       RETURNING e.id, e.name, e.category, e.video_url_male, e.video_url_female, COALESCE(e.muscles_primary, '{}') AS muscles_primary,
                 COALESCE(e.muscles_secondary, '{}') AS muscles_secondary, e.muscles_source, e.review_status, ${HAS_VIDEO} AS has_video, ${HAS_MUSCLES} AS has_muscles`,
      params
    );
    if (!r.rows[0]) throw httpError(404, 'Exercise not found');
    // A muscle in both lists stays primary only (same rule as the backfill).
    if (r.rows[0].muscles_primary.some(m => r.rows[0].muscles_secondary.includes(m))) {
      const sec2 = r.rows[0].muscles_secondary.filter(m => !r.rows[0].muscles_primary.includes(m));
      await pool.query(`UPDATE exercises SET muscles_secondary = $2 WHERE id = $1`, [id, sec2]);
      r.rows[0].muscles_secondary = sec2;
    }
    res.json({ exercise: r.rows[0] });
  } catch (err) { fail(res, err, 'update coverage'); }
};

module.exports = { listCoverage, updateCoverage };
