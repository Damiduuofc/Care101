import Stripe from "stripe";
import Bill from "../models/Bill.js";
import Appointment from "../models/Appointment.js";
import Notification from "../models/Notification.js";
import HospitalFinance from "../models/Finance.js";
import Patient from "../models/Patient.js";
import Doctor from "../models/Doctor.js";
import { generateReceiptPdf } from "./pdfService.js";
import ScheduleRequest from "../models/ScheduleRequest.js";
import { sendPaymentReceipt, sendBookingConfirmation } from "./emailService.js";
import { assignQueueToken } from "./queueToken.js";
import { emitAppointmentUpdated, emitNotification } from "./realtime.js";
import { HOSPITAL_CHANNELING_FEE } from "../config/fees.js";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  timeout: 10000,
  maxNetworkRetries: 2
});

// Stripe amounts are in the smallest currency unit (LKR cents)
export const toStripeAmount = (amount) => Math.round(Number(amount) * 100);

const HOSPITAL_NAME = "Suwasevana";

// Only reuse an untouched PaymentIntent; intents stuck in requires_action / requires_confirmation
// from an interrupted 3DS or confirmation attempt can fail when re-presented in PaymentSheet.
const REUSABLE_INTENT_STATUSES = ["requires_payment_method"];
const STALE_INTENT_STATUSES = ["requires_confirmation", "requires_action"];

// Returns a PaymentIntent for the bill, reusing an untouched one when possible
// (so a retried or repeated "Pay" never creates a second charge for the same bill).
export const getOrCreateBillIntent = async (bill) => {
  if (bill.paymentIntentId) {
    try {
      const existing = await stripe.paymentIntents.retrieve(bill.paymentIntentId);
      if (existing.status === "succeeded" || existing.status === "processing") {
        return existing;
      }
      if (REUSABLE_INTENT_STATUSES.includes(existing.status) && existing.amount === toStripeAmount(bill.amount)) {
        return existing;
      }
      if (STALE_INTENT_STATUSES.includes(existing.status)) {
        stripe.paymentIntents.cancel(existing.id).catch(() => {});
      }
    } catch (err) {
      console.error("Failed to retrieve existing PaymentIntent:", err.message);
    }
  }

  const intent = await stripe.paymentIntents.create({
    amount: toStripeAmount(bill.amount),
    currency: "lkr",
    // Card-style methods only: redirect-based methods can leave the app without returning a result
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    metadata: {
      billId: String(bill._id),
      patientId: String(bill.patientId),
      appointmentId: bill.appointmentId ? String(bill.appointmentId) : ""
    }
  });

  bill.paymentIntentId = intent.id;
  await bill.save();
  return intent;
};

// Checks with Stripe that the intent really paid this bill in full.
export const verifyIntentForBill = async (bill, paymentIntentId) => {
  const intentId = paymentIntentId || bill.paymentIntentId;
  if (!intentId) return { ok: false, reason: "No payment found for this bill" };

  const intent = await stripe.paymentIntents.retrieve(intentId);
  if (intent.metadata?.billId && intent.metadata.billId !== String(bill._id)) {
    return { ok: false, reason: "Payment does not belong to this bill" };
  }
  if (intent.status === "processing") {
    return { ok: false, pending: true, status: intent.status, reason: "Payment is still processing" };
  }
  if (intent.status !== "succeeded") {
    return { ok: false, status: intent.status, reason: `Payment not completed (${intent.status})` };
  }
  if (intent.amount_received < toStripeAmount(bill.amount)) {
    return { ok: false, reason: "Paid amount does not match the bill" };
  }
  return { ok: true, intent };
};

// sign = -1 records a refund (reverses the split recorded when the booking was paid)
const recordChannelingIncome = async (appointment, totalAmount, sign = 1) => {
  const hospitalIncome = sign * Math.min(HOSPITAL_CHANNELING_FEE, totalAmount);
  const doctorIncome = sign * (totalAmount > HOSPITAL_CHANNELING_FEE ? totalAmount - HOSPITAL_CHANNELING_FEE : 0);
  const date = new Date(appointment.date);

  await Promise.all([
    HospitalFinance.findOneAndUpdate(
      { doctorId: appointment.doctorId, name: HOSPITAL_NAME },
      {
        $setOnInsert: { doctorId: appointment.doctorId, name: HOSPITAL_NAME },
        $push: { records: { $each: [{ type: "channeling", date, patients: 1, income: doctorIncome }], $position: 0 } }
      },
      { upsert: true }
    ),
    HospitalFinance.findOneAndUpdate(
      { doctorId: null, name: HOSPITAL_NAME },
      {
        $setOnInsert: { doctorId: null, name: HOSPITAL_NAME },
        $push: { records: { $each: [{ type: "channeling", date, patients: 1, income: hospitalIncome }], $position: 0 } }
      },
      { upsert: true }
    )
  ]);
};

export const reverseChannelingIncome = (appointment, totalAmount) =>
  recordChannelingIncome(appointment, totalAmount, -1);

