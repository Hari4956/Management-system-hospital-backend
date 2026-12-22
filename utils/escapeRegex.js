/**
 * Escape user input before using it inside a RegExp / $regex.
 * Prevents ReDoS, invalid-pattern 500s and wildcard matches (e.g. ".*").
 */
const escapeRegex = (value = '') => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Case-insensitive "contains" regex from untrusted input. */
const safeRegex = (value = '', flags = 'i') => new RegExp(escapeRegex(value), flags);

module.exports = { escapeRegex, safeRegex };
