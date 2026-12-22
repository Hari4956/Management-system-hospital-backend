/**
 * Return a copy of `source` containing only whitelisted keys that are present.
 * Use instead of Object.assign(doc, req.body) to prevent mass assignment.
 */
const pickFields = (source = {}, allowed = []) => {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
};

module.exports = pickFields;
