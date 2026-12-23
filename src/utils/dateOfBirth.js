/**
 * Parses a date of birth sent as YYYY-MM-DD and works out the age in whole years.
 * Returns {ok: true, dateOfBirth: 'YYYY-MM-DD', age} or {ok: false, message}.
 * Only ages 18 to 80 are accepted (same rule as the receiver record).
 */
function parseDateOfBirth(value, now = new Date()) {
  const text = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return {ok: false, message: 'Enter your date of birth as DD/MM/YYYY.'};

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dob = new Date(Date.UTC(year, month - 1, day));
  // Rejects impossible dates such as 31 February.
  if (dob.getUTCFullYear() !== year || dob.getUTCMonth() !== month - 1 || dob.getUTCDate() !== day) {
    return {ok: false, message: 'Enter a valid date of birth.'};
  }
  if (dob.getTime() > now.getTime()) {
    return {ok: false, message: 'Date of birth cannot be in the future.'};
  }

  let age = now.getUTCFullYear() - year;
  const birthdayPassed =
    now.getUTCMonth() > month - 1 || (now.getUTCMonth() === month - 1 && now.getUTCDate() >= day);
  if (!birthdayPassed) age -= 1;
  if (age < 18 || age > 80) {
    return {ok: false, message: 'Enter your date of birth (age 18 to 80).'};
  }
  return {ok: true, dateOfBirth: text, age};
}

module.exports = {parseDateOfBirth};
