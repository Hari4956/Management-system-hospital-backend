/**
 * One password policy for every place a password is set (create user, admin reset,
 * change password): at least 8 characters with upper case, lower case and a digit.
 */
const passwordPolicyErrors = (password, { email, currentPassword } = {}) => {
  const p = String(password || '');
  const errs = [];
  if (p.length < 8) errs.push('at least 8 characters');
  if (!/[A-Z]/.test(p)) errs.push('an uppercase letter');
  if (!/[a-z]/.test(p)) errs.push('a lowercase letter');
  if (!/\d/.test(p)) errs.push('a number');
  const local = String(email || '').split('@')[0].toLowerCase();
  if (local.length >= 3 && p.toLowerCase().includes(local)) errs.push('not contain the email name');
  if (currentPassword && p === currentPassword) errs.push('be different from the current password');
  return errs;
};

const passwordPolicyMessage = (errs) => `Password must have ${errs.join(', ')}`;

module.exports = { passwordPolicyErrors, passwordPolicyMessage };
