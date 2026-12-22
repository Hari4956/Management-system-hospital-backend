/**
 * Doctor availability: weekly shifts + leave → which slots can be booked on a given day.
 *
 * Doctors without a (enabled) schedule are "not configured" and can be booked at any time,
 * so existing hospitals keep working until schedules are set up.
 */
const DoctorSchedule = require('../models/DoctorSchedule');
const DoctorLeave = require('../models/DoctorLeave');
const Appointment = require('../models/Appointment');
const { toMinutes, isHHmm, minutesTo12, minutesToHHmm, timeVariants, normaliseTime } = require('./timeSlots');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT = { Monday: 'Mon', Tuesday: 'Tue', Wednesday: 'Wed', Thursday: 'Thu', Friday: 'Fri', Saturday: 'Sat', Sunday: 'Sun' };
const WEEK_ORDER = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "09:00" -> "9:00 AM", "17:30" -> "5:30 PM" (how times are shown to people). */
const ampm = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return String(hhmm);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};
const rangeText = (s) => `${ampm(s.start)} – ${ampm(s.end)}`;

const hhmmToMin = (s) => {
  const [h, m] = String(s).split(':').map(Number);
  return h * 60 + m;
};

/** Local-midnight Date for a YYYY-MM-DD string or a Date. */
const startOfDay = (input) => {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const [y, mo, d] = input.split('-').map(Number);
    return new Date(y, mo - 1, d);
  }
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
};
const endOfDay = (input) => {
  const d = startOfDay(input);
  d.setHours(23, 59, 59, 999);
  return d;
};
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Weekly shifts as { Monday: [{start,end,label}], ... }. Converts the legacy single-shift
 * format (workingDays + start/end + break) when `weekly` is empty.
 */
const effectiveWeekly = (schedule) => {
  const out = Object.fromEntries(WEEK_ORDER.map((d) => [d, []]));
  if (!schedule) return out;
  if (Array.isArray(schedule.weekly) && schedule.weekly.length) {
    for (const w of schedule.weekly) {
      if (out[w.day]) out[w.day] = (w.shifts || []).filter((s) => isHHmm(s.start) && isHHmm(s.end)).map((s) => ({ start: s.start, end: s.end, label: s.label || '' }));
    }
    return out;
  }
  // Legacy format
  const start = isHHmm(schedule.consultationStartTime) ? schedule.consultationStartTime : null;
  const end = isHHmm(schedule.consultationEndTime) ? schedule.consultationEndTime : null;
  if (!start || !end || hhmmToMin(start) >= hhmmToMin(end)) return out;
  let shifts = [{ start, end, label: '' }];
  const br = String(schedule.breakTime || '').split('-').map((s) => s.trim());
  if (br.length === 2 && isHHmm(br[0]) && isHHmm(br[1]) && hhmmToMin(br[0]) > hhmmToMin(start) && hhmmToMin(br[1]) < hhmmToMin(end)) {
    shifts = [
      { start, end: br[0], label: '' },
      { start: br[1], end, label: '' },
    ];
  }
  for (const d of schedule.workingDays || []) if (out[d]) out[d] = shifts;
  return out;
};

const isConfigured = (schedule) => !!schedule && schedule.enabled !== false && Object.values(effectiveWeekly(schedule)).some((s) => s.length);

/** "Mon–Sat 09:00–13:00, 17:00–20:00" style one-line summary. */
const describeWeek = (weekly) => {
  const groups = [];
  for (const day of WEEK_ORDER) {
    const key = (weekly[day] || []).map(rangeText).join(', ');
    const last = groups[groups.length - 1];
    if (last && last.key === key && WEEK_ORDER.indexOf(day) === WEEK_ORDER.indexOf(last.to) + 1) last.to = day;
    else groups.push({ from: day, to: day, key });
  }
  return groups
    .filter((g) => g.key)
    .map((g) => `${SHORT[g.from]}${g.from !== g.to ? `–${SHORT[g.to]}` : ''} ${g.key}`)
    .join('; ');
};

const loadSchedule = (doctorId) => DoctorSchedule.findOne({ doctorId }).lean();

const findLeaveOn = (doctorId, date) =>
  DoctorLeave.findOne({ doctorId, startDate: { $lte: endOfDay(date) }, endDate: { $gte: startOfDay(date) } }).lean();

