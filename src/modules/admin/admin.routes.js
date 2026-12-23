const express = require('express');
const {adminAuthRequired} = require('../../middleware/auth');
const {ok} = require('../../utils/response');
const adminController = require('../../controllers/admin.controller');
const adminAgentsController = require('../../controllers/adminAgents.controller');
const adminCallersController = require('../../controllers/adminCallers.controller');
const adminReceiversController = require('../../controllers/adminReceivers.controller');
const adminTransactionsController = require('../../controllers/adminTransactions.controller');
const adminReportsController = require('../../controllers/adminReports.controller');
const adminSupportTicketsController = require('../../controllers/adminSupportTickets.controller');
const adminVipController = require('../../controllers/adminVip.controller');
const adminDashboardController = require('../../controllers/adminDashboard.controller');
const adminWithdrawalsController = require('../../controllers/adminWithdrawals.controller');
const adminComplianceController = require('../../controllers/adminCompliance.controller');
const adminAnalyticsController = require('../../controllers/adminAnalytics.controller');
const adminRechargePacksController = require('../../controllers/adminRechargePacks.controller');
const adminAnnouncementsController = require('../../controllers/adminAnnouncements.controller');
const adminCallRatesController = require('../../controllers/adminCallRates.controller');
const adminGiftsController = require('../../controllers/adminGifts.controller');
const rewardCampaignController = require('../../controllers/rewardCampaign.controller');
const rechargeOfferController = require('../../controllers/rechargeOffer.controller');
const pushController = require('../../controllers/pushNotification.controller');
const withdrawalRulesController = require('../../controllers/adminWithdrawalRules.controller');
const weeklyTargetController = require('../../controllers/weeklyTarget.controller');

const router = express.Router();

router.get('/health', (_req, res) => {
  return ok(res, {module: 'admin', ready: true}, 'Admin module ready');
});

router.post('/login', adminController.login);
router.post('/verify-2fa', adminController.verify2fa);
router.post('/resend-2fa', adminController.resend2fa);
router.post('/forgot-password', adminController.forgotPassword);
router.post('/reset-password', adminController.resetPassword);

router.get('/me', adminAuthRequired, adminController.me);
router.patch('/me', adminAuthRequired, adminController.updateProfile);
router.post(
  '/change-password',
  adminAuthRequired,
  adminController.changePassword,
);
router.get('/settings/wallet', adminAuthRequired, adminController.getWallet);
router.get('/settings/help', adminAuthRequired, adminController.getHelp);
router.put(
  '/settings/help',
  adminAuthRequired,
  require('../../controllers/adminMoneySettings.controller').updateHelpSupport,
);
router.get('/settings/bank', adminAuthRequired, adminController.getBank);
router.post(
  '/settings/bank/send-otp',
  adminAuthRequired,
  adminController.sendBankOtp,
);
router.post(
  '/settings/bank/verify-otp',
  adminAuthRequired,
  adminController.verifyBankOtp,
);
router.post(
  '/settings/bank/confirm',
  adminAuthRequired,
  adminController.confirmBank,
);

router.get(
  '/dashboard',
  adminAuthRequired,
  adminDashboardController.getDashboard,
);

router.get(
  '/dashboard/financial',
  adminAuthRequired,
  adminDashboardController.getFinancialSummary,
);

router.get(
  '/dashboard/idle-receivers',
  adminAuthRequired,
  adminDashboardController.getIdleReceivers,
);

router.get(
  '/dashboard/idle-callers',
  adminAuthRequired,
  adminDashboardController.getIdleCallers,
);

router.get(
  '/admin-earnings',
  adminAuthRequired,
  adminDashboardController.getAdminEarnings,
);

router.get(
  '/notifications',
  adminAuthRequired,
  require('../../controllers/adminNotifications.controller').listNotifications,
);
router.get(
  '/notifications/unread-count',
  adminAuthRequired,
  require('../../controllers/adminNotifications.controller').unreadCount,
);
router.post(
  '/notifications/read-all',
  adminAuthRequired,
  require('../../controllers/adminNotifications.controller').markAllRead,
);
router.post(
  '/notifications/:id/read',
  adminAuthRequired,
  require('../../controllers/adminNotifications.controller').markRead,
);

