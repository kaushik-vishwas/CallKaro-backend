const {ok, fail} = require('../utils/response');
const adminDashboardService = require('../services/adminDashboard.service');

const SECTIONS = ['kpis', 'revenue', 'idle', 'activity'];

async function getDashboard(req, res) {
  try {
    const q = req.query || {};
    // Legacy single range still works as a default for every section.
    const fallback = q.rangeDays || q.days || 7;
    const sections = String(q.sections || '')
      .split(',')
      .map(s => s.trim())
      .filter(s => SECTIONS.includes(s));
    const dashboard = await adminDashboardService.getDashboardOverview({
      kpiDays: q.kpiDays || fallback,
      revenueDays: q.revenueDays || fallback,
      idleDays: q.idleDays || fallback,
      sections: sections.length ? sections : SECTIONS,
    });
    return ok(res, {dashboard}, 'Dashboard fetched');
  } catch (error) {
    console.error('[admin.getDashboard]', error);
    return fail(res, 'Failed to fetch dashboard.', 500);
  }
}

async function getIdleReceivers(req, res) {
  try {
    const q = req.query || {};
    const data = await adminDashboardService.getIdleReceivers({
      days: q.days || q.rangeDays || 7,
      page: q.page || 1,
      limit: q.limit || 10,
    });
    return ok(res, data, 'Idle receivers fetched');
  } catch (error) {
    console.error('[admin.getIdleReceivers]', error);
    return fail(res, 'Failed to fetch idle receivers.', 500);
  }
}

module.exports = {
  getDashboard,
  getIdleReceivers,
};
