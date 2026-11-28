// backend/src/routes/adminRoutes.js
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const {
  listUsers, getUser, updateUser,
  listBugReports, updateBugReport,
  listErrorLogs, resolveErrorLog,
  logClientError, submitBugReport,
  listExercises, createExercise, updateExercise, deleteExercise,
  listExerciseReports, resolveExerciseReport,
} = require('../controllers/adminController');

// ── No auth required ───────────────────────────────────────────────────────
// Client error logging — called from ErrorBoundary even before login
// Separate rate limit to prevent abuse
const rateLimit = require('express-rate-limit');
const errorLimiter = rateLimit({
  windowMs: 60 * 1000,  // 1 minute
  max: 20,              // max 20 error reports per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
});
router.post('/errors', errorLimiter, logClientError);

// ── Auth required ──────────────────────────────────────────────────────────
router.use(auth);

// User-facing: submit a bug report
router.post('/bug-reports', submitBugReport);

// Admin-only (guard enforced inside each controller function)
router.get('/users',                      listUsers);
router.get('/users/:id',                  getUser);
router.put('/users/:id',                  updateUser);
router.get('/bug-reports',                listBugReports);
router.put('/bug-reports/:id',            updateBugReport);
router.get('/error-logs',                 listErrorLogs);
router.put('/error-logs/:id/resolve',     resolveErrorLog);

// Exercise Manager
router.get('/exercises',                    listExercises);
router.post('/exercises',                   createExercise);
router.put('/exercises/:id',                updateExercise);
router.delete('/exercises/:id',             deleteExercise);
router.get('/exercise-reports',             listExerciseReports);
router.put('/exercise-reports/:id/resolve', resolveExerciseReport);

// Global exercise aliases (Phase 1A-1; admin check inside each handler)
const ac = require('../controllers/exerciseAliasController');
router.get('/exercises/:id/aliases',         ac.listGlobalAliases);
router.post('/exercises/:id/aliases',        ac.addGlobalAlias);
router.delete('/exercise-aliases/:aliasId',  ac.deleteGlobalAlias);

// Food label-submission queue (Phase 1B-2; admin check inside each handler)
const nx = require('../controllers/nutritionExtrasController');
router.get('/label-submissions',              nx.adminListSubmissions);
router.get('/label-submissions/:id',          nx.adminGetSubmission);
router.post('/label-submissions/:id/approve', nx.adminApprove);
router.post('/label-submissions/:id/reject',  nx.adminReject);

// Exercise coverage tables (Phase 2-1; admin check inside each handler)
const cov = require('../controllers/exerciseCoverageController');
router.get('/coverage/exercises',        cov.listCoverage);
router.patch('/coverage/exercises/:id',  cov.updateCoverage);

// Trainer flag (Phase 1C-1; admin check inside the handler)
router.put('/users/:id/trainer', require('../controllers/trainerController').adminSetTrainer);

module.exports = router;
