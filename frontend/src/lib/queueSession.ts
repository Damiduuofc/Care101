/**
 * A doctor can run several sessions in a day (often with different nurses). Nurse screens must
 * only show and step through the patients of the session being run, never the patients of an
 * earlier (ended) or later session of the same day.
 *
 * The server gives each doctor in /admin/doctors a `currentSessionId` (the session the live
 * room/nurse belongs to) and, while the queue is live, `activeScheduleId`.
 */

const idOf = (value: any): string => String(value?._id || value || "");

/** The session this doctor's nurse screens should show, or "" when unknown. */
export function currentSessionIdOf(doctor: any): string {
    if (!doctor) return "";
    if (doctor.sessionStarted && doctor.activeScheduleId) return idOf(doctor.activeScheduleId);
    return idOf(doctor.currentSessionId);
}

/** True when the booking belongs to the doctor's current session (or the session is unknown). */
export function isInCurrentSession(appt: any, doctor: any): boolean {
    const sessionId = currentSessionIdOf(doctor);
    if (!sessionId) return true; // older doctors/bookings without session data: keep showing them
    const apptSession = idOf(appt?.scheduleId);
    return !apptSession || apptSession === sessionId;
}

/** True when the booking belongs to this session (bookings without a session are kept). */
export function isInSession(appt: any, sessionId: any): boolean {
    const apptSession = idOf(appt?.scheduleId);
    const target = idOf(sessionId);
    return !apptSession || !target || apptSession === target;
}

/** Today's date as YYYY-MM-DD in the browser's (hospital's) time zone, not UTC. */
export function localDateKey(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "Room 1" stays "Room 1"; "1" becomes "Room 1"; empty stays empty. */
export function roomLabel(room?: string | null): string {
    const r = String(room || "").trim();
    if (!r) return "";
    return /^room\b/i.test(r) ? r : `Room ${r}`;
}
