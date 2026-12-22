/**
 * Time helpers shared by appointments and doctor schedules.
 *   - Appointment slots are stored as "hh:mm AM/PM" (e.g. "09:30 AM").
 *   - Shift boundaries are stored as 24-hour "HH:mm" (e.g. "17:00").
 */

/** "10:00", "10:00 am", "14:00", "4:30 PM" -> "hh:mm AM/PM"; null when invalid. */
const normaliseTime = (value) => {
  const m = String(value || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ap = m[3] ? m[3].toUpperCase() : null;
  if (min > 59) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
  } else if (h > 23) {
    return null;
  }
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(min).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

/** All spellings of a normalised slot that older records may have stored. */
const timeVariants = (normalised) => {
  const m = normalised.match(/^(\d{2}):(\d{2}) (AM|PM)$/);
  let h = Number(m[1]) % 12;
  if (m[3] === 'PM') h += 12;
  const h12 = Number(m[1]);
  return [
    ...new Set([
      normalised,
      `${h12}:${m[2]} ${m[3]}`,
      `${String(h).padStart(2, '0')}:${m[2]}`,
      `${h}:${m[2]}`,
      `${normalised.slice(0, 5)} ${m[3].toLowerCase()}`,
    ]),
  ];
};

/** Any accepted time spelling -> minutes after midnight (null when invalid). */
const toMinutes = (value) => {
  const n = normaliseTime(value);
  if (!n) return null;
  const m = n.match(/^(\d{2}):(\d{2}) (AM|PM)$/);
  let h = Number(m[1]) % 12;
  if (m[3] === 'PM') h += 12;
  return h * 60 + Number(m[2]);
};

/** Strict 24-hour "HH:mm" check used for shift boundaries. */
const isHHmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));

/** minutes -> "HH:mm" */
const minutesToHHmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** minutes -> "hh:mm AM/PM" */
const minutesTo12 = (min) => normaliseTime(minutesToHHmm(min));

module.exports = { normaliseTime, timeVariants, toMinutes, isHHmm, minutesToHHmm, minutesTo12 };