router.get('/agents/stats', adminAuthRequired, adminAgentsController.agentStats);
router.get('/agents', adminAuthRequired, adminAgentsController.listAgents);
router.post('/agents', adminAuthRequired, adminAgentsController.createAgent);
router.get('/agents/:id', adminAuthRequired, adminAgentsController.getAgent);
router.patch('/agents/:id', adminAuthRequired, adminAgentsController.updateAgent);
router.post(
  '/agents/:id/reset-password',
  adminAuthRequired,
  adminAgentsController.resetAgentPassword,
);
router.get(
  '/agents/:id/commission-ledger',
  adminAuthRequired,
  adminAgentsController.commissionLedger,
);

router.get('/callers/stats', adminAuthRequired, adminCallersController.callerStats);
router.get('/callers', adminAuthRequired, adminCallersController.listCallers);
router.get('/callers/:id', adminAuthRequired, adminCallersController.getCaller);
router.patch(
  '/callers/:id',
  adminAuthRequired,
  adminCallersController.updateCaller,
);
router.post(
  '/callers/:id/reset-password',
  adminAuthRequired,
  adminCallersController.resetCallerPassword,
);

router.get(
  '/receivers/stats',
  adminAuthRequired,
  adminReceiversController.receiverStats,
);
router.get(
  '/receivers/pending',
  adminAuthRequired,
  adminReceiversController.listPending,
);
router.get('/receivers', adminAuthRequired, adminReceiversController.listReceivers);
router.get('/receivers/:id', adminAuthRequired, adminReceiversController.getReceiver);
router.patch(
  '/receivers/:id',
  adminAuthRequired,
  adminReceiversController.updateReceiver,
);
router.post(
  '/receivers/:id/assign-agent',
  adminAuthRequired,
  adminReceiversController.assignAgent,
);
router.post(
  '/receivers/:id/approve',
  adminAuthRequired,
  adminReceiversController.approveReceiver,
);
router.post(
  '/receivers/:id/reject',
  adminAuthRequired,
  adminReceiversController.rejectReceiver,
);
router.post(
  '/receivers/:id/request-changes',
  adminAuthRequired,
  adminReceiversController.requestChanges,
);
router.post(
  '/receivers/:id/terminate',
  adminAuthRequired,
  adminReceiversController.terminateReceiver,
);

router.get(
  '/transactions/stats',
  adminAuthRequired,
  adminTransactionsController.transactionStats,
);
router.get(
  '/transactions',
  adminAuthRequired,
  adminTransactionsController.listTransactions,
);
router.get(
  '/transactions/:id',
  adminAuthRequired,
  adminTransactionsController.getTransaction,
);

router.get(
  '/withdrawals/stats',
  adminAuthRequired,
  adminWithdrawalsController.withdrawalStats,
);
router.get(
  '/withdrawals',
  adminAuthRequired,
  adminWithdrawalsController.listWithdrawals,
);
router.get(
  '/withdrawals/:id',
  adminAuthRequired,
  adminWithdrawalsController.getWithdrawal,
);
router.patch(
  '/withdrawals/:id',
  adminAuthRequired,
  adminWithdrawalsController.updateWithdrawal,
);

router.get('/reports/stats', adminAuthRequired, adminReportsController.reportStats);
router.get('/reports', adminAuthRequired, adminReportsController.listReports);
router.get('/reports/:id', adminAuthRequired, adminReportsController.getReport);
router.post(
  '/reports/:id/ignore',
  adminAuthRequired,
  adminReportsController.ignoreReport,
);
router.post(
  '/reports/:id/terminate',
  adminAuthRequired,
  adminReportsController.terminateReport,
);

