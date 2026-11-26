const multer = require('multer');
const {ok, fail} = require('../utils/response');
const service = require('../services/gift.service');

const MAX_MEDIA_BYTES = Number(process.env.UPLOAD_MAX_GIFT_MB || 10) * 1024 * 1024;
const ALLOWED_MEDIA = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
]);

/** Gift images or animations (PNG/JPEG/WebP/GIF, or MP4/WebM). Field name: 'file'. */
const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: {fileSize: MAX_MEDIA_BYTES},
  fileFilter(_req, file, cb) {
    const mime = String(file.mimetype || '').toLowerCase().split(';')[0].trim();
    if (ALLOWED_MEDIA.has(mime)) return cb(null, true);
    cb(new Error('Gift media must be PNG, JPEG, WebP, GIF, MP4 or WebM.'));
  },
}).single('file');

function errorStatus(error) {
  return error?.statusCode || error?.status || 500;
}

async function listGifts(req, res) {
  try {
    const gifts = await service.listAllGifts();
    const split = await service.getSettings();
    return ok(res, {gifts, categories: require('../models/Gift').GIFT_CATEGORIES, split}, 'Gifts fetched');
  } catch (error) {
    console.error('[admin.listGifts]', error);
    return fail(res, 'Failed to fetch gifts.', 500);
  }
}

async function createGift(req, res) {
  try {
    const gift = await service.createGift(req.body || {});
    return ok(res, {gift}, 'Gift created', 201);
  } catch (error) {
    console.error('[admin.createGift]', error);
    return fail(res, error.message || 'Failed to create gift.', errorStatus(error));
  }
}

async function updateGift(req, res) {
  try {
    const gift = await service.updateGift(req.params.id, req.body || {});
    if (!gift) return fail(res, 'Gift not found.', 404);
    return ok(res, {gift}, 'Gift updated');
  } catch (error) {
    console.error('[admin.updateGift]', error);
    return fail(res, error.message || 'Failed to update gift.', errorStatus(error));
  }
}

async function deleteGift(req, res) {
  try {
    const deleted = await service.deleteGift(req.params.id);
    if (!deleted) return fail(res, 'Gift not found.', 404);
    return ok(res, {id: req.params.id}, 'Gift deleted');
  } catch (error) {
    console.error('[admin.deleteGift]', error);
    return fail(res, error.message || 'Failed to delete gift.', errorStatus(error));
  }
}

function uploadGiftMedia(req, res) {
  mediaUpload(req, res, async uploadErr => {
    if (uploadErr) {
      return fail(res, uploadErr.message || 'Upload failed.', 400);
    }
    if (!req.file) {
      return fail(res, 'Choose an image or animation to upload.', 400);
    }
    try {
      const gift = await service.attachGiftMedia(req.params.id, {
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimeType: String(req.file.mimetype || 'image/png').toLowerCase().split(';')[0],
      });
      if (!gift) return fail(res, 'Gift not found.', 404);
      return ok(res, {gift}, 'Gift media uploaded');
    } catch (error) {
      console.error('[admin.uploadGiftMedia]', error);
      return fail(res, error.message || 'Failed to upload gift media.', errorStatus(error));
    }
  });
}

async function getSplit(req, res) {
  try {
    const split = await service.getSettings();
    return ok(res, {split}, 'Gift split fetched');
  } catch (error) {
    console.error('[admin.getGiftSplit]', error);
    return fail(res, 'Failed to fetch gift split.', 500);
  }
}

async function updateSplit(req, res) {
  try {
    const split = await service.updateSettings(req.body || {});
    return ok(res, {split}, 'Gift split updated');
  } catch (error) {
    console.error('[admin.updateGiftSplit]', error);
    return fail(res, error.message || 'Failed to update gift split.', errorStatus(error));
  }
}

async function listTransactions(req, res) {
  try {
    const result = await service.listTransactions(req.query || {});
    return ok(res, result, 'Gift transactions fetched');
  } catch (error) {
    console.error('[admin.listGiftTransactions]', error);
    return fail(res, 'Failed to fetch gift transactions.', 500);
  }
}

async function getSummary(req, res) {
  try {
    const summary = await service.getSummary();
    return ok(res, {summary}, 'Gift summary fetched');
  } catch (error) {
    console.error('[admin.getGiftSummary]', error);
    return fail(res, 'Failed to fetch gift summary.', 500);
  }
}

module.exports = {
  listGifts,
  createGift,
  updateGift,
  deleteGift,
  uploadGiftMedia,
  getSplit,
  updateSplit,
  listTransactions,
  getSummary,
};