const countBooked = (doctorId, date, excludeId) =>
  Appointment.countDocuments({
    doctorId,
    appointmentDate: { $gte: startOfDay(date), $lte: endOfDay(date) },
    status: { $ne: 'Cancelled' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  });

/**
 * Full plan for one doctor on one date: shifts, leave, slots with booked/past status.
 */
const dayPlan = async (doctorId, date, { schedule: given } = {}) => {
  const schedule = given !== undefined ? given : await loadSchedule(doctorId);
  const day = startOfDay(date);
  const dayName = DAY_NAMES[day.getDay()];
  const configured = isConfigured(schedule);
  const weekly = effectiveWeekly(schedule);
  const shifts = configured ? weekly[dayName] : [];
  const leave = await findLeaveOn(doctorId, day);

  const appts = await Appointment.find({
    doctorId,
    appointmentDate: { $gte: day, $lte: endOfDay(day) },
    status: { $ne: 'Cancelled' },
  })
    .select('appointmentTime')
    .lean();
  const bookedTimes = new Set(appts.map((a) => normaliseTime(a.appointmentTime)).filter(Boolean));
  const cap = configured ? Number(schedule.maxPatientsPerDay) || 0 : 0;

  const now = new Date();
  const isToday = ymd(now) === ymd(day);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const step = configured ? Math.max(5, Number(schedule.slotMinutes) || 15) : 15;

  const slots = [];
  for (const s of shifts) {
    for (let m = hhmmToMin(s.start); m + step <= hhmmToMin(s.end); m += step) {
      const time = minutesTo12(m);
      slots.push({
        time,
        shift: s.label || rangeText(s),
        status: bookedTimes.has(time) ? 'booked' : isToday && m < nowMin ? 'past' : 'free',
      });
    }
  }

  let status;
  if (leave) status = 'On leave';
  else if (!configured) status = 'Not set';
  else if (!shifts.length) status = 'Off';
  else if (cap && appts.length >= cap) status = 'Full';
  else if (isToday) {
    const first = hhmmToMin(shifts[0].start);
    const last = hhmmToMin(shifts[shifts.length - 1].end);
    if (shifts.some((s) => nowMin >= hhmmToMin(s.start) && nowMin < hhmmToMin(s.end))) status = 'On duty';
    else if (nowMin < first) status = 'Later today';
    else if (nowMin >= last) status = 'Finished';
    else status = 'On break';
  } else status = 'Working';

  return {
    date: ymd(day),
    dayName,
    configured,
    status,
    shifts,
    leave: leave ? { _id: String(leave._id), type: leave.type, reason: leave.reason, startDate: leave.startDate, endDate: leave.endDate } : null,
    booked: appts.length,
    cap,
    slotMinutes: step,
    freeSlots: slots.filter((s) => s.status === 'free').length,
    slots,
  };
};

/**
 * Can this doctor be booked at this date/time? Returns { ok } or { ok:false, code, message }.
 * Leave always blocks. Emergencies may be booked outside shift hours or over the daily cap.
 */
const checkBookable = async ({ doctorId, doctorName = 'The doctor', date, time, priority, excludeAppointmentId }) => {
  const day = startOfDay(date);
  const leave = await findLeaveOn(doctorId, day);
  if (leave) {
    const until = new Date(leave.endDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
    return { ok: false, code: 'ON_LEAVE', message: `${doctorName} is on leave (${leave.type}) on this date, until ${until}${leave.reason ? ` — ${leave.reason}` : ''}. Please choose another doctor or date.` };
  }
  const schedule = await loadSchedule(doctorId);
  if (!isConfigured(schedule)) return { ok: true };
  if (priority === 'Emergency') return { ok: true };

  const weekly = effectiveWeekly(schedule);
  const dayName = DAY_NAMES[day.getDay()];
  const shifts = weekly[dayName];
  const summary = describeWeek(weekly);
  if (!shifts.length) {
    return { ok: false, code: 'OFF_DAY', message: `${doctorName} does not work on ${dayName}s. Working hours: ${summary}.` };
  }
  const t = toMinutes(time);
  const inShift = shifts.some((s) => t >= hhmmToMin(s.start) && t < hhmmToMin(s.end));
  if (!inShift) {
    return {
      ok: false,
      code: 'OUTSIDE_SHIFT',
      message: `${ampm(minutesToHHmm(t))} is outside ${doctorName}'s hours on ${dayName} (${shifts.map(rangeText).join(', ')}).`,
    };
  }
  const cap = Number(schedule.maxPatientsPerDay) || 0;
  if (cap) {
    const booked = await countBooked(doctorId, day, excludeAppointmentId);
    if (booked >= cap) {
      return { ok: false, code: 'DAY_FULL', message: `${doctorName} is fully booked on this date (${cap} patients per day).` };
    }
  }
  return { ok: true };
};

/** Validate and clean a weekly schedule payload. Returns { weekly } or { error }. */
const validateWeekly = (weeklyInput) => {
  if (!Array.isArray(weeklyInput)) return { error: 'weekly must be an array of { day, shifts }' };
  const seen = new Set();
  const weekly = [];
  for (const w of weeklyInput) {
    if (!w || !WEEK_ORDER.includes(w.day)) return { error: `Invalid day "${w && w.day}"` };
    if (seen.has(w.day)) return { error: `${w.day} appears more than once` };
    seen.add(w.day);
    const shifts = Array.isArray(w.shifts) ? w.shifts : [];
    const cleaned = [];
    for (const s of shifts) {
      if (!s || !isHHmm(s.start) || !isHHmm(s.end)) return { error: `${w.day}: times must be HH:mm (24-hour), e.g. 09:00` };
      if (hhmmToMin(s.start) >= hhmmToMin(s.end)) return { error: `${w.day}: shift ${rangeText(s)} must end after it starts` };
      cleaned.push({ start: s.start, end: s.end, label: String(s.label || '').trim().slice(0, 40) });
    }
    cleaned.sort((a, b) => hhmmToMin(a.start) - hhmmToMin(b.start));
    for (let i = 1; i < cleaned.length; i += 1) {
      if (hhmmToMin(cleaned[i].start) < hhmmToMin(cleaned[i - 1].end)) {
        return { error: `${w.day}: shifts ${rangeText(cleaned[i - 1])} and ${rangeText(cleaned[i])} overlap` };
      }
    }
    weekly.push({ day: w.day, shifts: cleaned });
  }
  weekly.sort((a, b) => WEEK_ORDER.indexOf(a.day) - WEEK_ORDER.indexOf(b.day));
  return { weekly };
};

module.exports = {
  WEEK_ORDER,
  DAY_NAMES,
  startOfDay,
  endOfDay,
  ymd,
  effectiveWeekly,
  isConfigured,
  describeWeek,
  ampm,
  rangeText,
  loadSchedule,
  findLeaveOn,
  dayPlan,
  checkBookable,
  validateWeekly,
  timeVariants,
};
