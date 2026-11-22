import express from "express";
import { protect, authorize } from "../middleware/authRole.js";
import Doctor from "../models/Doctor.js";

import Appointment from "../models/Appointment.js";
import ScheduleRequest from "../models/ScheduleRequest.js";
import ConsultationHistory from "../models/ConsultationHistory.js";
import Notification from "../models/Notification.js";
import { calculatePrediction, updateDoctorAverageDuration } from "../services/predictionService.js";
import { countPaidAhead, firstPaidToken, dayRange } from "../utils/queueToken.js";
import { isArrivedToday, isSessionLive, isTodayDate } from "../utils/doctorSession.js";
import { openSessionsToday, pickCurrentSession, applyLiveAllocation } from "../utils/liveAllocation.js";
import { isAllocatedNurse, canViewAppointment, isWholeNumber, isBadIdError, sameId } from "../utils/queueAccess.js";
import { emitAppointmentUpdated, emitNotification, emitDoctorQueueChanged, emitDoctorStatus } from "../utils/realtime.js";

const router = express.Router();

const QUEUE_ACTIONS = ["start", "end", "increment", "decrement", "complete"];
const MOVE_ACTIONS = ["increment", "decrement", "complete"];

// ==========================================
// 1. UPDATE QUEUE (POST /api/queue/update)
// ==========================================
router.post("/update", protect, authorize(["doctor", "nurse", "receptionist", "system_admin"]), async (req, res) => {
  try {
    const { doctorId, currentServingNumber, action, appointmentId } = req.body || {};

    if (!doctorId) return res.status(400).json({ msg: "A doctor is required." });
    if (action !== undefined && action !== null && action !== "" && !QUEUE_ACTIONS.includes(action)) {
      return res.status(400).json({ msg: "Unknown queue action." });
    }
    const hasTarget = currentServingNumber !== undefined && currentServingNumber !== null;
    if (hasTarget && !isWholeNumber(currentServingNumber)) {
      return res.status(400).json({ msg: "The token number must be a whole number of 0 or more." });
    }
    const target = hasTarget ? Number(currentServingNumber) : undefined;

    // A doctor may only run their own queue
    if (req.user?.role === "doctor" && String(doctorId) !== String(req.user.id)) {
      return res.status(403).json({ msg: "You can only manage your own queue." });
    }

    let doctor = await Doctor.findById(doctorId);
    if (!doctor) return res.status(404).json({ msg: "Doctor not found" });

    let prevServing = doctor.currentQueueNumber || 0;
    let releasedNurse = "";
    let endedSessionId = null;
    let notifyStart = false;
    let movedByThisRequest = false;

    // Today's open sessions, earliest first; the live room/nurse always follows one of them
    const open = await openSessionsToday(doctor._id);
    if (!doctor.sessionEndedToday) applyLiveAllocation(doctor, open);

    // A nurse may only run the queue of a doctor allocated to them (reception/admin/doctor are not limited)
    if (req.user?.role === "nurse" && !(await isAllocatedNurse(req.user.id, doctor, open))) {
      return res.status(403).json({ msg: "This doctor is not allocated to you." });
    }

    const moving = MOVE_ACTIONS.includes(action) || (!["start", "end"].includes(action) && hasTarget);
    if (moving && !isSessionLive(doctor)) {
      return res.status(400).json({ msg: "Start the session before moving the queue." });
    }

    if (action === "start") {
      // A check-in left over from an earlier day does not count
      if (!isArrivedToday(doctor)) {
        return res.status(400).json({ msg: "Cannot start session until the doctor has been marked as arrived." });
      }
      // Allowed while the doctor still has a session today that hasn't been ended
      const session = pickCurrentSession(open, doctor) || open[0];
      if (!session) {
        return res.status(400).json({ msg: "All of this doctor's sessions today have been completed." });
      }
      // Resuming after the doctor was checked out and back in keeps the token being served
      const resuming = doctor.sessionStarted && sameId(doctor.activeScheduleId, session._id) && doctor.currentQueueNumber > 0;
      // Only the request that actually starts the session tells patients (a double tap must not notify twice)
      const claim = await Doctor.updateOne(
        { _id: doctor._id, $or: [{ sessionStarted: { $ne: true } }, { activeScheduleId: { $ne: session._id } }] },
        { $set: { sessionStarted: true, activeScheduleId: session._id } }
      );
      notifyStart = claim.modifiedCount === 1;
      doctor.sessionEndedToday = false;
      doctor.sessionStarted = true;
      doctor.activeScheduleId = session._id;
      doctor.allocatedRoom = session.allocatedRoom || doctor.allocatedRoom;
      doctor.allocatedNurse = session.allocatedNurse || "";
      // Start on this session's first paid token; unpaid tokens are skipped
      if (!resuming) {
        doctor.currentQueueNumber = await firstPaidToken(doctor._id, session._id);
      }
    } else if (action === "end") {
      // End only the session in progress; the doctor's later sessions today stay open
      const session = pickCurrentSession(open, doctor) || open[0] || null;
      // A second "end" (double tap, or two staff) must not end the NEXT session as well
      if (doctor.sessionStarted && session) {
        const claim = await Doctor.updateOne(
          { _id: doctor._id, sessionStarted: true, activeScheduleId: session._id },
          { $set: { sessionStarted: false } }
        );
        if (claim.modifiedCount !== 1) {
          return res.status(409).json({ msg: "This session has already been ended." });
        }
      }
      const remaining = open.filter(s => !session || String(s._id) !== String(session._id));
      const nextSession = remaining.find(s => new Date(s.endTime) > new Date()) || remaining[0] || null;

      doctor.sessionStarted = false;
      doctor.activeScheduleId = null;
      doctor.currentQueueNumber = 0;
      // Only a day with no session left counts as ended (that flag blocks starting again)
      doctor.sessionEndedToday = !nextSession;
      releasedNurse = doctor.allocatedNurse;
      // Nurse is released immediately; the room/nurse of the next session (if any) take over
      doctor.allocatedNurse = nextSession?.allocatedNurse || "";
      if (nextSession) doctor.allocatedRoom = nextSession.allocatedRoom || doctor.allocatedRoom;
      endedSessionId = session?._id || null;

      if (session) {
        session.sessionEnded = true;
        session.allocatedNurse = ""; // Release nurse so other doctor sessions can allocate this nurse
        await session.save();
        if (req.io) {
          req.io.emit("scheduleUpdated", session);
        }
      }
    } else if (action === "increment") {
      // Atomic, so simultaneous presses each move the queue by one
      const updated = await Doctor.findOneAndUpdate(
        { _id: doctor._id },
        { $inc: { currentQueueNumber: 1 } },
        { returnDocument: "after" }
      );
      movedByThisRequest = true;
      prevServing = (updated?.currentQueueNumber || 1) - 1;
      doctor.currentQueueNumber = updated?.currentQueueNumber ?? prevServing + 1;
      doctor.unmarkModified?.("currentQueueNumber");
    } else if (action === "decrement") {
      const updated = await Doctor.findOneAndUpdate(
        { _id: doctor._id, currentQueueNumber: { $gt: 0 } },
        { $inc: { currentQueueNumber: -1 } },
        { returnDocument: "after" }
      );
      if (updated) {
        prevServing = updated.currentQueueNumber + 1;
        doctor.currentQueueNumber = updated.currentQueueNumber;
      } else {
        doctor.currentQueueNumber = 0;
      }
      doctor.unmarkModified?.("currentQueueNumber");
    } else if (hasTarget) {
      // Move only if nobody else moved the queue since this screen last saw it; when two
      // staff press "+" together, the second press is a no-op instead of a second set of alerts
      const claim = await Doctor.updateOne(
        { _id: doctor._id, currentQueueNumber: prevServing },
        { $set: { currentQueueNumber: target } }
      );
      if (claim.modifiedCount === 1) {
        movedByThisRequest = true;
      } else {
        const latest = await Doctor.findById(doctor._id);
        const now = latest?.currentQueueNumber || 0;
        if (now !== target) {
          // The queue moved elsewhere: the latest press wins, as before
          await Doctor.updateOne({ _id: doctor._id }, { $set: { currentQueueNumber: target } });
          prevServing = now;
          movedByThisRequest = true;
        } else {
          prevServing = now;
        }
      }
      doctor.currentQueueNumber = target;
      doctor.unmarkModified?.("currentQueueNumber");
    }

    await doctor.save();

    // Log consultation history on completion. Atomic, so it happens once per patient even
    // when two screens complete the same booking; cancelled or already completed bookings,
    // and bookings from another session of the day, are never completed here.
    if (appointmentId && action === "complete") {
      const filter = {
        _id: appointmentId,
        doctorId: doctor._id,
        status: { $nin: ["completed", "cancelled"] },
      };
      if (doctor.activeScheduleId) {
        filter.$or = [{ scheduleId: doctor.activeScheduleId }, { scheduleId: { $exists: false } }, { scheduleId: null }];
      }
      const appt = await Appointment.findOneAndUpdate(
        filter,
        { $set: { status: "completed", consultationEndTime: new Date() } },
        { returnDocument: "after" }
      );
      if (appt) {
        if (req.io) {
          emitAppointmentUpdated(req.io, appt);
        }

        const startTime = new Date(appt.consultationStartTime || appt.checkInTime || appt.date);
        const duration = Math.round((new Date().getTime() - startTime.getTime()) / (60 * 1000));

        await ConsultationHistory.create({
          doctorId: appt.doctorId,
          patientId: appt.patientId,
          appointmentId: appt._id,
          actualDuration: duration > 0 ? duration : 10,
          startHour: startTime.getHours(),
          dayOfWeek: startTime.getDay(),
          delayMinutes: Math.max(0, Math.round((startTime.getTime() - new Date(appt.date).getTime()) / (60 * 1000)))
        });

        // Recalculate average
        await updateDoctorAverageDuration(appt.doctorId);
      }
    }

    // Emit live updates to connected socket client rooms & globally for widgets
    if (req.io) {
      emitDoctorStatus(req.io, doctor);
      emitDoctorQueueChanged(doctor._id);
      if (action === "end" && releasedNurse) {
        req.io.emit("nurseReleased", {
          doctorId: doctor._id,
          doctorName: doctor.name,
          nurseName: releasedNurse,
          timestamp: new Date()
        });
      }
      req.io.emit("queueUpdated", {
        doctorId: doctor._id,
        currentServingNumber: doctor.currentQueueNumber,
        currentToken: doctor.currentQueueNumber,
        isArrived: isArrivedToday(doctor),
        sessionStarted: isSessionLive(doctor),
        sessionEndedToday: doctor.sessionEndedToday,
        // Set when a session was just ended, so apps can move patients on to their next booking
        endedSessionId,
        allocatedRoom: doctor.allocatedRoom,
        allocatedNurse: doctor.allocatedNurse,
        lastUpdated: new Date()
      });

      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date();
      endOfDay.setHours(23, 59, 59, 999);

      const activeAppointments = await Appointment.find({
        doctorId: doctor._id,
        date: { $gte: startOfDay, $lte: endOfDay },
        status: { $in: ["confirmed", "Confirmed", "pending", "Pending", "Waiting"] },
        paymentStatus: "paid"
      });

      for (const appt of activeAppointments) {
        const peopleAhead = await countPaidAhead(appt, doctor.currentQueueNumber);
        req.io.to(`doctor:${doctor._id}`).emit("queueUpdated", {
          doctorId: doctor._id,
          currentServingNumber: doctor.currentQueueNumber,
          currentToken: doctor.currentQueueNumber,
          patientQueueNumber: appt.queueNumber,
          peopleAhead,
          lastUpdated: new Date()
        });

        // Create & emit real-time notifications for session start and queue progress
        try {
          const patientToken = appt.queueNumber || 0;
          // Paid patients ahead (unpaid tokens are skipped); 0 when it's this patient's turn
          const diff = patientToken === doctor.currentQueueNumber ? 0 : patientToken > doctor.currentQueueNumber ? peopleAhead : -1;

          if (action === "start") {
            if (!notifyStart) continue;
            const notif = await Notification.create({
              userId: appt.patientId,
              type: "reminder",
              title: "Channeling Session Started",
              message: `Dr. ${doctor.name} has started the session in ${doctor.allocatedRoom || "Room TBA"}. Your Token: #${patientToken} (Ongoing: #${doctor.currentQueueNumber}).`,
              metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: doctor.currentQueueNumber }
            });
            emitNotification(req.io, notif);
          } else if (movedByThisRequest && doctor.currentQueueNumber > prevServing) {
            if (diff === 3) {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: "reminder",
                title: "Queue Alert: 3 Patients Ahead",
                message: `Only 3 patients ahead of you (Token #${patientToken}) for Dr. ${doctor.name}. Please get ready.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: doctor.currentQueueNumber }
              });
              emitNotification(req.io, notif);
            } else if (diff === 1) {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: "reminder",
                title: "You Are Next in Queue!",
                message: `Token #${doctor.currentQueueNumber} is ongoing. Please proceed to ${doctor.allocatedRoom || "the consultation room"} for Dr. ${doctor.name}.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: doctor.currentQueueNumber }
              });
              emitNotification(req.io, notif);
            } else if (diff === 0) {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: "reminder",
                title: "Your Turn Now!",
                message: `Token #${patientToken} is now being called by Dr. ${doctor.name} in ${doctor.allocatedRoom || "the consultation room"}.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: doctor.currentQueueNumber }
              });
              emitNotification(req.io, notif);
            }
          }
        } catch (notifErr) {
          console.error("Queue update notification error:", notifErr);
        }
      }
    }

    res.json(doctor);
  } catch (err) {
    if (isBadIdError(err)) return res.status(400).json({ msg: "Invalid doctor or appointment id." });
    console.error("Queue Update Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 2. GET PATIENT QUEUE STATUS (GET /api/queue/patient/:patientId)
// A patient sees only their own bookings; their doctor and hospital staff may look any up.
// ==========================================
router.get("/patient/:patientId", protect, async (req, res) => {
  try {
    // Patients always get their own bookings, whatever id is in the path
    const isPatient = req.user?.role === "patient";

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let appt = null;
    if (req.query.appointmentId) {
      appt = await Appointment.findById(req.query.appointmentId);
      if (appt && !canViewAppointment(req.user, appt)) {
        return res.status(403).json({ msg: "Not authorized" });
      }
    }

    if (!appt) {
      const candidatePatientIds = isPatient ? [req.user.id] : [req.params.patientId];
      appt = await Appointment.findOne({
        patientId: { $in: candidatePatientIds },
        date: { $gte: today },
        status: { $ne: "cancelled" },
        ...(req.user?.role === "doctor" ? { doctorId: req.user.id } : {})
      }).sort({ date: 1 });
    }

    if (!appt) {
      return res.status(404).json({ msg: "No active appointment found" });
    }

    const doctor = appt.doctorId ? await Doctor.findById(appt.doctorId) : null;
    // The doctor's live status only applies to today's booking, not one for a later day
    const isToday = isTodayDate(appt.date);
    const currentServing = isToday ? doctor?.currentQueueNumber || 0 : 0;
    // Unpaid patients keep their token but are not in the live queue until they pay
    const awaitingPayment = appt.paymentStatus !== "paid";
    const myQueueNumber = appt.queueNumber || null;
    const peopleAhead = awaitingPayment ? null : await countPaidAhead(appt, currentServing);

    res.json({
      appointmentId: appt._id,
      doctorName: doctor?.name || appt.doctorName || "Doctor",
      department: appt.department || doctor?.specialization || "General",
      allocatedRoom: doctor?.allocatedRoom || "Room TBA",
      appointmentStatus: appt.status || "confirmed",
      paymentStatus: appt.paymentStatus || "pending",
      awaitingPayment,
      appointmentDate: appt.date,
      isArrived: isToday && isArrivedToday(doctor),
      sessionStarted: isToday && isSessionLive(doctor),
      isToday,
      queueNumber: myQueueNumber,
      currentServingNumber: currentServing,
      currentToken: currentServing,
      peopleAhead,
      lastUpdated: new Date()
    });
  } catch (err) {
    if (isBadIdError(err)) return res.status(400).json({ msg: "Invalid appointment id." });
    console.error("Patient Queue Status Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 3. GET DOCTOR LIVE QUEUE (GET /api/queue/doctor/:doctorId/live)
// ==========================================
router.get("/doctor/:doctorId/live", protect, async (req, res) => {
  try {
    const doctor = await Doctor.findById(req.params.doctorId);
    if (!doctor) return res.status(404).json({ msg: "Doctor not found" });

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);

    const activeAppts = await Appointment.find({
      doctorId: doctor._id,
      date: { $gte: startOfDay, $lte: endOfDay },
      status: { $in: ["confirmed", "Confirmed", "pending", "Pending", "Waiting"] },
      paymentStatus: "paid"
    }).sort({ queueNumber: 1 });

    res.json({
      doctorId: doctor._id,
      doctorName: doctor.name,
      currentServingNumber: doctor.currentQueueNumber || 0,
      sessionStarted: isSessionLive(doctor),
      averageConsultationDuration: doctor.averageConsultationDuration || 10,
      activeAppointmentsCount: activeAppts.length
    });
  } catch (err) {
    if (isBadIdError(err)) return res.status(400).json({ msg: "Invalid doctor id." });
    console.error("Doctor Live Queue Error:", err);
    res.status(500).send("Server Error");
  }
});

export default router;