router.get(
  '/compliance/stats',
  adminAuthRequired,
  adminComplianceController.caseStats,
);
router.get(
  '/compliance/cases',
  adminAuthRequired,
  adminComplianceController.listCases,
);
router.get(
  '/compliance/cases/:id',
  adminAuthRequired,
  adminComplianceController.getCase,
);
router.post(
  '/compliance/cases/:id/assign',
  adminAuthRequired,
  adminComplianceController.assignCase,
);
router.post(
  '/compliance/cases/:id/dismiss',
  adminAuthRequired,
  adminComplianceController.dismissCase,
);
router.post(
  '/compliance/cases/:id/block',
  adminAuthRequired,
  adminComplianceController.blockCase,
);

router.get(
  '/support-tickets/stats',
  adminAuthRequired,
  adminSupportTicketsController.supportTicketStats,
);
router.get(
  '/support-tickets',
  adminAuthRequired,
  adminSupportTicketsController.listSupportTickets,
);
router.get(
  '/support-tickets/:id',
  adminAuthRequired,
  adminSupportTicketsController.getSupportTicket,
);
router.patch(
  '/support-tickets/:id/status',
  adminAuthRequired,
  adminSupportTicketsController.updateSupportTicketStatus,
);

router.get(
  '/call-rates',
  adminAuthRequired,
  adminCallRatesController.listCallRates,
);
const adminMoneySettingsController = require('../../controllers/adminMoneySettings.controller');
router.get('/money-settings', adminAuthRequired, adminMoneySettingsController.getMoneySettings);
router.put('/money-settings', adminAuthRequired, adminMoneySettingsController.updateMoneySettings);
router.put(
  '/call-split',
  adminAuthRequired,
  adminCallRatesController.updateCallSplit,
);
router.put(
  '/coin-value',
  adminAuthRequired,
  adminCallRatesController.updateCoinValue,
);
router.patch(
  '/call-rates/:level',
  adminAuthRequired,
  adminCallRatesController.updateCallRate,
);

router.get('/gifts', adminAuthRequired, adminGiftsController.listGifts);
router.post('/gifts', adminAuthRequired, adminGiftsController.createGift);
// Declared before '/gifts/:id' so 'split' is not treated as a gift id.
router.get('/gifts/split', adminAuthRequired, adminGiftsController.getSplit);
router.patch('/gifts/split', adminAuthRequired, adminGiftsController.updateSplit);
router.patch('/gifts/:id', adminAuthRequired, adminGiftsController.updateGift);
router.delete('/gifts/:id', adminAuthRequired, adminGiftsController.deleteGift);
router.post(
  '/gifts/:id/media',
  adminAuthRequired,
  adminGiftsController.uploadGiftMedia,
);
router.get(
  '/gifts/transactions',
  adminAuthRequired,
  adminGiftsController.listTransactions,
);
router.get('/gifts/summary', adminAuthRequired, adminGiftsController.getSummary);

// Weekly coin targets (company → receiver). 'settle' is declared before ':id' routes.
router.get('/weekly-targets', adminAuthRequired, weeklyTargetController.listTargets);
router.post('/weekly-targets', adminAuthRequired, weeklyTargetController.createTarget);
router.post('/weekly-targets/settle', adminAuthRequired, weeklyTargetController.settle);
router.get('/weekly-targets/:id/report', adminAuthRequired, weeklyTargetController.getReport);
router.patch('/weekly-targets/:id', adminAuthRequired, weeklyTargetController.updateTarget);

router.get(
  '/reward-campaigns',
  adminAuthRequired,
  rewardCampaignController.adminListCampaigns,
);
router.post(
  '/reward-campaigns',
  adminAuthRequired,
  rewardCampaignController.adminCreateCampaign,
);
router.patch(
  '/reward-campaigns/:id',
  adminAuthRequired,
  rewardCampaignController.adminUpdateCampaign,
);
router.get(
  '/reward-campaigns/:id/report',
  adminAuthRequired,
  rewardCampaignController.adminCampaignReport,
);
router.get(
  '/reward-campaigns/:id/callers/:callerId',
  adminAuthRequired,
  rewardCampaignController.adminCallerHistory,
);

