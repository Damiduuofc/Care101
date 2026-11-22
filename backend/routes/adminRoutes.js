import mongoose from "mongoose";
import { isValidPhone, PHONE_HINT } from "../utils/phone.js";
import { loginLimiter, resetRequestLimiter, otpCheckLimiter } from "../utils/rateLimit.js";
import { escapeRegex } from "../utils/access.js";
import { isAllocatedNurse, isWholeNumber, claimArrival, isBadIdError } from "../utils/queueAccess.js";
import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Admin from "../models/Admin.js";
import Doctor from "../models/Doctor.js";
import { isArrivedToday, clearStaleSession } from "../utils/doctorSession.js";
import Patient from "../models/Patient.js";
import Appointment from "../models/Appointment.js";
import HospitalStatus from "../models/HospitalStatus.js";
import Bill from "../models/Bill.js";
import HospitalFinance from "../models/Finance.js";
import Notification from "../models/Notification.js";
import ScheduleRequest from "../models/ScheduleRequest.js";
import { protect, authorize, ROLES } from "../middleware/authRole.js";
import { assignQueueToken, countPaidAhead, dayRange } from "../utils/queueToken.js";
import { parsePagination, pageResponse } from "../utils/pagination.js";
import { emitAppointmentUpdated, emitNotification, emitDoctorQueueChanged, getLastWriteAt, emitDoctorStatus } from "../utils/realtime.js";
import { applyLiveAllocation, openSessionsToday, pickCurrentSession, syncDoctorLiveAllocation } from "../utils/liveAllocation.js";
import { getOrCreateBillIntent, verifyIntentForBill, markBillPaid } from "../utils/paymentService.js";
import {
  findBookableSession,
  createBooking,
  recordCashPayment,
  cancelAppointment,
  sendBookingError
} from "../utils/bookingService.js";
import { sendBookingConfirmation, sendDoctorWelcomeEmail, sendDoctorApprovalEmail, sendAdminPasswordReset } from "../utils/emailService.js";
import crypto from "crypto"; 
const router = express.Router();

