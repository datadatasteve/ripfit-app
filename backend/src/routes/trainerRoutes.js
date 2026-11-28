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
for (const c of ['workout', 'nutrition', 'body_composition']) {
  clientData.get(`/export/${c}`, requireTrainerAccess(c, 'export'), tc.exportCategory(c));
}
trainer.use('/clients/:clientId', clientData);

const notifications = express.Router();
notifications.use(authenticate);
notifications.get('/', nc.listNotifications);
notifications.put('/read-all', nc.markAllRead);
notifications.put('/:id/read', nc.markRead);

module.exports = { invites, myTrainers, trainer, clientData, notifications };