router.get('/withdrawal-rules', adminAuthRequired, withdrawalRulesController.getRules);
router.put('/withdrawal-rules', adminAuthRequired, withdrawalRulesController.updateRules);
router.get('/withdrawal-rules/receivers', adminAuthRequired, withdrawalRulesController.listReceivers);
router.get('/withdrawal-rules/receivers/:receiverId', adminAuthRequired, withdrawalRulesController.receiverDetail);

router.get('/push/settings', adminAuthRequired, pushController.adminGetSettings);
router.put('/push/settings', adminAuthRequired, pushController.adminUpdateSettings);
router.get('/push/report', adminAuthRequired, pushController.adminReport);
router.get('/push/deliveries', adminAuthRequired, pushController.adminDeliveries);

router.get(
  '/recharge-offers',
  adminAuthRequired,
  rechargeOfferController.adminOverview,
);
router.patch(
  '/recharge-offers/settings',
  adminAuthRequired,
  rechargeOfferController.adminUpdateSettings,
);
router.post(
  '/recharge-offers/offers',
  adminAuthRequired,
  rechargeOfferController.adminCreateOffer,
);
router.patch(
  '/recharge-offers/offers/:id',
  adminAuthRequired,
  rechargeOfferController.adminUpdateOffer,
);
router.delete(
  '/recharge-offers/offers/:id',
  adminAuthRequired,
  rechargeOfferController.adminDeleteOffer,
);
router.get(
  '/recharge-offers/stats',
  adminAuthRequired,
  rechargeOfferController.adminStats,
);
router.get(
  '/recharge-offers/callers',
  adminAuthRequired,
  rechargeOfferController.adminCallers,
);
router.get(
  '/recharge-offers/callers/:callerId',
  adminAuthRequired,
  rechargeOfferController.adminCallerHistory,
);

router.get(
  '/recharge-packs',
  adminAuthRequired,
  adminRechargePacksController.listRechargePacks,
);
router.post(
  '/recharge-packs',
  adminAuthRequired,
  adminRechargePacksController.createRechargePack,
);
router.patch(
  '/recharge-packs/:id',
  adminAuthRequired,
  adminRechargePacksController.updateRechargePack,
);
router.delete(
  '/recharge-packs/:id',
  adminAuthRequired,
  adminRechargePacksController.deleteRechargePack,
);

router.get(
  '/announcements',
  adminAuthRequired,
  adminAnnouncementsController.listAnnouncements,
);
router.post(
  '/announcements',
  adminAuthRequired,
  adminAnnouncementsController.sendAnnouncement,
);

router.get('/vip/plans', adminAuthRequired, adminVipController.listVipPlans);
router.patch('/vip/plans/:id', adminAuthRequired, adminVipController.updateVipPlan);
router.get(
  '/vip/analytics',
  adminAuthRequired,
  adminVipController.vipAnalytics,
);
router.get('/vip/users', adminAuthRequired, adminVipController.listVipUsers);
router.get('/vip/users/:id', adminAuthRequired, adminVipController.getVipUser);

router.get(
  '/analytics/overview',
  adminAuthRequired,
  adminAnalyticsController.overview,
);
router.get(
  '/analytics/packages',
  adminAuthRequired,
  adminAnalyticsController.packages,
);
router.get(
  '/analytics/callers',
  adminAuthRequired,
  adminAnalyticsController.callers,
);
router.get(
  '/analytics/receivers',
  adminAuthRequired,
  adminAnalyticsController.receivers,
);
router.get(
  '/analytics/agents',
  adminAuthRequired,
  adminAnalyticsController.agents,
);
router.get(
  '/analytics/gross-profit',
  adminAuthRequired,
  adminAnalyticsController.grossProfit,
);
router.get(
  '/analytics/net-profit',
  adminAuthRequired,
  adminAnalyticsController.netProfit,
);

module.exports = router;
