const express = require('express');
const router = express.Router();
const cardioController = require('../controllers/cardioController');
const authenticate = require('../middleware/auth');

router.get('/types', cardioController.getCardioTypes);
router.get('/history', authenticate, cardioController.getHistory);
router.get('/suggested-target', authenticate, cardioController.getSuggestedTarget);  // Phase 4-4 (before /:id)
router.post('/start', authenticate, cardioController.startSession);
router.get('/:id', authenticate, cardioController.getSessionById);
router.put('/:id/notes', authenticate, cardioController.updateNotes);
router.put('/:id/finish', authenticate, cardioController.finishSession);
router.put('/:id/cancel', authenticate, cardioController.cancelSession);

module.exports = router;