// Marks a bill paid exactly once (safe to call again from retries or reconciliation):
// updates the linked appointment, issues its queue token, records income, notifies and emails a receipt.
export const markBillPaid = async (billId, paymentIntentId, io) => {
  // Only an open bill can become paid (a cancelled booking's bill stays cancelled)
  const bill = await Bill.findOneAndUpdate(
    { _id: billId, status: "Pending" },
    { status: "Paid", paidAt: new Date(), ...(paymentIntentId ? { paymentIntentId } : {}) },
    { new: true }
  );

  if (!bill) {
    const existing = await Bill.findById(billId);
    // The booking was cancelled (e.g. its unpaid hold ran out) just as the card was charged: refund it
    if (existing?.status === "Cancelled" && paymentIntentId) {
      try {
        await stripe.refunds.create({ payment_intent: paymentIntentId });
        existing.status = "Refunded";
        existing.paymentIntentId = paymentIntentId;
        await existing.save();
        console.warn(`Refunded payment ${paymentIntentId} for cancelled bill ${existing._id}`);
      } catch (refundErr) {
        console.error(`Refund for cancelled bill ${existing._id} failed:`, refundErr.message);
      }
    }
    // Otherwise it was already marked paid by an earlier call
    return { bill: existing, alreadyPaid: existing?.status === "Paid" };
  }

  let appointment = null;
  if (bill.appointmentId) {
    appointment = await Appointment.findById(bill.appointmentId);
    if (appointment && appointment.paymentStatus !== "paid") {
      appointment.paymentStatus = "paid";
      appointment.holdExpiresAt = undefined;
      if (appointment.status !== "cancelled") {
        appointment.status = "confirmed";
        await assignQueueToken(appointment);
      }
      await appointment.save();
    }
  }

  const sideEffects = [];
  if (appointment && appointment.paymentStatus === "paid") {
    sideEffects.push(
      recordChannelingIncome(appointment, appointment.amount || bill.amount)
        .catch(finErr => console.error("Finance Update Failed:", finErr))
    );
    emitAppointmentUpdated(io, appointment);
  }

  sideEffects.push(
    Notification.create({
      userId: bill.patientId,
      type: "payment",
      title: "Payment Confirmed",
      message: appointment?.queueNumber
        ? `Payment Successful! LKR ${bill.amount} paid for ${bill.title}. Your queue token is #${appointment.queueNumber}.`
        : `Payment Successful! LKR ${bill.amount} paid for ${bill.title}.`
    })
      .then(notif => emitNotification(io, notif))
      .catch(notifErr => console.error("Payment notification error:", notifErr))
  );

  await Promise.all(sideEffects);

  // Generate PDF and email receipt in the background
  (async () => {
    try {
      const patient = await Patient.findById(bill.patientId);
      if (!patient) return;
      const doctor = appointment ? await Doctor.findById(appointment.doctorId) : null;
      let pdfBuffer = null;
      try {
        pdfBuffer = await generateReceiptPdf(bill, appointment, doctor, patient);
      } catch (pdfErr) {
        console.error("Failed to generate PDF receipt:", pdfErr);
      }
      if (appointment) {
        // Booking confirmation (with token, room and the receipt attached) is only sent once paid
        const schedule = appointment.scheduleId ? await ScheduleRequest.findById(appointment.scheduleId) : null;
        const room = schedule?.allocatedRoom || doctor?.allocatedRoom || "TBA";
        await sendBookingConfirmation(patient.email, appointment, room, pdfBuffer);
      } else {
        await sendPaymentReceipt(patient.email, bill, pdfBuffer);
      }
    } catch (pdfEmailErr) {
      console.error("Failed to generate/send PDF receipt:", pdfEmailErr);
    }
  })();

  return { bill, appointment, alreadyPaid: false };
};

const lastReconciledAt = new Map();
const RECONCILE_INTERVAL_MS = 30 * 1000;

// Recovers payments that succeeded in Stripe but were never recorded
// (e.g. the app lost connection right after the card was charged).
// Throttled per patient because it's called from endpoints the app polls.
export const reconcilePendingBills = async (patientId, io) => {
  const key = String(patientId);
  const now = Date.now();
  if (now - (lastReconciledAt.get(key) || 0) < RECONCILE_INTERVAL_MS) return;
  lastReconciledAt.set(key, now);

  const pendingBills = await Bill.find({
    patientId,
    status: "Pending",
    paymentIntentId: { $exists: true, $ne: null }
  }).sort({ date: -1 }).limit(5).lean();

  if (!pendingBills.length) return;

  await Promise.allSettled(
    pendingBills.map(async (bill) => {
      try {
        const result = await verifyIntentForBill(bill);
        if (result.ok) {
          await markBillPaid(bill._id, result.intent.id, io);
          console.log(`✅ Recovered unrecorded payment for bill ${bill._id}`);
        }
      } catch (err) {
        console.error(`Payment reconciliation failed for bill ${bill._id}:`, err.message);
      }
    })
  );
};

// Handles Stripe webhook events so payments are confirmed server-side even if the app drops offline.
export const handleStripeWebhookEvent = async (rawBody, signature, io) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    throw Object.assign(new Error("Stripe webhook secret not configured"), { status: 503 });
  }
  const event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object;
    const billId = intent?.metadata?.billId;
    if (billId) {
      const bill = await Bill.findById(billId);
      if (bill && bill.status === "Pending") {
        const verified = await verifyIntentForBill(bill, intent.id);
        if (verified.ok) {
          await markBillPaid(bill._id, intent.id, io);
        }
      }
    }
  }
  return event;
};
