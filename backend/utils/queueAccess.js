import Admin from "../models/Admin.js";
import Doctor from "../models/Doctor.js";
import { openSessionsToday, pickCurrentSession } from "./liveAllocation.js";
import { isSessionLive } from "./doctorSession.js";

// Who may run or see what in the live queue. Nurses are matched to doctors by the nurse name
// stored on the doctor's session (case and surrounding spaces ignored).

export const normName = (value) => String(value || "").trim().toLowerCase();

export const sameId = (a, b) => Boolean(a && b) && String(a?._id || a) === String(b?._id || b);

// The nurse a doctor's live queue belongs to right now, by the same rule as applyLiveAllocation,
// without changing the doctor document. `open` = today's open sessions (fetched when omitted).
export const liveNurseOf = async (doctor, open) => {
  if (!doctor) return "";
  if (doctor.sessionEndedToday) return doctor.allocatedNurse || "";
  const sessions = open || (await openSessionsToday(doctor._id));
  const session = pickCurrentSession(sessions, doctor);
  if (session) return session.allocatedNurse || "";
  return isSessionLive(doctor) ? doctor.allocatedNurse || "" : "";
};

// True when the logged-in nurse is the one the doctor is allocated to right now
export const isAllocatedNurse = async (userId, doctor, open) => {
  const nurse = await Admin.findById(userId).select("name");
  const mine = normName(await liveNurseOf(doctor, open));
  return Boolean(nurse && mine && mine === normName(nurse.name));
};

// A booking's queue details may be read by the patient it belongs to, its doctor, and staff
export const canViewAppointment = (user, appointment) => {
  if (!user || !appointment) return false;
  if (user.role === "patient") return sameId(appointment.patientId, user.id);
  if (user.role === "doctor") return sameId(appointment.doctorId, user.id);
  return ["system_admin", "receptionist", "nurse", "lab_assistant"].includes(user.role);
};

// Marks the doctor checked in today, atomically. True only for the one request that changed
// "not arrived today" into "arrived", so patients are told once however many people press it.
export const claimArrival = async (doctorId, now = new Date()) => {
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const result = await Doctor.updateOne(
    {
      _id: doctorId,
      $or: [{ isArrived: { $ne: true } }, { lastArrivalDate: null }, { lastArrivalDate: { $lt: startOfDay } }],
    },
    { $set: { isArrived: true, lastArrivalDate: now } }
  );
  return result.modifiedCount === 1;
};

// Request-input checks shared by the queue routes
export const isWholeNumber = (value) =>
  (typeof value === "number" && Number.isInteger(value) && value >= 0) ||
  (typeof value === "string" && /^\d+$/.test(value.trim()));

// Mongoose throws CastError for a malformed id; that is the caller's mistake, not a server error
export const isBadIdError = (err) => err?.name === "CastError" || err?.name === "BSONError";
