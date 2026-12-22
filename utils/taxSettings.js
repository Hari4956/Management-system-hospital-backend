/**
 * Billing options from Settings → Tax Settings.
 * Defaults match the Settings screen (TaxSettingsPanel): round-off ON, 12% GST, so a hospital
 * that never saved the section gets what the screen shows.
 */
const DEFAULTS = { roundOff: true, defaultGstPercent: 12 };

const getTaxSettings = async () => {
  // Lazy require avoids a load-order cycle between controllers.
  const { loadSections } = require('../controllers/settingsController');
  let t = {};
  try {
    const sections = await loadSections();
    t = sections.tax || {};
  } catch (err) {
    console.warn('[TaxSettings] Could not load settings:', err.message);
  }
  const gst = Number(t.defaultGstPercent);
  return {
    roundOff: typeof t.roundOff === 'boolean' ? t.roundOff : DEFAULTS.roundOff,
    defaultGstPercent: Number.isFinite(gst) && gst >= 0 && gst <= 28 ? gst : DEFAULTS.defaultGstPercent,
  };
};

/** Round a bill total to the nearest rupee: { total, roundOff } where roundOff = total - exact. */
const roundToRupee = (exact) => {
  const total = Math.round(Number(exact) || 0);
  return { total, roundOff: Math.round((total - exact) * 100) / 100 };
};

module.exports = { getTaxSettings, roundToRupee, TAX_DEFAULTS: DEFAULTS };
