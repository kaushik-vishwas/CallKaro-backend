const {config} = require('../config');

/** Message for suspended accounts. Shows the admin contact from env when set. */
function suspendedMessage() {
  const email = config.adminContactEmail;
  return email
    ? `Your account is suspended. Contact admin at ${email}.`
    : 'Your account is suspended. Contact admin.';
}

module.exports = {suspendedMessage};
