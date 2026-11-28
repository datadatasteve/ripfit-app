// backend/src/routes/trainerRoutes.js (Phase 1C-1)
//   /api/v1/trainer-invites  invite links (preview and signup need no login)
//   /api/v1/my-trainers      the client's side of a relationship
//   /api/v1/trainer          the trainer's side; client data lives under
//                            /trainer/clients/:clientId/... and every such
//                            route goes through requireTrainerAccess(category)
const express = require('express');
const rateLimit = require('express-rate-limit');
const authenticate = require('../middleware/auth');
const tc = require('../controllers/trainerController');
const td = require('../controllers/trainerDataController');
const nc = require('../controllers/notificationController');
const tcc = require('../controllers/trainerContentController');
const mp = require('../controllers/mealPlanController');
const msg = require('../controllers/messageController');
const dc = require('../controllers/dummyClientController');
const { requireTrainerAccess } = require('../utils/trainerAccess');

// Public invite endpoints: a tighter limit per IP, as for the calendar feed.
const inviteLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });

const invites = express.Router();
invites.get('/preview/:token', inviteLimiter, tc.previewInvite);
invites.post('/signup/:token', inviteLimiter, tc.signupFromInvite);
invites.use(authenticate);
invites.get('/', tc.listInvites);
invites.post('/', tc.createInvite);
invites.delete('/:id', tc.cancelInvite);
invites.post('/accept/:token', inviteLimiter, tc.acceptInvite);

const myTrainers = express.Router();
myTrainers.use(authenticate);
myTrainers.get('/', tc.listMyTrainers);
myTrainers.get('/setting-changes', tc.clientSettingChanges);
myTrainers.get('/assignments', tcc.listMyAssignments);                 // Phase 1C-2
myTrainers.post('/:id/accept', tc.clientAccept);
myTrainers.post('/:id/decline', tc.clientDecline);
myTrainers.get('/:id/access-log', tc.clientAccessLog);
myTrainers.post('/:id/revoke', tc.clientRevoke);
myTrainers.get('/:id/retained', tc.clientRetained);
myTrainers.get('/:id/retained/:copyId', tc.clientRetainedView);
myTrainers.get('/:id/export', tc.clientExport);

const trainer = express.Router();
trainer.use(authenticate, tc.requireTrainer);
trainer.get('/clients', tc.listClients);
trainer.put('/clients/:clientId/categories', tc.setCategories);
trainer.get('/retained', tc.trainerRetained);
trainer.get('/retained/:id/export', tc.trainerRetainedExport);
trainer.put('/content/:kind/:id/demo', tcc.setDemo);                   // Phase 1C-2 (own content only)
// Phase 1C-2: the trainer's meal plans (own content; publishing checks each relationship)
trainer.get('/meal-plans', mp.listPlans);
trainer.post('/meal-plans', mp.createPlan);
trainer.get('/meal-plans/:id', mp.getPlan);
trainer.put('/meal-plans/:id', mp.updatePlan);
trainer.delete('/meal-plans/:id', mp.deletePlan);
trainer.post('/meal-plans/:id/publish', mp.publishPlan);
trainer.post('/meal-plans/:id/unpublish', mp.unpublishPlan);
trainer.put('/meal-plans/:id/demo', mp.setPlanDemo);
// Phase 1C-2: the caller's own dummy clients
trainer.get('/dummy-clients', dc.listDummies);
trainer.post('/dummy-clients', dc.createDummies);
trainer.post('/dummy-clients/reset', dc.resetDummies);

// Client data: every route here goes through requireTrainerAccess(category).
// tests/trainerRoutes.test.js fails if one does not.
const clientData = express.Router({ mergeParams: true });
clientData.get('/workouts',                requireTrainerAccess('workout'), td.listWorkouts);
clientData.get('/workouts/:workoutId',     requireTrainerAccess('workout'), td.getWorkout);
clientData.get('/programs',                requireTrainerAccess('workout'), td.listPrograms);
clientData.get('/programs/:programId',     requireTrainerAccess('workout'), td.getProgram);
clientData.get('/settings',                requireTrainerAccess('workout'), td.getSettings);
clientData.put('/settings',                requireTrainerAccess('workout', 'settings'), td.putSettings);
clientData.get('/nutrition/days/:date',    requireTrainerAccess('nutrition'), td.getNutritionDay);
clientData.get('/body/measurements',       requireTrainerAccess('body_composition'), td.listMeasurements);
// Phase 1C-2: assignments (programs and routines are workout content)
clientData.get('/assignments',                          requireTrainerAccess('workout'), tcc.listClientAssignments);
clientData.post('/assignments',                         requireTrainerAccess('workout', 'assign'), tcc.createAssignment);
clientData.post('/assignments/:assignmentId/revoke',    requireTrainerAccess('workout', 'assign'), tcc.revokeAssignment);
for (const c of ['workout', 'nutrition', 'body_composition']) {
  clientData.get(`/export/${c}`, requireTrainerAccess(c, 'export'), tc.exportCategory(c));
}
trainer.use('/clients/:clientId', clientData);

const notifications = express.Router();
notifications.use(authenticate);
notifications.get('/', nc.listNotifications);
notifications.put('/read-all', nc.markAllRead);
notifications.put('/:id/read', nc.markRead);

// Phase 1C-2: demo content, readable by any logged-in user
const demo = express.Router();
demo.use(authenticate);
demo.get('/programs', tcc.listDemo('programs'));
demo.get('/programs/:id', tcc.getDemoProgram);
demo.get('/routines', tcc.listDemo('routines'));
demo.get('/routines/:id', tcc.getDemoRoutine);
demo.get('/meal-plans', mp.listDemoPlans);
demo.get('/meal-plans/:id', mp.getDemoPlan);

// Phase 1C-2: meal plans published to me, and messaging
const mealPlans = express.Router();
mealPlans.use(authenticate);
mealPlans.get('/', mp.listMyPlans);
mealPlans.get('/:id', mp.getMyPlan);

const messages = express.Router();
messages.use(authenticate);
messages.get('/threads', msg.listThreads);
messages.get('/threads/:threadId', msg.getThread);
messages.put('/threads/:threadId/read', msg.markThreadRead);
messages.post('/with/:userId', msg.sendMessage);

module.exports = { invites, myTrainers, trainer, clientData, notifications, demo, mealPlans, messages };
