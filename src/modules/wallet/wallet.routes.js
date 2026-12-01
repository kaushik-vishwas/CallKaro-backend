const express = require('express');
const callerController = require('../../controllers/caller.controller');
const rewardCampaignController = require('../../controllers/rewardCampaign.controller');
const rechargeOfferController = require('../../controllers/rechargeOffer.controller');
const {authRequired} = require('../../middleware/auth');

const router = express.Router();

router.get('/campaigns', authRequired, rewardCampaignController.callerCampaigns);
router.post(
  '/campaigns/:id/claim',
  authRequired,
  rewardCampaignController.claimCallerCampaign,
);

router.post('/claim-welcome-talk', authRequired, callerController.claimWelcomeTalk);
router.post('/consume-welcome-talk', authRequired, callerController.consumeWelcomeTalk);
router.get('/rewards-status', authRequired, callerController.rewardsStatus);
router.get('/milestones', authRequired, callerController.milestonesStatus);
router.post(
  '/milestones/:minutes/claim',
  authRequired,
  callerController.claimMilestone,
);
router.get(
  '/wallet-transactions',
  authRequired,
  callerController.walletTransactions,
);
router.get(
  '/support/categories',
  authRequired,
  callerController.listSupportCategories,
);
router.get(
  '/support/tickets',
  authRequired,
  callerController.listSupportTickets,
);
router.post(
  '/support/tickets',
  authRequired,
  callerController.createSupportTicket,
);
router.get(
  '/support/tickets/:ticketId',
  authRequired,
  callerController.getSupportTicket,
);
router.get('/recharge-packs', authRequired, callerController.rechargePacks);
router.post('/recharge/create-order', authRequired, callerController.createOrder);
router.post('/recharge/verify-payment', authRequired, callerController.verifyPayment);
router.get('/recharge-offers', authRequired, rechargeOfferController.callerOfferState);
router.post(
  '/recharge-offers/create-order',
  authRequired,
  rechargeOfferController.callerCreateOfferOrder,
);
router.get('/vip-status', authRequired, callerController.vipStatus);
router.post('/vip/create-order', authRequired, callerController.createVipOrder);
router.post('/vip/verify-payment', authRequired, callerController.verifyVipPayment);
router.post('/vip/activate', authRequired, callerController.activateVip);

module.exports = router;
