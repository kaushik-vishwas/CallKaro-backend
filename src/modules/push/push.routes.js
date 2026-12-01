const express = require('express');
const {authRequired} = require('../../middleware/auth');
const pushController = require('../../controllers/pushNotification.controller');

/** Caller-facing push endpoints. Mounted under /api/caller. */
const router = express.Router();

router.post('/push/devices', authRequired, pushController.registerDevice);
router.post('/push/devices/unregister', authRequired, pushController.unregisterDevice);
router.get('/push/preferences', authRequired, pushController.getPreference);
router.patch('/push/preferences', authRequired, pushController.setPreference);
router.post('/push/deliveries/:deliveryId/click', authRequired, pushController.recordClick);
router.get('/receivers/:receiverId/card', authRequired, pushController.receiverCard);

module.exports = router;