// ==========================================
// 1. ADMIN LOGIN
// ==========================================
router.post("/login", loginLimiter, async (req, res) => {
  const { email, password } = req.body;

  try {
    const admin = await Admin.findOne({ email }).select("+password");
    if (!admin) return res.status(400).json({ msg: "Invalid Credentials" });

    const isMatch = await bcrypt.compare(password, admin.password);
    if (!isMatch) return res.status(400).json({ msg: "Invalid Credentials" });

    // Ensure JWT_SECRET exists
    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is missing in .env");
      return res.status(500).send("Server Configuration Error");
    }

    const payload = { id: admin.id, role: admin.role };
    const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "1d" });

    res.json({
      token,
      admin: {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        department: admin.department
      }
    });
  } catch (err) {
    console.error("Login Error:", err.message);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 2. DASHBOARD STATS
// ==========================================
// Every booking normally creates its own "Appointment" bill, so appointments are only
// counted directly when they have no bill (older bookings). Otherwise revenue doubles.
const appointmentIdsWithBills = async () => {
  const ids = await Bill.distinct("appointmentId", { appointmentId: { $exists: true, $nin: [null, ""] } });
  return ids.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
};

router.get("/stats", protect, authorize(ROLES.STAFF), async (req, res) => {
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);

    // All independent, so run them in parallel (one round trip to Atlas instead of seven)
    const [
      totalDoctors,
      pendingDoctors,
      totalPatients,
      appointmentsToday,
      pendingAppointments,
      appointmentRevenue,
      billRevenue,
      savedStatus,
    ] = await Promise.all([
      Doctor.estimatedDocumentCount(),
      Doctor.countDocuments({ isApproved: false }),
      Patient.estimatedDocumentCount(),
      Appointment.countDocuments({ date: { $gte: startOfDay, $lte: endOfDay } }),
      Appointment.countDocuments({ status: { $regex: /^pending$/i } }),
      appointmentIdsWithBills().then((billed) =>
        Appointment.aggregate([
          { $match: { paymentStatus: { $regex: /^paid$/i }, _id: { $nin: billed } } },
          { $group: { _id: null, total: { $sum: "$amount" } } }
        ])
      ),
      Bill.aggregate([
        { $match: { status: { $regex: /^paid$/i } } },
        { $group: { _id: null, total: { $sum: "$amount" } } }
      ]),
      HospitalStatus.findOne().lean(),
    ]);

    const appTotal = appointmentRevenue.length > 0 ? appointmentRevenue[0].total : 0;
    const billTotal = billRevenue.length > 0 ? billRevenue[0].total : 0;
    const totalRevenue = appTotal + billTotal;

    const status = savedStatus || { generalWard: "Available", icuBeds: 0, emergencyUnit: "Normal", pharmacy: "Open" };

    res.json({
      doctors: { total: totalDoctors, pending: pendingDoctors },
      patients: { total: totalPatients, today: appointmentsToday },
      appointments: { pending: pendingAppointments },
      revenue: totalRevenue,
      status: {
        generalWard: status.generalWard,
        icuBeds: status.icuBeds,
        emergency: status.emergencyUnit,
        pharmacy: status.pharmacy
      }
    });

  } catch (err) {
    console.error("Stats Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 3. UPDATE HOSPITAL STATUS
// ==========================================
router.put("/status", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const { generalWard, icuBeds, emergencyUnit, pharmacy } = req.body;
    let status = await HospitalStatus.findOne();

    if (status) {
      status.generalWard = generalWard;
      status.icuBeds = icuBeds;
      status.emergencyUnit = emergencyUnit;
      status.pharmacy = pharmacy;
      status.updatedAt = Date.now();
      await status.save();
    } else {
      status = new HospitalStatus({ generalWard, icuBeds, emergencyUnit, pharmacy });
      await status.save();
    }

    if (req.io) {
      req.io.emit("hospitalStatusUpdated", status);
    }

    res.json({ msg: "Status Updated", status });
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 4. APPOINTMENT MANAGEMENT
// ==========================================
// Payment pending but status set to confirmed is shown (and filtered) as pending
const APPT_STATUS_FILTERS = {
  pending: { $or: [{ status: "pending" }, { status: "confirmed", paymentStatus: { $ne: "paid" } }] },
  confirmed: { status: "confirmed", paymentStatus: "paid" },
  completed: { status: "completed" },
  cancelled: { status: "cancelled" },
};

const appointmentDateFilter = (range) => {
  const today = dayRange(new Date());
  if (range === "today") return { date: today };
  if (range === "upcoming") return { date: { $gte: today.$gte } };
  if (range === "past") return { date: { $lt: today.$gte } };
  return {};
};

const APPT_POPULATE = [
  { path: "patientId", select: "fullName phone mobileNumber patientId nicNumber email dateOfBirth" },
  { path: "doctorId", select: "name department" },
];

// Paginated list for the appointments page:
// ?page=1&limit=20&range=today|upcoming|past|all&status=<s>&q=<patient name/id or doctor>&sort=date|patient|doctor|arrived&order=asc|desc
// Returns { items, total, page, limit, totalPages, counts: { today, upcoming, past, all } }
const listAppointmentsPage = async (query, paging) => {
  const range = ["today", "upcoming", "past"].includes(query.range) ? query.range : "all";
  const statusFilter = APPT_STATUS_FILTERS[String(query.status || "").toLowerCase()] || {};
  const q = String(query.q || "").trim();
  const dir = query.order === "asc" ? 1 : -1;
  const sort = ["patient", "doctor", "arrived"].includes(query.sort) ? query.sort : "date";

  const and = [statusFilter];
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    const patientIds = await Patient.find({ $or: [{ fullName: rx }, { patientId: rx }] }).distinct("_id");
    and.push({ $or: [{ patientId: { $in: patientIds } }, { doctorName: rx }] });
  }
  const filter = { $and: [...and, appointmentDateFilter(range)] };

  const countWith = (r) => Appointment.countDocuments({ $and: [statusFilter, appointmentDateFilter(r)] });

  let itemsPromise;
  if (sort === "patient") {
    itemsPromise = Appointment.aggregate([
      { $match: filter },
      { $lookup: { from: Patient.collection.name, localField: "patientId", foreignField: "_id", as: "_p" } },
      { $addFields: { _pname: { $toLower: { $ifNull: [{ $arrayElemAt: ["$_p.fullName", 0] }, ""] } } } },
      { $sort: { _pname: dir, _id: 1 } },
      { $skip: paging.skip },
      { $limit: paging.limit },
      { $project: { _p: 0, _pname: 0 } },
    ]).then((docs) => Appointment.populate(docs, APPT_POPULATE));
  } else {
    const sortSpec =
      sort === "doctor" ? { doctorName: dir, date: -1, _id: 1 }
      : sort === "arrived" ? { arrived: dir, date: -1, _id: 1 }
      : { date: dir, createdAt: dir, _id: dir };
    itemsPromise = Appointment.find(filter).populate(APPT_POPULATE).sort(sortSpec).skip(paging.skip).limit(paging.limit).lean();
  }

  const [items, total, today, upcoming, past] = await Promise.all([
    itemsPromise,
    Appointment.countDocuments(filter),
    countWith("today"),
    countWith("upcoming"),
    countWith("past"),
  ]);
  return pageResponse(items.map(sanitizeAppointmentStatus), total, paging, {
    counts: { today, upcoming, past, all: upcoming + past },
  });
};

const sanitizeAppointmentStatus = (appt) => {
  if (appt.paymentStatus?.toLowerCase() !== "paid" && appt.status?.toLowerCase() === "confirmed") {
    appt.status = "pending";
  }
  return appt;
};

router.get("/appointments", protect, authorize(ROLES.STAFF), async (req, res) => {
  try {
    // With page/limit: one filtered page. Without: the full list (nurse queue screens, older clients)
    const paging = parsePagination(req.query, { defaultLimit: 20, maxLimit: 200 });
    if (paging) return res.json(await listAppointmentsPage(req.query, paging));

    const appointments = await Appointment.find()
      .populate("patientId", "fullName phone mobileNumber patientId nicNumber email dateOfBirth")
      .populate("doctorId", "name department")
      .sort({ createdAt: -1, date: -1 })
      .lean();

    // Sanitize any existing records where payment is pending but status was set to confirmed
    const sanitizedAppointments = appointments.map((appt) => {
      const apptObj = appt;
      if (
        apptObj.paymentStatus?.toLowerCase() !== "paid" &&
        apptObj.status?.toLowerCase() === "confirmed"
      ) {
        apptObj.status = "pending";
      }
      return apptObj;
    });

    res.json(sanitizedAppointments);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 4A. WALK-IN APPOINTMENT BOOKING
// ==========================================
router.post("/appointments/walkin", protect, authorize(ROLES.DESK), async (req, res) => {
  try {
    const { patientDetails, appointmentDetails } = req.body;

    if (!patientDetails || !appointmentDetails) {
      return res.status(400).json({ msg: "Patient details and appointment details are required." });
    }

    const { fullName, nic, dob, phone, email, patientId } = patientDetails;
    const { doctorId, doctorName, department, date, visitType, reason, paymentStatus, amount } = appointmentDetails;

    if (!fullName || !phone) {
      return res.status(400).json({ msg: "Patient Name and Phone number are required." });
    }
    // New walk-in registrations need a number SMS reminders can reach
    if (!patientId && !isValidPhone(phone)) {
      return res.status(400).json({ msg: PHONE_HINT, message: PHONE_HINT });
    }

    if (!doctorId || (!date && !appointmentDetails.scheduleId)) {
      return res.status(400).json({ msg: "Doctor and session are required." });
    }

    // --- 1. FIND OR CREATE PATIENT ---
    let patient = null;
    if (patientId && patientId.trim() !== "") {
      patient = await Patient.findOne({ patientId: patientId.toUpperCase() });
    }

    const passwordPlain = "Walkin123!";

    if (!patient) {
      // Create new patient
      const baseUsername = fullName.toLowerCase().replace(/\s+/g, "") || "patient";
      const randomSuffix = Math.floor(1000 + Math.random() * 9000);
      const username = `${baseUsername}${randomSuffix}`;

      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(passwordPlain, salt);

      // Generate unique values for optional fields if not provided
      const resolvedNic = (nic && nic.trim() !== "")
        ? nic
        : `WALKIN-NIC-${phone}-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const resolvedEmail = (email && email.trim() !== "")
        ? email.toLowerCase()
        : `walkin-${phone}-${Date.now()}@care101.com`;
      const resolvedDob = (dob && dob.trim() !== "")
        ? new Date(dob)
        : new Date("1970-01-01");

      patient = new Patient({
        fullName,
        username,
        email: resolvedEmail,
        nicNumber: resolvedNic,
        password: hashedPassword,
        mobileNumber: phone,
        dateOfBirth: resolvedDob,
        gender: "Other", // Default for walk-in
        district: "Colombo", // Default for walk-in
        isRegistered: false
      });

      await patient.save();

      // Send credentials to patient's mobile number via SMS
      try {
        const { sendWalkinPatientCredentials } = await import("../utils/emailService.js");
        sendWalkinPatientCredentials(patient, passwordPlain).catch(err => {
          console.error("Failed to send walkin credentials:", err);
        });
      } catch (err) {
        console.error("Failed to import sendWalkinPatientCredentials:", err);
      }
    } else {
      // Update missing/mock details if admin has now provided real data
      let detailsUpdated = false;
      if (nic && nic.trim() !== "" && patient.nicNumber.startsWith("WALKIN-NIC-")) {
        patient.nicNumber = nic;
        detailsUpdated = true;
      }
      if (email && email.trim() !== "" && (patient.email.startsWith("walkin-") || patient.email.endsWith("@care101.com"))) {
        patient.email = email.toLowerCase();
        detailsUpdated = true;
      }
      if (dob && dob.trim() !== "" && patient.dateOfBirth.getTime() === new Date("1970-01-01").getTime()) {
        patient.dateOfBirth = new Date(dob);
        detailsUpdated = true;
      }

      if (detailsUpdated) {
        try {
          await patient.save();
        } catch (saveErr) {
          console.error("Failed to update patient walkin details:", saveErr.message);
        }
      }
    }

    // --- 2. BOOK THROUGH THE SHARED SERVICE (session, double booking, limit, atomic token, bill) ---
    const schedule = await findBookableSession({ doctorId, scheduleId: appointmentDetails.scheduleId, date });
    const { appointment, bill, fees } = await createBooking({
      patientId: patient._id,
      schedule,
      visitType,
      reason,
      io: req.io
    });

    // --- 3. CASH IS COLLECTED AT THE COUNTER; CARD IS PAID NEXT THROUGH STRIPE ---
    const paymentMethod = appointmentDetails.paymentMethod || (paymentStatus === "paid" ? "cash" : "card");
    let savedAppointment = appointment;
    if (paymentMethod === "cash") {
      const result = await recordCashPayment(appointment, req.io);
      savedAppointment = result.appointment || await Appointment.findById(appointment._id);
    }

    res.status(201).json({ ...savedAppointment.toObject(), billId: bill._id, fees });

  } catch (err) {
    return sendBookingError(res, err, "Walk-in booking failed. Please try again.");
  }
});

router.put("/appointments/:id", protect, authorize(ROLES.DESK), async (req, res) => {
  try {
    const { status, paymentStatus, arrived, cancelReason } = req.body;
    let appointment = await Appointment.findById(req.params.id);

    if (!appointment) return res.status(404).json({ msg: "Not found" });

    // Nurses handle only the patients of doctors allocated to them
    if (req.user?.role === "nurse") {
      const apptDoctor = await Doctor.findById(appointment.doctorId);
      if (!apptDoctor || !(await isAllocatedNurse(req.user.id, apptDoctor))) {
        return res.status(403).json({ msg: "This patient's doctor is not allocated to you." });
      }
    }

    if (appointment.status && appointment.status.toLowerCase() === "cancelled") {
      return res.status(400).json({ msg: "Cannot edit a Cancelled appointment" });
    }

    // Cancelling settles the bill (closes it, refunds a card, or marks a cash refund due)
    if (status && status.toLowerCase() === "cancelled") {
      await cancelAppointment(appointment, { byStaff: true, reason: cancelReason || "Cancelled by the hospital", io: req.io });
      return res.json(appointment);
    }

    // Marking paid here means cash was collected at the counter. Card payments go through
    // /appointments/:id/card-intent and /card-confirm so Stripe confirms them.
    if (paymentStatus && paymentStatus.toLowerCase() === "paid" && appointment.paymentStatus !== "paid") {
      const result = await recordCashPayment(appointment, req.io);
      appointment = result.appointment || await Appointment.findById(appointment._id);
    } else if (paymentStatus && paymentStatus.toLowerCase() !== "paid" && appointment.paymentStatus === "paid") {
      return res.status(400).json({ msg: "A paid booking cannot be set back to unpaid. Cancel it to refund the patient." });
    }

    if (status) {
      if (status.toLowerCase() === "confirmed" && appointment.paymentStatus?.toLowerCase() !== "paid") {
        return res.status(400).json({ msg: "Cannot set appointment status to Confirmed until payment is Paid." });
      }
      appointment.status = status;
    }

    if (arrived !== undefined) {
      if (arrived && appointment.paymentStatus?.toLowerCase() !== "paid") {
        return res.status(400).json({ msg: "Cannot mark arrival until the patient has paid the fee." });
      }
      appointment.arrived = arrived;
    }

    await appointment.save();
    emitAppointmentUpdated(req.io, appointment);

    res.json(appointment);
  } catch (err) {
    return sendBookingError(res, err, "Could not update the appointment.");
  }
});

// Card payment taken at the counter: the intent is tied to the booking's bill and the server
// checks with Stripe before marking anything paid.
const findAppointmentBill = async (appointmentId) => {
  const appointment = await Appointment.findById(appointmentId);
  if (!appointment) return { error: [404, "Appointment not found"] };
  if (appointment.status === "cancelled") return { error: [400, "This booking was cancelled and can no longer be paid."] };
  let bill = await Bill.findOne({ appointmentId: String(appointment._id) });
  if (!bill) {
    bill = await Bill.create({
      patientId: appointment.patientId,
      appointmentId: appointment._id,
      title: `Consultation - ${appointment.doctorName}`,
      type: "Appointment",
      amount: appointment.amount,
      status: "Pending"
    });
  }
  return { appointment, bill };
};

const startCardPayment = async (bill, req, res) => {
  if (bill.status === "Paid") return res.json({ alreadyPaid: true, billId: bill._id });
  if (bill.status !== "Pending") {
    return res.status(400).json({ msg: `This bill is ${bill.status.toLowerCase()} and cannot be paid.` });
  }
  if (!bill.amount || bill.amount <= 0) {
    return res.status(400).json({ msg: "This bill has no amount yet." });
  }
  const intent = await getOrCreateBillIntent(bill);
  if (intent.status === "succeeded") {
    await markBillPaid(bill._id, intent.id, req.io);
    return res.json({ alreadyPaid: true, billId: bill._id });
  }
  if (intent.status === "processing") {
    return res.status(409).json({ msg: "A payment for this bill is still processing. Please check again shortly." });
  }
  return res.json({ clientSecret: intent.client_secret, paymentIntentId: intent.id, billId: bill._id, amount: bill.amount });
};

const confirmCardPayment = async (bill, req, res) => {
  if (bill.status === "Paid") return res.json({ msg: "Already paid", bill });
  const result = await verifyIntentForBill(bill, req.body?.paymentIntentId);
  if (!result.ok) {
    return res.status(result.pending ? 202 : 400).json({ msg: result.reason, pending: Boolean(result.pending) });
  }
  const paidBill = await settleStaffBillPayment(bill, req.io, result.intent.id);
  if (paidBill?.status !== "Paid") {
    return res.status(409).json({ msg: "This booking was cancelled before the payment was recorded; the card has been refunded." });
  }
  const appointment = bill.appointmentId ? await Appointment.findById(bill.appointmentId) : null;
  return res.json({ msg: "Payment confirmed", bill: paidBill, appointment, queueNumber: appointment?.queueNumber || null });
};

router.post("/appointments/:id/card-intent", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const { bill, error } = await findAppointmentBill(req.params.id);
    if (error) return res.status(error[0]).json({ msg: error[1] });
    return startCardPayment(bill, req, res);
  } catch (err) {
    console.error("Admin card intent error:", err.message);
    res.status(500).json({ msg: "Could not start the card payment." });
  }
});

router.post("/appointments/:id/card-confirm", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const { bill, error } = await findAppointmentBill(req.params.id);
    if (error) return res.status(error[0]).json({ msg: error[1] });
    return confirmCardPayment(bill, req, res);
  } catch (err) {
    console.error("Admin card confirm error:", err.message);
    res.status(500).json({ msg: "Could not confirm the card payment." });
  }
});

router.post("/bills/:billId/card-intent", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const bill = await Bill.findById(req.params.billId);
    if (!bill) return res.status(404).json({ msg: "Bill not found" });
    return startCardPayment(bill, req, res);
  } catch (err) {
    console.error("Admin bill card intent error:", err.message);
    res.status(500).json({ msg: "Could not start the card payment." });
  }
});

router.post("/bills/:billId/card-confirm", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const bill = await Bill.findById(req.params.billId);
    if (!bill) return res.status(404).json({ msg: "Bill not found" });
    return confirmCardPayment(bill, req, res);
  } catch (err) {
    console.error("Admin bill card confirm error:", err.message);
    res.status(500).json({ msg: "Could not confirm the card payment." });
  }
});

router.delete("/appointments/:id", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    await Appointment.findByIdAndDelete(req.params.id);
    await Bill.findOneAndDelete({ appointmentId: req.params.id });
    res.json({ msg: "Appointment removed" });
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 5. BILLING MANAGEMENT
// ==========================================
router.get("/patients/search/patientid/:patientId", protect, authorize(ROLES.DESK), async (req, res) => {
  try {
    const patient = await Patient.findOne({ patientId: req.params.patientId.toUpperCase() }).select("-password");
    if (!patient) return res.status(404).json({ msg: "Patient not found" });
    res.json(patient);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

router.get("/patients/search/mobile/:mobileNumber", protect, authorize(ROLES.DESK), async (req, res) => {
  try {
    const { mobileNumber } = req.params;
    const patients = await Patient.find({
      mobileNumber: { $regex: escapeRegex(mobileNumber), $options: "i" }
    }).select("-password");
    res.json(patients);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// Bills + appointment fees that have no bill of their own, as one list (aggregation stages)
const combinedBillsPipeline = (billed) => [
  { $project: { patientId: 1, title: 1, type: 1, amount: 1, status: 1, date: 1, appointmentId: 1, paymentIntentId: 1, paidAt: 1 } },
  {
    $unionWith: {
      coll: Appointment.collection.name,
      pipeline: [
        { $match: { amount: { $gt: 0 }, _id: { $nin: billed } } },
        {
          $project: {
            patientId: 1,
            title: { $concat: ["Appointment Fee - ", { $ifNull: ["$status", ""] }] },
            type: { $literal: "Appointment" },
            amount: 1,
            status: { $ifNull: ["$paymentStatus", "Pending"] },
            date: 1,
          },
        },
      ],
    },
  },
];

// Paginated: ?page=1&limit=20&q=<patient name or id>&status=<all|paid|unpaid>
// -> { items, total, page, limit, totalPages, summary: { revenue } } (revenue over all bills, like before)
const listBillsPage = async (query, paging) => {
  const billed = await appointmentIdsWithBills();
  const q = String(query.q || "").trim();
  const match = {};
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    match.patientId = { $in: await Patient.find({ $or: [{ fullName: rx }, { patientId: rx }] }).distinct("_id") };
  }
  // ?status=unpaid -> everything not paid (Pending etc.), ?status=paid -> paid only
  const status = String(query.status || "").trim().toLowerCase();
  if (status === "paid") match.status = { $regex: "^paid$", $options: "i" };
  else if (status === "unpaid") match.status = { $not: /^paid$/i };

  const [facet] = await Bill.aggregate([
    ...combinedBillsPipeline(billed),
    { $match: match },
    {
      $facet: {
        items: [{ $sort: { date: -1, _id: -1 } }, { $skip: paging.skip }, { $limit: paging.limit }],
        total: [{ $count: "n" }],
      },
    },
  ]);
  const [revenueRow] = await Bill.aggregate([
    ...combinedBillsPipeline(billed),
    { $match: { status: { $regex: "^paid$", $options: "i" } } },
    {
      $group: {
        _id: null,
        revenue: { $sum: { $cond: [{ $eq: ["$type", "Surgery"] }, { $multiply: ["$amount", 0.25] }, { $ifNull: ["$amount", 0] }] } },
      },
    },
  ]);

  const items = await Bill.populate(facet?.items || [], { path: "patientId", select: "fullName nicNumber patientId" });
  return pageResponse(items, facet?.total?.[0]?.n || 0, paging, { summary: { revenue: revenueRow?.revenue || 0 } });
};

router.get("/bills/all", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const paging = parsePagination(req.query, { defaultLimit: 20, maxLimit: 200 });
    if (paging) return res.json(await listBillsPage(req.query, paging));

    const billed = await appointmentIdsWithBills();
    const [manualBills, appointments] = await Promise.all([
      Bill.find().populate("patientId", "fullName nicNumber patientId").lean(),
      // Only appointments without their own bill, so nothing is listed twice
      Appointment.find({ amount: { $gt: 0 }, _id: { $nin: billed } })
        .select("patientId status amount paymentStatus date")
        .populate("patientId", "fullName nicNumber patientId")
        .lean(),
    ]);

    const appointmentBills = appointments.map(app => ({
      _id: app._id,
      patientId: app.patientId,
      title: `Appointment Fee - ${app.status}`,
      type: "Appointment",
      amount: app.amount,
      status: app.paymentStatus || "Pending",
      date: app.date
    }));

    const combinedHistory = [...manualBills, ...appointmentBills].sort((a, b) => new Date(b.date) - new Date(a.date));
    res.json(combinedHistory);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

router.post("/bills/create", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    // 1. Catch doctorId from the frontend request
    const { patientId, doctorId, title, type, amount, status } = req.body;

    const newBill = new Bill({
      patientId: new mongoose.Types.ObjectId(patientId),
      doctorId: doctorId ? new mongoose.Types.ObjectId(doctorId) : null, // Link doctor if provided
      title,
      type,
      amount,
      status: status || "Pending",
      date: new Date()
    });

    await newBill.save();

    if (status === "Paid") {
      try {
        // 2. Calculate the financial split based on Type
        let hospitalIncome = amount;
        let doctorIncome = 0;

        if (type === "Surgery") {
            hospitalIncome = amount * 0.25; // 25% to Hospital
            doctorIncome = amount * 0.75;   // 75% to Doctor
        }

        // 3. Update HOSPITAL Finance
        const hospitalName = "Suwasevana";
        let hospitalFinance = await HospitalFinance.findOne({ name: hospitalName, doctorId: null });
        if (!hospitalFinance) {
          hospitalFinance = new HospitalFinance({ name: hospitalName, records: [], doctorId: null });
        }
        hospitalFinance.records.unshift({
          type: type.toLowerCase() === 'appointment' ? 'channeling' : 'surgical',
          date: new Date(),
          patients: 1,
          income: hospitalIncome // Uses the 25% calculated above
        });
        await hospitalFinance.save();

        // 4. Update DOCTOR Finance (Only if it's Surgery & Doctor is selected)
        if (type === "Surgery" && doctorId && doctorIncome > 0) {
            let doctorFinance = await HospitalFinance.findOne({ doctorId: doctorId });
            if (!doctorFinance) {
                // Create a finance record for this doctor if they don't have one yet
                doctorFinance = new HospitalFinance({ doctorId: doctorId, name: "Doctor Revenue", records: [] });
            }
            doctorFinance.records.unshift({
                type: 'surgical',
                date: new Date(),
                patients: 1,
                income: doctorIncome // Uses the 75% calculated above
            });
            await doctorFinance.save();
        }

      } catch (finErr) { 
        console.error("Finance Error:", finErr); 
      }
    }

    // Generate and email PDF Receipt if manual bill is paid immediately (Run asynchronously in the background)
    if (status === "Paid") {
      (async () => {
        try {
          const patient = await Patient.findById(newBill.patientId);
          if (patient) {
            let doctor = null;
            if (doctorId) {
              doctor = await Doctor.findById(doctorId);
            }
            const { generateReceiptPdf } = await import("../utils/pdfService.js");
            const { sendPaymentReceipt } = await import("../utils/emailService.js");
            let pdfBuffer = null;
            try {
              pdfBuffer = await generateReceiptPdf(newBill, null, doctor, patient);
            } catch (pdfErr) {
              console.error("Failed to generate PDF for manual bill:", pdfErr);
            }
            await sendPaymentReceipt(patient.email, newBill, pdfBuffer);
          }
        } catch (pdfEmailErr) {
          console.error("Failed to generate/send PDF receipt for manual bill:", pdfEmailErr);
        }
      })();
    }

    await Notification.create({
      userId: newBill.patientId,
      type: "payment",
      message: status === "Paid" 
        ? `Receipt Confirmed! LKR ${amount} paid for ${title}.` 
        : `New Bill Issued: LKR ${amount} due for ${title}.`
    });

    const populatedBill = await Bill.findById(newBill._id).populate("patientId", "fullName nicNumber patientId");
    res.json({ msg: "Bill created successfully", bill: populatedBill });
  } catch (err) {
    console.error("Create Bill Error:", err);
    res.status(500).send("Server Error");
  }
});

// Records a bill paid by staff (cash, or a card payment the server already verified with Stripe).
// Appointment bills go through markBillPaid so the token, income split, notification and
// confirmation email are handled the same way as patient payments.
const settleStaffBillPayment = async (bill, io, paymentIntentId = null) => {
  if (bill.appointmentId) {
    const { bill: paidBill } = await markBillPaid(bill._id, paymentIntentId, io);
    return paidBill;
  }

  bill.status = "Paid";
  if (paymentIntentId) bill.paymentIntentId = paymentIntentId;
  bill.paidAt = new Date();
  await bill.save();

  // 1. Calculate the financial split based on Type
  try {
    let hospitalIncome = bill.amount;
    let doctorIncome = 0;

    if (bill.type === "Surgery") {
        hospitalIncome = bill.amount * 0.25;
        doctorIncome = bill.amount * 0.75;
    }

    // 2. Update HOSPITAL Finance
    const hospitalName = "Suwasevana";
    let hospitalFinance = await HospitalFinance.findOne({ name: hospitalName, doctorId: null });
    if (!hospitalFinance) {
      hospitalFinance = new HospitalFinance({ name: hospitalName, records: [], doctorId: null });
    }
    hospitalFinance.records.unshift({
      type: bill.type.toLowerCase() === 'appointment' ? 'channeling' : 'surgical',
      date: new Date(),
      patients: 1,
      income: hospitalIncome
    });
    await hospitalFinance.save();

    // 3. Update DOCTOR Finance (Only if it's Surgery & Doctor is selected)
    if (bill.type === "Surgery" && bill.doctorId && doctorIncome > 0) {
        let doctorFinance = await HospitalFinance.findOne({ doctorId: bill.doctorId });
        if (!doctorFinance) {
            doctorFinance = new HospitalFinance({ doctorId: bill.doctorId, name: "Doctor Revenue", records: [] });
        }
        doctorFinance.records.unshift({
            type: 'surgical',
            date: new Date(),
            patients: 1,
            income: doctorIncome
        });
        await doctorFinance.save();
    }
  } catch (finErr) {
    console.error("Finance Error:", finErr);
  }

  // 4. Generate and email PDF Receipt (Run asynchronously in the background)
  (async () => {
    try {
      const patient = await Patient.findById(bill.patientId);
      if (patient) {
        let doctor = null;
        if (bill.doctorId) {
          doctor = await Doctor.findById(bill.doctorId);
        }
        const { generateReceiptPdf } = await import("../utils/pdfService.js");
        const { sendPaymentReceipt } = await import("../utils/emailService.js");
        let pdfBuffer = null;
        try {
          pdfBuffer = await generateReceiptPdf(bill, null, doctor, patient);
        } catch (pdfErr) {
          console.error("Failed to generate PDF for manual bill:", pdfErr);
        }
        await sendPaymentReceipt(patient.email, bill, pdfBuffer);
      }
    } catch (pdfEmailErr) {
      console.error("Failed to generate/send PDF receipt for manual bill:", pdfEmailErr);
    }
  })();

  // 5. Create Notification
  await Notification.create({
    userId: bill.patientId,
    type: "payment",
    message: `Receipt Confirmed! LKR ${bill.amount} paid for ${bill.title}.`
  });

  return bill;
};

router.put("/bills/pay/:billId", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const bill = await Bill.findById(req.params.billId);
    if (!bill) {
      return res.status(404).json({ msg: "Bill not found" });
    }

    if (bill.status === "Paid") {
      return res.status(400).json({ msg: "Bill is already paid" });
    }
    if (bill.status !== "Pending") {
      return res.status(400).json({ msg: `This bill is ${bill.status.toLowerCase()} and cannot be paid.` });
    }

    await settleStaffBillPayment(bill, req.io);

    const populatedBill = await Bill.findById(bill._id).populate("patientId", "fullName nicNumber patientId");
    res.json({ msg: "Bill marked as paid successfully", bill: populatedBill });
  } catch (err) {
    console.error("Pay Bill Error:", err);
    res.status(500).json({ msg: "Could not record the payment." });
  }
});

// ==========================================
// 6. STAFF MANAGEMENT
// ==========================================
router.post("/create-staff", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const { name, email, password, role, department } = req.body;
    let user = await Admin.findOne({ email });
    if (user) return res.status(400).json({ msg: "User exists" });

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    user = new Admin({ name, email, password: hashedPassword, role, department });
    await user.save();
    res.json({ msg: `New ${role} created` });
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

router.get("/staff", protect, authorize(["system_admin", "receptionist"]), async (req, res) => {
  try {
    const staff = await Admin.find().select("-password").lean();
    res.json(staff);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

router.delete("/staff/:id", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    if (req.params.id === req.user.id) return res.status(400).json({ msg: "Cannot delete self" });
    await Admin.findByIdAndDelete(req.params.id);
    res.json({ msg: "Staff removed" });
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 7. DOCTOR MANAGEMENT
// ==========================================
router.post("/create-doctor", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const {
      fullName,
      nameWithInitials,
      slmcRegistrationNumber,
      specialization,
      nicNumber,
      email,
      phoneNumber,
      password
    } = req.body;

    // 1. Validation
    if (!fullName || !nameWithInitials || !slmcRegistrationNumber || !specialization || !nicNumber || !email || !phoneNumber || !password) {
      return res.status(400).json({ msg: "All fields are required." });
    }

    // 2. Uniqueness Checks
    const existingDoctorEmail = await Doctor.findOne({ email });
    const existingPatientEmail = await Patient.findOne({ email });
    const existingAdminEmail = await Admin.findOne({ email });

    if (existingDoctorEmail || existingPatientEmail || existingAdminEmail) {
      return res.status(400).json({ msg: "A user with this email already exists." });
    }

    const existingSlmc = await Doctor.findOne({ slmcReg: slmcRegistrationNumber });
    if (existingSlmc) {
      return res.status(400).json({ msg: "A doctor with this SLMC registration number already exists." });
    }

    const existingNic = await Doctor.findOne({ nic: nicNumber });
    if (existingNic) {
      return res.status(400).json({ msg: "A doctor with this NIC number already exists." });
    }

    // 3. Hash Password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // 4. Create Doctor
    const newDoctor = new Doctor({
      name: fullName,
      fullName,
      email,
      password: hashedPassword,
      specialization,
      nic: nicNumber,
      phone: phoneNumber,
      slmcReg: slmcRegistrationNumber,
      nameWithInitials,
      isApproved: true // Direct approval
    });

    await newDoctor.save();

    // 5. Send Welcome Email
    sendDoctorWelcomeEmail(email, fullName, password, slmcRegistrationNumber).catch(err => {
      console.error("Failed to send welcome email to doctor", err);
    });

    // Return the created doctor without password
    const docResponse = newDoctor.toObject();
    delete docResponse.password;

    res.status(201).json({ msg: "Doctor account created successfully and welcome email sent.", doctor: docResponse });

  } catch (err) {
    console.error("Create Doctor Error:", err);
    res.status(500).send("Server Error");
  }
});

router.get("/all-doctors", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const doctors = await Doctor.find().select("-password").sort({ createdAt: -1 }).lean();
    res.json(doctors);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

router.put("/all-doctors/:id/approve", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const { isApproved } = req.body;
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) {
      return res.status(404).json({ msg: "Doctor not found" });
    }

    const wasApproved = doctor.isApproved;
    doctor.isApproved = isApproved;
    await doctor.save();

    // If newly approved, send automated notification email
    if (isApproved && !wasApproved) {
      sendDoctorApprovalEmail(doctor.email, doctor.name || doctor.fullName).catch(err => {
        console.error("Failed to send approval email to doctor", err);
      });
    }

    const docResponse = doctor.toObject();
    delete docResponse.password;

    res.json({ msg: isApproved ? "Doctor approved" : "Doctor rejected", doctor: docResponse });
  } catch (err) {
    console.error("Approve Doctor Error:", err);
    res.status(500).send("Server Error");
  }
});

// Edit a doctor's details (system admin)
router.put("/all-doctors/:id", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) return res.status(404).json({ msg: "Doctor not found" });

    const fields = ["fullName", "nameWithInitials", "specialization", "nic", "phone", "email", "slmcReg"];
    const updates = {};
    for (const field of fields) {
      if (req.body[field] !== undefined) updates[field] = String(req.body[field]).trim();
    }

    const required = { fullName: "Full name", nameWithInitials: "Name with initials", specialization: "Department", email: "Email", slmcReg: "SLMC number" };
    for (const [field, label] of Object.entries(required)) {
      if (updates[field] !== undefined && !updates[field]) {
        return res.status(400).json({ msg: `${label} is required.` });
      }
    }

    // Same uniqueness rules as account creation, ignoring this doctor
    if (updates.email && updates.email !== doctor.email) {
      const taken = await Promise.all([
        Doctor.findOne({ email: updates.email, _id: { $ne: doctor._id } }),
        Patient.findOne({ email: updates.email }),
        Admin.findOne({ email: updates.email })
      ]);
      if (taken.some(Boolean)) return res.status(400).json({ msg: "A user with this email already exists." });
    }
    if (updates.slmcReg && updates.slmcReg !== doctor.slmcReg) {
      if (await Doctor.findOne({ slmcReg: updates.slmcReg, _id: { $ne: doctor._id } })) {
        return res.status(400).json({ msg: "A doctor with this SLMC registration number already exists." });
      }
    }
    if (updates.nic && updates.nic !== doctor.nic) {
      if (await Doctor.findOne({ nic: updates.nic, _id: { $ne: doctor._id } })) {
        return res.status(400).json({ msg: "A doctor with this NIC number already exists." });
      }
    }

    Object.assign(doctor, updates);
    if (updates.fullName) doctor.name = updates.fullName;
    await doctor.save();

    await Notification.create({
      userId: doctor._id,
      type: "system",
      message: "Your profile details were updated by the hospital administration."
    }).catch(err => console.error("Failed to notify doctor of profile update", err));

    const docResponse = doctor.toObject();
    delete docResponse.password;
    res.json({ msg: "Doctor details updated.", doctor: docResponse });
  } catch (err) {
    console.error("Update Doctor Error:", err);
    res.status(500).json({ msg: "Server Error" });
  }
});

const syncTodaySchedulesToDoctorsNow = async (io) => {
  try {
    const now = new Date();
    
    // Define start and end of today in local/configured server time
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(now);
    endOfDay.setHours(23, 59, 59, 999);

    // Fetch approved schedule requests for today
    // Both reads are independent: one round trip instead of two
    const [todaySchedules, doctors] = await Promise.all([
      ScheduleRequest.find({
        status: "approved",
        date: { $gte: startOfDay, $lte: endOfDay }
      })
        .select("doctorId startTime endTime sessionEnded allocatedRoom allocatedNurse")
        .sort({ startTime: 1 })
        .lean(),
      Doctor.find().select("lastArrivalDate isArrived sessionStarted sessionEndedToday currentQueueNumber allocatedRoom allocatedNurse activeScheduleId"),
    ]);
    // Saves are collected and written together at the end
    const dirty = new Set();
    const needsAllocation = new Set();

    // Group schedules by doctorId
    const doctorSchedules = {};
    todaySchedules.forEach(sched => {
      if (!sched.doctorId) return;
      const docIdStr = sched.doctorId.toString();
      if (!doctorSchedules[docIdStr]) {
        doctorSchedules[docIdStr] = [];
      }
      doctorSchedules[docIdStr].push(sched);
    });


    for (const doc of doctors) {
      const docIdStr = doc._id.toString();
      const schedules = doctorSchedules[docIdStr] || [];

      // Check if arrival status is from a previous day and reset if needed
      const arrivalDate = doc.lastArrivalDate ? new Date(doc.lastArrivalDate) : null;
      const isNewDay = arrivalDate && arrivalDate.toDateString() !== now.toDateString();

      if (isNewDay) {
        let changed = false;
        if (doc.isArrived) { doc.isArrived = false; changed = true; }
        if (doc.sessionStarted) { doc.sessionStarted = false; changed = true; }
        if (doc.sessionEndedToday) { doc.sessionEndedToday = false; changed = true; }
        if (doc.currentQueueNumber !== 0) { doc.currentQueueNumber = 0; changed = true; }
        if (changed) dirty.add(doc);
      }

      // Filter out any schedules that have explicitly ended
      const activeSchedules = schedules.filter(s => !s.sessionEnded);

      // If doctor has an active or upcoming schedule today, reset sessionEndedToday
      if (activeSchedules.length > 0 && doc.sessionEndedToday) {
        doc.sessionEndedToday = false;
        dirty.add(doc);
      }

      // Same rule as the queue screen: the session in progress (or next) owns the live room/nurse.
      // Only detect the change here, on a copy: the doctors and schedules above are a snapshot,
      // and writing the snapshot's room/nurse back could undo a reassignment saved meanwhile.
      // Doctors that need a change are re-derived from fresh data below.
      if (applyLiveAllocation(doc.toObject(), activeSchedules, now)) needsAllocation.add(docIdStr);
    }
    await Promise.all([...dirty].map((d) => d.save()));
    for (const id of needsAllocation) await syncDoctorLiveAllocation(id, io);
  } catch (err) {
    console.error("Error in syncTodaySchedulesToDoctors:", err);
  }
};

// The sync only needs to run when something changed (a write) or the day may have rolled over.
// Concurrent callers share one run.
let lastSyncAt = 0;
let syncInFlight = null;
let syncInFlightStartedAt = 0;
const SYNC_MAX_AGE_MS = 60 * 1000;
const syncTodaySchedulesToDoctors = async (io) => {
  if (syncInFlight) {
    // A run that started before the latest write read the old schedules; wait for it, then run
    // again instead of answering this request with the stale result
    if (getLastWriteAt() < syncInFlightStartedAt) return syncInFlight;
    await syncInFlight.catch(() => {});
    if (syncInFlight) return syncInFlight;
  }
  const fresh = Date.now() - lastSyncAt < SYNC_MAX_AGE_MS && getLastWriteAt() < lastSyncAt;
  if (fresh) return;
  const startedAt = Date.now();
  syncInFlightStartedAt = startedAt;
  syncInFlight = syncTodaySchedulesToDoctorsNow(io).finally(() => {
    lastSyncAt = startedAt;
    syncInFlight = null;
  });
  return syncInFlight;
};

router.get("/doctors", protect, authorize(["system_admin", "receptionist", "nurse"]), async (req, res) => {
  try {
    await syncTodaySchedulesToDoctors(req.io);
    const [doctors, todaysOpen] = await Promise.all([
      Doctor.find().select("name specialization isArrived lastArrivalDate allocatedRoom allocatedNurse channelingTime channelingStatus phone profileImage sessionStarted sessionEndedToday currentQueueNumber activeScheduleId").lean(),
      ScheduleRequest.find({ status: "approved", sessionEnded: { $ne: true }, date: dayRange(new Date()) }).sort({ startTime: 1 }).lean(),
    ]);
    // The session each doctor's nurse screens should show (same rule as the live room/nurse),
    // so a nurse never sees or steps through another session's patients
    const openByDoctor = new Map();
    for (const s of todaysOpen) {
      const key = String(s.doctorId);
      if (!openByDoctor.has(key)) openByDoctor.set(key, []);
      openByDoctor.get(key).push(s);
    }
    for (const d of doctors) {
      const session = d.sessionEndedToday ? null : pickCurrentSession(openByDoctor.get(String(d._id)) || [], d);
      d.currentSessionId = session?._id || null;
    }
    res.json(doctors);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// Updated Doctor Status Route with Notification Trigger
router.put("/doctors/:id/status", protect, authorize(["system_admin", "receptionist", "nurse"]), async (req, res) => {
  try {
    const { isArrived, allocatedRoom, allocatedNurse, channelingTime, channelingStatus, sessionStarted, currentQueueNumber: rawQueueNumber } = req.body || {};

    // Reject malformed input with a clear message instead of a server error
    const badInput =
      (isArrived !== undefined && typeof isArrived !== "boolean") ||
      (sessionStarted !== undefined && typeof sessionStarted !== "boolean") ||
      (rawQueueNumber !== undefined && !isWholeNumber(rawQueueNumber)) ||
      (channelingStatus !== undefined && (typeof channelingStatus !== "string" || !channelingStatus.trim())) ||
      (allocatedRoom !== undefined && typeof allocatedRoom !== "string") ||
      (allocatedNurse !== undefined && typeof allocatedNurse !== "string");
    if (badInput) return res.status(400).json({ msg: "Some of the doctor status values are not valid." });
    const currentQueueNumber = rawQueueNumber === undefined ? undefined : Number(rawQueueNumber);

    let doctor = await Doctor.findById(req.params.id);

    if (!doctor) return res.status(404).json({ msg: "Doctor not found" });

    // Nurses only check their own doctors in or out. Moving the queue goes through
    // /api/queue/update, and room/nurse allocation is reception's job.
    if (req.user?.role === "nurse") {
      const onlyArrival = Object.keys(req.body || {}).every((k) => k === "isArrived" || req.body[k] === undefined);
      if (!onlyArrival) {
        return res.status(403).json({ msg: "Nurses can only check a doctor in or out." });
      }
      if (!(await isAllocatedNurse(req.user.id, doctor))) {
        return res.status(403).json({ msg: "This doctor is not allocated to you." });
      }
    }

    const prevArrived = isArrivedToday(doctor);
    const prevQueueNumber = doctor.currentQueueNumber || 0;
    const prevStatus = doctor.channelingStatus;

    // Only the request that actually checks the doctor in tells patients, so a double tap or
    // two staff checking in at once never sends "Doctor Arrived" twice
    let arrivedNow = false;
    if (isArrived === true && !prevArrived) {
      arrivedNow = await claimArrival(doctor._id);
    }

    // Handle Doctor Arrival and Patient Notifications
    if (arrivedNow) {
      try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const activeAppointments = await Appointment.find({
          doctorId: doctor._id,
          date: { $gte: startOfDay, $lte: endOfDay },
          status: { $in: ["confirmed", "Confirmed", "pending", "Pending", "completed", "Completed"] }
        });

        if (activeAppointments.length > 0) {
          const notificationPromises = activeAppointments.map(async (app) => {
            const timeInfo = channelingTime || doctor.channelingTime 
              ? `Sessions start around ${channelingTime || doctor.channelingTime}.` 
              : "Sessions will begin shortly.";

            const createdNotif = await Notification.create({
              userId: app.patientId,
              type: 'arrival',
              title: "Doctor Arrived",
              message: `Dr. ${doctor.name} has arrived at the hospital. ${timeInfo} Please proceed to ${allocatedRoom || doctor.allocatedRoom || 'Room TBA'}.`,
              metadata: { doctorId: doctor._id, appointmentId: app._id }
            });
            if (req.io && createdNotif) {
              emitNotification(req.io, createdNotif);
            }
            return createdNotif;
          });
          await Promise.all(notificationPromises);
        }
      } catch (err) { console.error("Notification trigger error:", err); }
    }

    // Update Doctor Fields
    if (isArrived !== undefined) {
      doctor.isArrived = isArrived;
      if (isArrived === true) {
        clearStaleSession(doctor);
        doctor.lastArrivalDate = new Date();
        doctor.sessionEndedToday = false;
        // When doctor arrives, clear pre-arrival delay unless explicitly setting a new delay status
        if (channelingStatus === undefined && doctor.channelingStatus && doctor.channelingStatus.toLowerCase() !== "on time") {
          doctor.channelingStatus = "On Time";
        }
      }
    }
    const prevNurse = doctor.allocatedNurse || "";
    const prevRoom = doctor.allocatedRoom || "";
    if (allocatedRoom !== undefined) doctor.allocatedRoom = allocatedRoom;
    if (allocatedNurse !== undefined) doctor.allocatedNurse = allocatedNurse;
    // A manual room/nurse change applies to the session in progress (or next) today. Writing it
    // to that schedule too stops the dashboard sync from switching it back to the old nurse.
    const allocationTouched = allocatedRoom !== undefined || allocatedNurse !== undefined;
    const todaysOpen = allocationTouched || isArrived !== undefined ? await openSessionsToday(doctor._id) : null;
    if (allocationTouched) {
      const current = pickCurrentSession(todaysOpen, doctor);
      if (current) {
        if (allocatedRoom !== undefined) current.allocatedRoom = allocatedRoom || "";
        if (allocatedNurse !== undefined) current.allocatedNurse = allocatedNurse || "";
        if (current.isModified()) {
          await current.save();
          if (req.io) req.io.emit("scheduleUpdated", current);
        }
      }
    }
    // A check-in (or a manual change) must leave the doctor on the nurse of their current session,
    // the same rule every other path uses, so the nurse's queue picks the doctor up immediately
    if (todaysOpen?.length && !doctor.sessionEndedToday) applyLiveAllocation(doctor, todaysOpen);
    if (channelingTime !== undefined) doctor.channelingTime = channelingTime;
    if (channelingStatus !== undefined) doctor.channelingStatus = channelingStatus;
    if (sessionStarted !== undefined) {
      if (sessionStarted === true && !isArrivedToday(doctor)) {
        return res.status(400).json({ msg: "Cannot start session until the doctor has been marked as arrived." });
      }
      doctor.sessionStarted = sessionStarted;
    }
    if (currentQueueNumber !== undefined) doctor.currentQueueNumber = currentQueueNumber;

    await doctor.save();

    // Notify patients if delay status changed
    if (channelingStatus !== undefined && channelingStatus !== prevStatus) {
      try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const activeAppointments = await Appointment.find({
          doctorId: doctor._id,
          date: { $gte: startOfDay, $lte: endOfDay },
          status: { $in: ["confirmed", "Confirmed", "pending", "Pending"] }
        });

        const msg = channelingStatus === "On Time"
          ? `Good news! Dr. ${doctor.name} is now on schedule.`
          : `Dr. ${doctor.name} is ${channelingStatus.toLowerCase()}. Please plan accordingly.`;

        await Promise.all(activeAppointments.map(async (appt) => {
          const notif = await Notification.create({
            userId: appt.patientId,
            type: 'doctor_status',
            title: 'Clinic Delay Update',
            message: msg,
            metadata: { doctorId: doctor._id, appointmentId: appt._id, status: channelingStatus }
          });
          if (req.io && notif) {
            emitNotification(req.io, notif);
          }
        }));
      } catch (err) {
        console.error("Delay notification error:", err);
      }
    }

    // Trigger queue notifications on queue number increment
    if (currentQueueNumber !== undefined && currentQueueNumber > prevQueueNumber) {
      try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const appointments = await Appointment.find({
          doctorId: doctor._id,
          date: { $gte: startOfDay, $lte: endOfDay },
          status: { $in: ["confirmed", "Confirmed", "pending", "Pending"] },
          paymentStatus: "paid"
        });

        const notifyPromises = [];
        for (const appt of appointments) {
          const patientToken = appt.queueNumber || 0;
          // Paid patients ahead (unpaid tokens are skipped); 0 when it's this patient's turn
          const diff = patientToken === currentQueueNumber ? 0 : patientToken > currentQueueNumber ? await countPaidAhead(appt, currentQueueNumber) : -1;

          if (diff === 3) {
            notifyPromises.push((async () => {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: 'reminder',
                title: "Queue Alert: 3 Patients Ahead",
                message: `Only 3 patients ahead of you (Token #${patientToken}) for Dr. ${doctor.name}. Please prepare.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: currentQueueNumber }
              });
              emitNotification(req.io, notif);
            })());
          } else if (diff === 1) {
            notifyPromises.push((async () => {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: 'reminder',
                title: "You Are Next in Queue!",
                message: `Token #${currentQueueNumber} is ongoing. Please proceed to ${doctor.allocatedRoom || 'the consultation room'} for Dr. ${doctor.name}.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: currentQueueNumber }
              });
              emitNotification(req.io, notif);
            })());
          } else if (diff === 0) {
            notifyPromises.push((async () => {
              const notif = await Notification.create({
                userId: appt.patientId,
                type: 'reminder',
                title: "Your Turn Now!",
                message: `Token #${patientToken} is now being called by Dr. ${doctor.name} in ${doctor.allocatedRoom || 'the room'}.`,
                metadata: { doctorId: doctor._id, appointmentId: appt._id, currentQueue: currentQueueNumber }
              });
              emitNotification(req.io, notif);
            })());
          }
        }
        await Promise.all(notifyPromises);
      } catch (err) {
        console.error("Queue notification trigger error:", err);
      }
    }

    if (req.io) {
      emitDoctorStatus(req.io, doctor);
      emitDoctorQueueChanged(doctor._id);
      if ((doctor.allocatedNurse || "") !== prevNurse || (doctor.allocatedRoom || "") !== prevRoom) {
        // Nurse screens refetch on this: the new nurse gets the doctor, patients and queue
        req.io.emit("scheduleUpdated", { doctorId: doctor._id, allocatedNurse: doctor.allocatedNurse, allocatedRoom: doctor.allocatedRoom });
      }
      if (isArrived !== undefined && isArrived !== prevArrived) {
        req.io.emit("doctorArrivalAlert", {
          doctorId: doctor._id,
          doctorName: doctor.name,
          specialization: doctor.specialization,
          isArrived: doctor.isArrived,
          allocatedNurse: doctor.allocatedNurse,
          allocatedRoom: doctor.allocatedRoom,
          channelingTime: doctor.channelingTime,
          timestamp: new Date()
        });
      }
      if (channelingStatus !== undefined && channelingStatus !== prevStatus) {
        req.io.emit("doctorDelayAlert", {
          doctorId: doctor._id,
          doctorName: doctor.name,
          specialization: doctor.specialization,
          channelingStatus: doctor.channelingStatus,
          status: doctor.channelingStatus,
          previousStatus: prevStatus,
          allocatedNurse: doctor.allocatedNurse,
          allocatedRoom: doctor.allocatedRoom,
          channelingTime: doctor.channelingTime,
          timestamp: new Date()
        });
      }
      if (currentQueueNumber !== undefined && currentQueueNumber !== prevQueueNumber) {
        req.io.emit("queueUpdated", {
          doctorId: doctor._id,
          currentServingNumber: doctor.currentQueueNumber,
          currentToken: doctor.currentQueueNumber,
          isArrived: doctor.isArrived,
          sessionStarted: doctor.sessionStarted,
          allocatedRoom: doctor.allocatedRoom,
          lastUpdated: new Date()
        });
      }
    }

    res.json(doctor);
  } catch (err) {
    if (isBadIdError(err)) return res.status(400).json({ msg: "Invalid doctor id." });
    console.error("Update Doctor Status Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 1A. FORGOT PASSWORD (ADMIN)
// ==========================================
router.post("/forgot-password", resetRequestLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    const admin = await Admin.findOne({ email });

    // Security check: Don't reveal if the email exists
    if (!admin) {
      return res.json({ msg: "If that email exists, a reset link has been sent." });
    }

    // 1. Generate a random reset token
    const resetToken = crypto.randomBytes(32).toString("hex");

    // 2. Hash the token and set expiration (15 minutes) to save in DB
    admin.resetPasswordToken = crypto.createHash("sha256").update(resetToken).digest("hex");
    admin.resetPasswordExpire = Date.now() + 15 * 60 * 1000;
    await admin.save();

    // 3. Create the reset URL (Points to your Next.js frontend)
    // Make sure NEXT_PUBLIC_FRONTEND_URL or a similar variable exists in your .env
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    const resetUrl = `${frontendUrl}/admin/reset-password/${resetToken}`;

    // 4. Send the Email using our service
    await sendAdminPasswordReset(admin, resetUrl);
    res.json({ msg: "If that email exists, a reset link has been sent." });

  } catch (err) {
    console.error("Forgot Password Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 1B. RESET PASSWORD WITH TOKEN (ADMIN)
// ==========================================
router.put("/reset-password/:token", otpCheckLimiter, async (req, res) => {
  try {
    const { newPassword } = req.body;

    // 1. Re-hash the token from the URL so we can compare it to the DB
    const resetPasswordToken = crypto
      .createHash("sha256")
      .update(req.params.token)
      .digest("hex");

    // 2. Find the admin with this token AND ensure it hasn't expired
    const admin = await Admin.findOne({
      resetPasswordToken,
      resetPasswordExpire: { $gt: Date.now() }
    });

    if (!admin) {
      return res.status(400).json({ msg: "Invalid or expired reset token." });
    }

    // 3. Hash the new password
    const salt = await bcrypt.genSalt(10);
    admin.password = await bcrypt.hash(newPassword, salt);

    // 4. Clear the reset token fields so they can't be used again
    admin.resetPasswordToken = undefined;
    admin.resetPasswordExpire = undefined;
    await admin.save();

    res.json({ msg: "Password successfully reset. You can now log in." });

  } catch (err) {
    console.error("Reset Password Error:", err);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 6A. RESET STAFF PASSWORD (ADMIN OVERRIDE)
// ==========================================
router.post("/staff/:id/reset-password", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    // Find the staff member (Admins, Nurses, Receptionists are in Admin model)
    const staff = await Admin.findById(req.params.id);
    if (!staff) return res.status(404).json({ msg: "Staff member not found" });

    // 1. Generate a temporary password (e.g., Care101@4928)
    // Random and unguessable (the old Care101@NNNN had only 9,000 possibilities)
    const tempPassword = `Care101@${crypto.randomBytes(6).toString("base64url")}`;

    // 2. Hash the temporary password
    const salt = await bcrypt.genSalt(10);
    staff.password = await bcrypt.hash(tempPassword, salt);

    // Optional: If you added the requiresPasswordChange flag to your schema earlier
    // staff.requiresPasswordChange = true;

    await staff.save();

    // 3. Return the RAW password to the admin frontend
    res.json({
      msg: "Password reset successfully",
      tempPassword: tempPassword
    });

  } catch (err) {
    console.error("Reset Staff Password Error:", err.message);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// 1C. CHANGE OWN PASSWORD (LOGGED IN USER)
// ==========================================
router.put("/change-password", protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    // 1. Find the logged-in user (req.user.id comes from your 'protect' middleware)
    const admin = await Admin.findById(req.user.id).select("+password");
    if (!admin) {
      return res.status(404).json({ msg: "User not found" });
    }

    // 2. Check if the current password provided matches the database
    const isMatch = await bcrypt.compare(currentPassword, admin.password);
    if (!isMatch) {
      return res.status(400).json({ msg: "Incorrect current password." });
    }

    // 3. Hash the new password
    const salt = await bcrypt.genSalt(10);
    admin.password = await bcrypt.hash(newPassword, salt);

    // 4. Save the updated user
    await admin.save();

    res.json({ msg: "Password successfully updated." });

  } catch (err) {
    console.error("Change Password Error:", err.message);
    res.status(500).send("Server Error");
  }
});

// ==========================================
// TEST NOTIFICATIONS (Email & SMS Diagnostic)
// ==========================================
router.post("/test-notifications", protect, authorize(["system_admin"]), async (req, res) => {
  try {
    const { email, phone } = req.body || {};
    // Diagnostic only: defaults to the system's own inbox
    const targetEmail = email || process.env.EMAIL_USER;
    const targetPhone = phone;

    const { testNotifications } = await import("../utils/emailService.js");
    const results = await testNotifications({ email: targetEmail, phone: targetPhone });

    res.json({
      msg: "Notification diagnostic test executed",
      targets: { email: targetEmail, phone: targetPhone },
      results
    });
  } catch (err) {
    console.error("Test Notifications Error:", err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
