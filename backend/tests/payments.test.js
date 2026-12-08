import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.STRIPE_SECRET_KEY ||= "sk_test_dummy_for_unit_tests";
process.env.JWT_SECRET = "qa-secret";

const { default: express } = await import("express");
const { default: jwt } = await import("jsonwebtoken");
const { default: mongoose } = await import("mongoose");
const { MongoMemoryServer } = await import("mongodb-memory-server");

const Patient = (await import("../models/Patient.js")).default;
const Doctor = (await import("../models/Doctor.js")).default;
const ScheduleRequest = (await import("../models/ScheduleRequest.js")).default;
const Appointment = (await import("../models/Appointment.js")).default;
const Bill = (await import("../models/Bill.js")).default;
const HospitalFinance = (await import("../models/Finance.js")).default;
const appointmentRoutes = (await import("../routes/appointments.js")).default;
const paymentRoutes = (await import("../routes/payments.js")).default;
const { stripe, getOrCreateBillIntent, reconcilePendingBills } = await import("../utils/paymentService.js");

let mongod, server, base, patient, doctor, schedule;
let stripeState;

const origRetrieve = stripe.paymentIntents.retrieve.bind(stripe.paymentIntents);
const origCreate = stripe.paymentIntents.create.bind(stripe.paymentIntents);
const origCancel = stripe.paymentIntents.cancel.bind(stripe.paymentIntents);

const tok = (id, role = "patient") => jwt.sign({ id: String(id), role }, process.env.JWT_SECRET);
const api = async (method, path, user, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${tok(user._id, user.role || "patient")}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { code: res.status, json: await res.json().catch(() => ({})) };
};

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Appointment.init();

  stripe.paymentIntents.retrieve = async (id) => {
    stripeState.retrieves.push(id);
    const found = stripeState.intents.get(id);
    if (!found) throw new Error(`Unknown intent ${id}`);
    return found;
  };
  stripe.paymentIntents.create = async (params) => {
    const id = `pi_mock_${++stripeState.seq}`;
    const intent = {
      id,
      client_secret: `${id}_secret`,
      status: "requires_payment_method",
      amount: params.amount,
      amount_received: 0,
      metadata: params.metadata || {}
    };
    stripeState.intents.set(id, intent);
    stripeState.creates.push(id);
    return intent;
  };
  stripe.paymentIntents.cancel = async (id) => {
    stripeState.cancels.push(id);
    const found = stripeState.intents.get(id);
    if (found) found.status = "canceled";
    return found;
  };

  const app = express();
  app.use(express.json());
  app.use((req, _r, n) => {
    req.io = { emit() {}, to() { const t = { to: () => t, emit() {} }; return t; } };
    n();
  });
  app.use("/api/appointments", appointmentRoutes);
  app.use("/api/payments", paymentRoutes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  stripe.paymentIntents.retrieve = origRetrieve;
  stripe.paymentIntents.create = origCreate;
  stripe.paymentIntents.cancel = origCancel;
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  stripeState = { seq: 0, intents: new Map(), retrieves: [], creates: [], cancels: [] };
  await Promise.all([
    Patient.deleteMany({}),
    Doctor.deleteMany({}),
    ScheduleRequest.deleteMany({}),
    Appointment.deleteMany({}),
    Bill.deleteMany({}),
    HospitalFinance.deleteMany({})
  ]);
  await mongoose.connection.collection("queuecounters").deleteMany({});

  patient = await Patient.create({
    patientId: "P-TEST-1",
    fullName: "Test Patient",
    email: "p@test.lk",
    nicNumber: "901234567V",
    mobileNumber: "0771234567",
    dateOfBirth: new Date("1990-01-01"),
    gender: "Male",
    district: "Kandy",
    password: "x"
  });
  doctor = await Doctor.create({ name: "Dr. Perera", email: "doc@test.lk", password: "x", slmcReg: "S100", channelingFee: 2000 });
  const start = new Date(Date.now() + 2 * 3600 * 1000);
  const end = new Date(Date.now() + 4 * 3600 * 1000);
  schedule = await ScheduleRequest.create({
    doctorId: doctor._id,
    doctorName: "Dr. Perera",
    date: start,
    startTime: start,
    endTime: end,
    status: "approved"
  });
});

test("PAY-01 getOrCreateBillIntent reuses requires_payment_method but replaces stuck requires_action", async () => {
  const bill = await Bill.create({ patientId: patient._id, title: "Test", amount: 3500, status: "Pending" });
  const first = await getOrCreateBillIntent(bill);
  assert.equal(first.status, "requires_payment_method");

  const reused = await getOrCreateBillIntent(bill);
  assert.equal(reused.id, first.id);
  assert.equal(stripeState.creates.length, 1);

  // Simulate interrupted 3DS challenge
  stripeState.intents.get(first.id).status = "requires_action";
  const replaced = await getOrCreateBillIntent(bill);
  assert.notEqual(replaced.id, first.id);
  assert.deepEqual(stripeState.cancels, [first.id]);
  assert.equal(stripeState.creates.length, 2);
});

test("PAY-02 booking with includePaymentIntent returns intent inline and pay-bill confirms atomically", async () => {
  const book = await api("POST", "/api/appointments/book", patient, {
    doctorId: doctor._id,
    scheduleId: schedule._id,
    visitType: "Consultation",
    reason: "Fever",
    includePaymentIntent: true
  });
  assert.equal(book.code, 201);
  assert.ok(book.json.billId);
  assert.ok(book.json.paymentIntent?.clientSecret);
  assert.ok(book.json.paymentIntent?.paymentIntentId);

  const intentId = book.json.paymentIntent.paymentIntentId;
  const intent = stripeState.intents.get(intentId);
  intent.status = "succeeded";
  intent.amount_received = intent.amount;

  const confirm = await api("PUT", `/api/payments/pay-bill/${book.json.billId}`, patient, {
    paymentIntentId: intentId
  });
  assert.equal(confirm.code, 200);
  assert.equal(confirm.json.bill.status, "Paid");
  assert.equal(confirm.json.queueNumber, book.json.queueNumber);

  // Idempotent repeat still returns queueNumber
  const repeat = await api("PUT", `/api/payments/pay-bill/${book.json.billId}`, patient, {
    paymentIntentId: intentId
  });
  assert.equal(repeat.code, 200);
  assert.equal(repeat.json.queueNumber, book.json.queueNumber);

  // HospitalFinance updated for both doctor and system
  const docs = await HospitalFinance.find({}).lean();
  assert.equal(docs.length, 2);
  assert.equal(docs.find(d => d.doctorId)?.records[0]?.income, 2000);
  assert.equal(docs.find(d => !d.doctorId)?.records[0]?.income, 1500);
});

test("PAY-03 reconcilePendingBills recovers multiple succeeded bills in parallel", async () => {
  const b1 = await Bill.create({ patientId: patient._id, title: "Bill 1", amount: 1000, status: "Pending" });
  const b2 = await Bill.create({ patientId: patient._id, title: "Bill 2", amount: 2000, status: "Pending" });
  const i1 = await getOrCreateBillIntent(b1);
  const i2 = await getOrCreateBillIntent(b2);

  stripeState.intents.get(i1.id).status = "succeeded";
  stripeState.intents.get(i1.id).amount_received = i1.amount;
  stripeState.intents.get(i2.id).status = "succeeded";
  stripeState.intents.get(i2.id).amount_received = i2.amount;

  await reconcilePendingBills(patient._id, null);

  const updated = await Bill.find({ _id: { $in: [b1._id, b2._id] } }).lean();
  assert.ok(updated.every(b => b.status === "Paid"));
});
