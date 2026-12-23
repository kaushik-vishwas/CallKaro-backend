const crypto = require('crypto');

const FIRST_NAMES = [
  'Emma', 'Liam', 'Olivia', 'Noah', 'Ava', 'Ethan', 'Mia', 'Lucas', 'Sophia',
  'Mason', 'Amelia', 'Logan', 'Harper', 'James', 'Evelyn', 'Henry', 'Grace',
  'Jack', 'Chloe', 'Ryan', 'Lily', 'Owen', 'Zoe', 'Daniel',
];

const LAST_NAMES = [
  'Smith', 'Johnson', 'Brown', 'Taylor', 'Miller', 'Wilson', 'Moore', 'Clark',
  'Hall', 'Young', 'King', 'Wright', 'Scott', 'Green', 'Baker', 'Adams',
  'Nelson', 'Carter', 'Mitchell', 'Turner',
];

/**
 * System-assigned display name for a caller, e.g. "Emma Smith".
 * Random per account; collisions between accounts are allowed.
 */
function generateCallerName() {
  const first = FIRST_NAMES[crypto.randomInt(0, FIRST_NAMES.length)];
  const last = LAST_NAMES[crypto.randomInt(0, LAST_NAMES.length)];
  return `${first} ${last}`;
}

module.exports = {generateCallerName};
