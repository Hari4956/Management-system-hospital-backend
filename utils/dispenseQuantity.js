/**
 * Quantity to dispense for one prescribed medicine, worked out from what the doctor wrote:
 *   dose per intake  x  intakes per day  x  days
 * e.g. "1 Tab", Morning + Night, "5 Days"  ->  1 x 2 x 5 = 10 tablets.
 *
 * Only for medicines counted in units (tablets / capsules). Syrups, creams, drops, inhalers
 * and anything unclear return null, and the pharmacy enters the quantity by hand.
 */

const COUNTABLE_TYPES = new Set(['Tablet', 'Capsule']);
const COUNTABLE_UNIT = /^(tab|tabs|tablet|tablets|cap|caps|capsule|capsules)$/i;
// A dosage in any of these units is not a count of tablets/capsules.
const NON_COUNT_UNIT = /\b(ml|mls|millilit|drop|drops|puff|puffs|apply|sachet|sachets|inj|injection|gm|gms|gram|grams|g|mg|unit|units|spoon|tsp|tbsp|layer)\b/i;
const MAX_REASONABLE = 1000;

/** "1 Tab" -> 1, "2 tabs" -> 2, "1/2 tab" -> 0.5, "½" -> 0.5; null when not a unit count. */
const parseDose = (dosage, medicineType) => {
  const s = String(dosage || '').trim();
  if (!s) return COUNTABLE_TYPES.has(medicineType) ? 1 : null; // no dose written: one tablet per intake
  if (NON_COUNT_UNIT.test(s)) return null;
  const m = s.match(/^(\d+\s*\/\s*\d+|\d+(?:\.\d+)?|½|¼)\s*([a-z]*)/i);
  if (!m) return null;
  const [, numRaw, unit] = m;
  if (unit && !COUNTABLE_UNIT.test(unit)) return null;
  if (!unit && !COUNTABLE_TYPES.has(medicineType)) return null;
  let n;
  if (numRaw === '½') n = 0.5;
  else if (numRaw === '¼') n = 0.25;
  else if (numRaw.includes('/')) {
    const [a, b] = numRaw.split('/').map((x) => Number(x.trim()));
    n = b ? a / b : NaN;
  } else n = Number(numRaw);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Intakes per day: the Morning / Afternoon / Night ticks, else the frequency text. */
const parseTimesPerDay = (med) => {
  const ticks = [med.morning, med.afternoon, med.night].filter(Boolean).length;
  if (ticks > 0) return ticks;
  const f = String(med.frequency || '').trim().toLowerCase();
  if (!f) return null;
  const pattern = f.match(/^(\d)\s*-\s*(\d)\s*-\s*(\d)(?:\s*-\s*(\d))?$/); // 1-0-1 or 1-1-1-1
  if (pattern) {
    const sum = pattern.slice(1).reduce((n, x) => n + (Number(x) || 0), 0);
    return sum > 0 ? sum : null;
  }
  // Most specific first: "three times daily" also contains "daily".
  if (/\b(four times|qid|qds)\b/.test(f)) return 4;
  if (/\b(thrice|three times|tds|tid)\b/.test(f)) return 3;
  if (/\b(twice|two times|bd|bid)\b/.test(f)) return 2;
  if (/\b(once|one time|od|qd|daily|hs|bedtime)\b/.test(f)) return 1;
  return null;
};

/** "5 Days" -> 5, "2 weeks" -> 14, "1 month" -> 30, "10" -> 10; null when absent/unclear. */
const parseDays = (duration) => {
  const s = String(duration || '').trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(days?|d|weeks?|wks?|w|months?|mths?|m)?\b/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] || 'day';
  if (/^w/.test(unit)) return n * 7;
  if (/^m/.test(unit)) return n * 30;
  return n;
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * @param {object} med  prescription medicine row (dosage, frequency, duration, morning/afternoon/night)
 * @param {string} [medicineType]  catalogue type when the medicine is linked (Tablet, Syrup, ...)
 * @returns {{ quantity: number|null, basis: string, missing: string[] }}
 */
const estimateDispenseQuantity = (med = {}, medicineType = '') => {
  const missing = [];
  if (medicineType && !COUNTABLE_TYPES.has(medicineType)) {
    return { quantity: null, basis: '', missing: [`${medicineType.toLowerCase()} is not counted in tablets`] };
  }
  const dose = parseDose(med.dosage, medicineType || 'Tablet');
  const times = parseTimesPerDay(med);
  const days = parseDays(med.duration);
  if (dose === null) missing.push('dose in tablets/capsules');
  if (times === null) missing.push('how many times a day');
  if (days === null) missing.push('duration');
  if (missing.length) return { quantity: null, basis: '', missing };

  const quantity = Math.ceil(dose * times * days - 1e-9);
  if (quantity < 1 || quantity > MAX_REASONABLE) return { quantity: null, basis: '', missing: ['a sensible quantity'] };
  return {
    quantity,
    basis: `${dose} × ${times}/day × ${plural(days, 'day')}`,
    missing: [],
  };
};

module.exports = { estimateDispenseQuantity, parseDose, parseTimesPerDay, parseDays };
