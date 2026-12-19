const path = require('path');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const {registerModuleRoutes} = require('./modules');
const {ok, fail} = require('./utils/response');
const agoraVideo = require('./services/agoraVideo.service');

function createApp() {
  const app = express();
  // Behind one reverse proxy (Render): trust only the nearest hop so req.ip is the
  // client address (used by OTP IP rate limits). Must be set before any middleware.
  app.set('trust proxy', 1);

  app.use(
    cors({
      origin: true,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    }),
  );
  app.use(express.json({limit: '2mb'}));
  app.use(morgan('dev'));

  // JSON GETs must not return 304 with an empty body — mobile clients need fresh data.
  app.set('etag', false);
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    next();
  });

  const healthPayload = () => {
    const videoProvider = agoraVideo.resolveVideoProvider();
    return {
      service: 'backend',
      mode: process.env.NODE_ENV === 'production' ? 'production' : 'local',
      videoProvider,
      videoConfigured: agoraVideo.hasAgoraCredentials(),
    };
  };

  app.get('/health', (_req, res) => {
    return ok(res, healthPayload(), 'OK');
  });

  app.get('/api/health', (_req, res) => {
    return ok(res, healthPayload(), 'OK');
  });

  // Default gift artwork (used when a gift has no uploaded image).
  app.use(
    '/assets/gifts',
    express.static(path.join(__dirname, '..', 'public', 'gifts'), {
      maxAge: '7d',
      fallthrough: true,
    }),
  );

  registerModuleRoutes(app);

  app.use((_req, res) => fail(res, 'Route not found', 404));

  app.use((err, _req, res, _next) => {
    console.error(err);
    return fail(res, err.message || 'Internal server error', 500);
  });

  return app;
}

module.exports = {createApp};
