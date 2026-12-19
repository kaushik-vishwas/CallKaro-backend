// Starts the backend with .env.staging.local (dev OTP, test database).
// dotenv does not override variables that are already set, so these win over .env.
const path = require('path');
require('dotenv').config({path: path.join(__dirname, '..', '.env.staging.local')});
require('../src/server.js');
