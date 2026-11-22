# Queue Management: Manual Test Cases

Happy path and exception path checks for the queue, and how it appears in the **nurse**, **doctor**, **patient** and **reception/admin** accounts.

- **H** = happy path, **E** = exception path
- Cases marked **WATCH** are ones where reading the code suggests the app may not behave as expected. They have not been run; treat them as the first places to look.
- Automated coverage already exists for the server rules (`npm run qa` in `backend`, 57 tests). These cases cover what those tests cannot: what each account actually sees on screen, and live updates between accounts.

## 1. Setup

| Item | Value |
|---|---|
| Screens: nurse (web) | Nurse OPD Queue `/admin/queue`, Doctor Arrival `/admin/queue/doctor-arrival`, Patient Arrival `/admin/queue/patient-arrival`, Today's Assignments on the dashboard |
| Screens: doctor (mobile app) | Dashboard, Today's Patients, Channeling Status (delay), Appointment (schedule requests) |
| Screens: patient (mobile app) | Home (Upcoming Appointment card + Live Queue Status), Book Appointment, My Appointments, home screen widget, notifications |
| Screens: reception/admin (web) | Appointments, Channeling Time (room/nurse allocation), Billing |
| Demo data | `node tests/tools/ui-stack.mjs` in `backend` seeds Dr. Perera (arrived, Room 1, nurse Nimali) with tokens 1 paid, 2 unpaid, 3 paid, 4 paid. Staff logins are listed at the top of that file. |

**Base data for most cases** (call it the *standard day*):

- Nurse A and Nurse B, one receptionist
- Doctor X with one approved session today: Room 1, Nurse A
- Patients P1 to P5 booked with Doctor X today: tokens 1, 3, 4, 5 paid; token 2 **unpaid**
- Keep three devices/windows open side by side: Nurse A (web), Doctor X (app), one patient (app)

---

## 2. Nurse account

### 2.1 Which doctors the nurse sees

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-01 | H | Log in as Nurse A, open Nurse OPD Queue | Doctor X card is shown with Room 1. Header shows `0 / 1 Active Sessions` |
| N-02 | H | Log in as Nurse B, open Nurse OPD Queue | Doctor X is **not** shown. "No Doctors Assigned" message |
| N-03 | H | Nurse A opens Doctor Arrival | Doctor X listed with "Assigned to You" |
| N-04 | H | Nurse A opens the dashboard | Today's Assignments shows Doctor X, time slot, total patients and the patient list |
| N-05 | H | Nurse name stored as `  nimali ` (different case, extra spaces) on the session | Doctor still appears for that nurse |
| N-06 | E | Session approved with **no** nurse allocated | Doctor appears on no nurse's queue. Reception can still see the doctor |
| N-07 | E | Doctor has no session today | Doctor not shown on any nurse queue |
| N-08 | E | Doctor is late: session end time has passed, session never ended | Doctor and patients **stay** on Nurse A's screens |

### 2.2 Doctor check-in (arrival)

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-10 | H | Doctor Arrival, press **Check In** for Doctor X | Status changes to arrived, button becomes **Mark Away**. Start Session becomes enabled on the queue screen |
| N-11 | H | Same, watch the patient app | Every patient booked today gets a "Doctor Arrived" notification with the room |
| N-12 | H | Doctor was set to "Delayed 20 mins", then nurse checks them in | Delay clears back to "On Time" |
| N-13 | H | On the queue screen with doctor not arrived, press **Check In Doctor Now** | Doctor is checked in from that screen, Start Session enables |
| N-14 | E | Press **Mark Away** after check-in, before starting | Start Session is disabled again with "Doctor must be checked in to start session." |
| N-15 | E | Doctor was checked in **yesterday** and never checked out. Open today | Doctor shows as not arrived today. Start is blocked until checked in again |
| N-16 | E | Check in twice quickly (double tap) | Only one "Doctor Arrived" notification per patient |
| N-17 | E / WATCH | As Nurse B, call check-in for Doctor X (not allocated to B) directly, since the screen hides the button | Should be refused. The server route does not check allocation for arrival, so this may succeed |

### 2.3 Start session

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-20 | H | Doctor arrived, press **Start Session** | Button becomes **End Session**. Counter shows token **1**. Header shows `1 / 1 Active Sessions`. "Currently Serving" shows P1 and Token #1 |
| N-21 | H | Token 1 is unpaid, token 2 is paid. Start | Counter starts on **2** (first paid token) |
| N-22 | H | No paid patients at all. Start | Session starts on 1, "No patient currently scheduled for today" |
| N-23 | H | Start, then mark doctor away and check in again | Counter keeps the token being served, does not go back to the first |
| N-24 | E | Doctor not arrived | Start Session disabled. If forced: "Cannot start session until the doctor has been marked as arrived." |
| N-25 | E | All of the doctor's sessions today already ended | Start disabled with "All of this doctor's sessions today have been completed." |
| N-26 | E | Nurse B forces a start on Doctor X | Refused: "This doctor is not allocated to you." Nothing changes on Nurse A's screen |
| N-27 | E | Press Start twice quickly | Button shows a spinner and is disabled while saving. Session starts once |
| N-28 | E | Network drops while pressing Start | No crash. Button returns to normal. After reconnect the screen shows the true state |

### 2.4 Moving the queue

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-30 | H | Session on token 1, press **+** | P1 is marked completed. Counter moves to **3**, skipping unpaid token 2 |
| N-31 | H | Press **+** through to the last patient | Each patient is completed in turn. Counter follows paid tokens only |
| N-32 | H | Press **−** | Counter goes back to the previous paid token. No one is "un-completed" |
| N-33 | H | P2 pays at reception while the session is on token 1 | Token 2 now appears in the list and **+** moves 1 → 2 |
| N-34 | H | A walk-in is booked and paid during the session | New token appears at the end of the list without a page refresh |
| N-35 | E | Session not started | **+** and **−** are disabled |
| N-36 | E | Press **−** on the first token | Counter never goes below 0 |
| N-37 | E | Press **+** on the last patient | Counter moves one past the last token. Serving panel shows no patient. No error |
| N-38 | E | Press **+** many times quickly | Each press is handled once. No skipped or duplicated completions |
| N-39 | E | Patient on the current token was cancelled by reception | That patient disappears. **+** moves on normally. No completion is logged for them |
| N-40 | E | Send a non-number as the serving number (API) | Clear error, queue unchanged. Should not be a server crash |
| N-41 | E | Send increment for a doctor whose session is not started (API) | Should be refused. The UI disables it, so confirm the server does too |

### 2.5 End session

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-50 | H | Press **End Session**, confirm | Confirmation reads "End this session? It cannot be restarted…". Counter resets to 0. Doctor leaves Nurse A's queue |
| N-51 | H | Doctor has a second session later today with Nurse B | After Nurse A ends session 1, Doctor X appears on **Nurse B's** queue with session 2's room. Start is available for Nurse B |
| N-52 | H | Second session is also Nurse A's | Doctor stays on Nurse A's screen. Starting again begins at session 2's first paid token |
| N-53 | E | Press End Session, then **Cancel** in the dialog | Nothing changes |
| N-54 | E | End the only/last session, then try to start again | Start disabled: "All of this doctor's sessions today have been completed." |
| N-55 | E | End a session while patients are still waiting | Session ends. Those patients see their booking move on (see P-33). Decide whether a warning is wanted here |
| N-56 | E | Reception adds a new session after the day was marked ended | Doctor comes back onto the allocated nurse's queue and can be started |

### 2.6 Patient arrival

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-60 | H | Patient Arrival, mark a **paid** patient as arrived | Row shows arrived. Doctor's app shows "Arrived" for that patient. Nurse dashboard shows the Arrived tag |
| N-61 | H | Un-mark arrival | Returns to not arrived everywhere |
| N-62 | E | Patient is **unpaid** | Arrive button is disabled. If forced: "Cannot mark arrival until the patient has paid the fee." |
| N-63 | E | Appointment was cancelled | "Cannot edit a Cancelled appointment" |
| N-64 | E | Nurse B opens Patient Arrival | Does not list Doctor X's patients |

### 2.7 Delay alerts

| ID | Type | Steps | Expected |
|---|---|---|---|
| N-70 | H | Doctor X sets "Late by 20 mins" in the app. Nurse A is on Doctor Arrival | Popup "Doctor Delay Alert" with doctor, room, clinic time and new status. Chime plays. Alert added to the Alerts list |
| N-71 | H | Same, Nurse A is on Queue or Patient Arrival | Ding plays. Doctor's status updates on the card |
| N-72 | H | Doctor sets back to On Time | Status updates for Nurse A |
| N-73 | E | Same event, watched from **Nurse B** | **No** popup and no sound. (Doctor's status text may still refresh.) |
| N-74 | E | Receptionist/admin watching | They **do** get the alert for every doctor |
| N-75 | E | Doctor has no nurse allocated | No nurse is alerted. Reception still is |
| N-76 | E | Chime switched off | Popup shows, no sound |
| N-77 | E | Doctor sets the same status twice | No second round of patient notifications |

---

## 3. Doctor account (mobile app)

| ID | Type | Steps | Expected |
|---|---|---|---|
| D-01 | H | Open Today's Patients before check-in | Banner "Session not started" / "Mark your arrival with the nurse to begin" |
| D-02 | H | Nurse checks the doctor in | Banner changes to "The nurse will start the queue shortly" without refreshing |
| D-03 | H | Nurse starts the session | Banner "Now serving #1" with patient name and "Next: #3". P1 shows "In consultation", P3 shows "Up next" |
| D-04 | H | Nurse presses **+** | P1 becomes "Done". Banner and badges move on live |
| D-05 | H | Last patient is being served | Banner shows "Last patient" |
| D-06 | H | All patients done | "No more patients waiting" |
| D-07 | H | Nurse ends the session | Banner "Session ended" with "N of M patients seen" |
| D-08 | H | Nurse marks a patient arrived | Patient row changes from "Not arrived" to "Arrived" |
| D-09 | H | Set Channeling Status to "Late by 10 mins" | "Status confirmed: Delayed 10 mins". Patients get a notification. Allocated nurse gets the alert (N-70) |
| D-10 | H | Dashboard header | Shows arrival time, delay (when not On Time) and current queue number |
| D-11 | H | Tap a patient | Opens that patient's records |
| D-12 | E | No appointments today | "No appointments today" |
| D-13 | E | Unpaid patient in the list | Confirm how they are shown. They must never become "In consultation" or "Up next" |
| D-14 | E | Phone loses connection during a session, then reconnects | List catches up to the real token. No stale "In consultation" |
| D-15 | E | Delay status update fails (server down) | "Failed to update status". Previous status stays selected |
| D-16 | E | Doctor with two sessions today, first one ended | Banner must not stay on "Session ended" for the whole day; the second session shows as waiting to start |
| D-17 | E / WATCH | As Doctor X, send a queue update for **Doctor Y** (API) | Should be refused. The route allows the doctor role but does not check the doctor is updating their own queue |
| D-18 | E | Doctor checks in from an earlier day's leftover running session | Old session and token are cleared, today starts fresh |

---

## 4. Patient account (mobile app)

### 4.1 Booking and token

| ID | Type | Steps | Expected |
|---|---|---|---|
| P-01 | H | Book a session and pay by card | "Payment Successful" with the token number. Home shows YOUR TOKEN |
| P-02 | H | Book but do not pay | Home card shows **AWAITING PAYMENT**: "Your token is #N. Pay the fee to join the queue." No patients-ahead count |
| P-03 | H | Pay later from the awaiting-payment box | Patient joins the live queue with the same token number |
| P-04 | H | Two patients book the same session at the same moment | Different token numbers |
| P-05 | E | Book the same session twice | "You already have a booking in this session." |
| P-06 | E | Session is full | "Sorry, this session is full. Please choose another session." |
| P-07 | E | Last place taken by someone else during booking | "Sorry, this session just filled up…" and no booking is left behind |
| P-08 | E | Session already ended | "This session has already ended. Please choose another session." |
| P-09 | E | Unpaid booking left past the hold time (default 120 min, or until the session starts, minimum 30 min) | Booking is cancelled and the place released. Patient is told. Token number is **not** reused |
| P-10 | E | Card payment fails | "Payment Failed". Booking stays as awaiting payment |
| P-11 | E | Payment succeeds just as the hold expires | Booking is kept as paid, not cancelled |

### 4.2 Live queue

| ID | Type | Steps | Expected |
|---|---|---|---|
| P-20 | H | Paid patient (token 4) opens Home before the session | Token shown. Check Status shows "WAITING TO START" |
| P-21 | H | Nurse checks the doctor in | "Doctor Arrived" notification with the room |
| P-22 | H | Nurse starts the session | "Channeling Session Started" notification. Status becomes "SESSION LIVE". ONGOING TOKEN shows 1 |
| P-23 | H | Nurse moves the queue | ONGOING TOKEN and PATIENTS AHEAD update live without refresh |
| P-24 | H | 3 paid patients ahead | "Queue Alert: 3 Patients Ahead" |
| P-25 | H | 1 paid patient ahead | "You Are Next in Queue!" with the room |
| P-26 | H | Patient's token is called | "Your Turn Now!" Patients ahead = 0 |
| P-27 | H | Home screen widget | Shows the same token, ongoing token and state as the app |
| P-28 | H | Room changed by reception | New room shows in the card and later notifications |
| P-29 | E / WATCH | Token 4, serving 1, token 2 **unpaid**. Compare PATIENTS AHEAD right after a live update with the value after pull-to-refresh | Should be **2** both times (tokens 1 and 3). The live handler in the app works it out as "my token − current token", which would give 3 |
| P-30 | E | Patient with a booking **tomorrow** with a doctor whose session is live today | No ongoing token, no "SESSION LIVE", no arrival state from today |
| P-31 | E | Nurse presses **−** | Ongoing token goes back. No new "Your Turn" style notifications |
| P-32 | E | Patient's token has already passed (arrived late) | Patients ahead shows 0. Confirm the wording makes sense for a missed turn |
| P-33 | E | Session is ended while the patient is still waiting | Card moves to the patient's next booking, or "No upcoming appointments." |
| P-34 | E | Doctor sets a delay | "Clinic Status Update: Dr. X is now delayed 20 mins. Please plan accordingly." Back to On Time gives "Good news…" |
| P-35 | E | App in background or closed during queue changes | Push notifications still arrive. Opening the app shows the correct current state |
| P-36 | E | No internet, tap Check Status | "Unable to fetch live queue status." Last known values stay |
| P-37 | E | No appointment at all | "No upcoming appointments." with Book Now |
| P-38 | E / WATCH | Patient A requests queue status using Patient B's appointment ID (API) | Should be refused. Neither queue status route checks that the appointment belongs to the caller |
| P-39 | E | Patient calls the queue update route (API) | Refused (403) |

### 4.3 Cancel and reschedule

| ID | Type | Steps | Expected |
|---|---|---|---|
| P-40 | H | Cancel more than 60 minutes before the session | Cancelled. Bill closed or refunded. Patient disappears from nurse and doctor lists. People behind move up |
| P-41 | H | Reschedule to another session of the same doctor | "Booking Moved… token #N". New token in the new session. Old place is freed |
| P-42 | E | Cancel or reschedule within 60 minutes of the session | "Bookings can only be changed up to 60 minutes before the session. Please call the hospital." |
| P-43 | E | Cancel after being marked arrived | "You have already checked in. Please speak to the reception desk." |
| P-44 | E | Cancel a completed consultation | "This consultation is already completed." |
| P-45 | E | Reschedule into the same session | "Your booking is already in this session." |
| P-46 | E | Cancel another patient's booking (API) | "Not authorized" |

---

## 5. Reception / admin account

| ID | Type | Steps | Expected |
|---|---|---|---|
| R-01 | H | Allocate Room 1 + Nurse A to today's session | "Allocation successful". Doctor appears on Nurse A's screens straight away |
| R-02 | H | Change the nurse from A to B before the session | Doctor moves from A's screens to B's without either refreshing |
| R-03 | H | Change the nurse while the queue is **live** | Queue carries on at the same token under Nurse B. Nurse A can no longer control it |
| R-04 | H | Change the nurse of a **later** session today | Current nurse keeps the running queue |
| R-05 | H | Walk-in booking paid by cash | Token issued, patient is in the live queue immediately |
| R-06 | H | Walk-in booking by card | Token issued, shown as awaiting payment until the card is confirmed |
| R-07 | H | Mark an unpaid booking as paid (cash) | Patient joins the queue with their existing token |
| R-08 | H | Receptionist starts / moves / ends any doctor's queue | Allowed regardless of nurse allocation |
| R-09 | H | Cancel a booking | Removed from the queue. Refund handled (card refunded, cash marked for counter refund) |
| R-10 | E | Allocate a nurse already on another doctor at an overlapping time | 409 "Conflict: Nurse is already booked by Dr. … at this time." |
| R-11 | E | Allocate a room already in use at an overlapping time | 409 "Conflict: Room is already booked by …" |
| R-12 | E | Nurse tries to allocate a room or nurse | Refused |
| R-13 | E | Set a paid booking back to unpaid | "A paid booking cannot be set back to unpaid. Cancel it to refund the patient." |
| R-14 | E | Set status to Confirmed while unpaid | "Cannot set appointment status to Confirmed until payment is Paid." |
| R-15 | E | Walk-in with no name or phone, or an invalid phone | Clear validation message, nothing booked |
| R-16 | E | Walk-in into a full or ended session | Same messages as P-06 / P-08 |
| R-17 | E | Remove the nurse from a live session | Doctor leaves all nurse queues. Reception can still run it. Confirm this is intended |

---

## 6. End-to-end across all accounts

Run with nurse, doctor and patient screens open together.

| ID | Type | Scenario | Check on each account |
|---|---|---|---|
| X-01 | H | **Full normal day.** Reception allocates → nurse checks doctor in → start → **+** through every patient → end | Nurse: counter and serving panel correct at each step. Doctor: banner and badges follow. Patients: arrival, session started, 3-ahead, next, your-turn notifications in order. After end: nurse released, doctor "Session ended", patients moved on |
| X-02 | H | **Two sessions, two nurses.** Morning with Nurse A, afternoon with Nurse B | Morning ends → doctor moves to Nurse B. Afternoon starts on the afternoon's first paid token. Morning patients never appear in the afternoon list |
| X-03 | H | **Late payment.** Token 2 unpaid, session on token 1, patient pays in the app | Nurse list gains token 2 live. **+** goes to 2. Patients behind see one more ahead |
| X-04 | H | **Session overrun.** Session 1 runs past its end time into session 2's slot | Nurse A keeps the queue until they end it. Session 2's nurse only takes over after that |
| X-05 | E | **Doctor late.** Doctor sets delay → arrives after session start time | Nurse A alerted. Patients notified. Doctor stays on Nurse A's list. On check-in, delay resets to On Time |
| X-06 | E | **Cancel mid-queue.** Reception cancels the patient who is next | Nurse **+** skips them. Everyone behind moves up by one. Cancelled patient's card clears |
| X-07 | E | **Nurse swap mid-session** | See R-03. Patient and doctor screens show no interruption |
| X-08 | E | **Two staff on one queue.** Nurse and receptionist both press **+** at the same moment | Check for a skipped patient or double completion. Both screens end on the same token |
| X-09 | E | **Server restart during a live session** | All screens reconnect and show the same token as before. No session reset |
| X-10 | E | **Day rollover.** Leave a session running overnight | Next day: doctor not arrived, counter 0, no patient sees a live queue |
| X-11 | E | **Same nurse name twice.** Two nurse accounts with the same name | Both see the same doctors, because matching is by name. Confirm names are unique or accept this |

---

## 7. Security and access

| ID | Type | Steps | Expected |
|---|---|---|---|
| S-01 | E | Call any queue route without logging in | 401 |
| S-02 | E | Queue update with an unknown doctor ID | 404 "Doctor not found" |
| S-03 | E | Lab assistant calls queue update | 403 |
| S-04 | E | Nurse with no allocation calls queue update | 403 "This doctor is not allocated to you." |
| S-05 | E | Complete an appointment ID that belongs to a different doctor | Ignored, that appointment is unchanged |
| S-06 | E | Expired login token on the nurse screen | Sent back to login, no half-working screen |

See also WATCH items N-17, D-17, P-29 and P-38.

---

## 8. Test run results (17 Nov 2026, 00:50–02:00 Sri Lanka time)

**How it was run**

- Backend: `backend-qa` launch config on port 5002, against an in-memory MongoDB seeded with the *standard day* (Dr. Perera: morning session with Nimali in Room 1, afternoon session with Kamal in Room 2; Dr. Silva: one session with Kamal, limit 3; tokens 1–5 in the morning with token 2 unpaid, token 6 in the afternoon, one booking for tomorrow). The database was reset before each group of cases.
- Email and SMS were switched off for the run (`backend-qa` now points mail at a closed local port and marks SMS as not configured).
- **Server and live updates:** 121 checks run through the real API with Socket.IO listeners for nurse, receptionist, doctor and patient accounts.
- **Web portal:** nurse and receptionist screens driven in the browser (three tabs: Nimali, Kamal, receptionist).
- **Mobile apps:** the doctor and patient apps were checked through the endpoints and live events they use, plus code reading. Their screens were **not** run on a device or simulator.

**Totals:** API run 106 passed, 15 failed (all 15 are real defects, listed below). Web screen checks: 24 run, 20 passed, 4 found defects.

### 8.1 Defects found

| # | Severity | Cases | What happens | Where |
|---|---|---|---|---|
| 1 | High | N-17 | Any nurse can change **any** doctor's arrival, current token and session through the doctor status route. As Kamal, Perera's token was set to 99 and his session marked started. This bypasses the "not allocated to you" check on the queue route. | `PUT /api/admin/doctors/:id/status`, [adminRoutes.js:1234](backend/routes/adminRoutes.js:1234) |
| 2 | High | N-51 (screen), N-04 | The nurse queue, Patient Arrival and Today's Assignments list **all** of the doctor's patients for the day, not just the current session's. In the afternoon session, − stepped back to morning Patient 5, and + then marked Patient 5 **completed** and logged a consultation, although the morning session had already ended. The morning nurse also sees the afternoon patient. | [queue/page.tsx:614](frontend/src/app/admin/queue/page.tsx:614) (`getAdjacentPaidToken` uses every token today), `NurseTodayAssignments.tsx`, `patient-arrival/page.tsx` |
| 3 | High | P-38 | A patient can read another patient's queue status (doctor, token, room, people ahead) by passing that appointment's ID. | [queue.js:249](backend/routes/queue.js:249), [appointments.js:209](backend/routes/appointments.js:209) |
| 4 | Medium | D-17 | A doctor can move another doctor's queue (Dr. Silva set Dr. Perera's token to 50). | [queue.js:21](backend/routes/queue.js:21) |
| 5 | Medium | N-39 | Sending "complete" for a booking that reception has cancelled marks it **completed** and logs a consultation. | [queue.js:104](backend/routes/queue.js:104) |
| 6 | Medium | P-29 | Patient app live updates work out "patients ahead" as my token − current token, counting unpaid tokens. Token 4 with serving 1 and token 2 unpaid: server says 2, app shows 3 until the next full refresh. | [patient-dashboard/index.tsx:142](care101_app/app/patient-dashboard/index.tsx:142) and line 188 |
| 7 | Medium | N-74 | Receptionists never see doctor delay alerts. The nurse Doctor Arrival page redirects them to their own dashboard, and their Doctor Arrival page (`/admin/doctors/arrival`) shows no delay status and has no alert listener. | `frontend/src/app/admin/doctors/arrival/page.tsx` |
| 8 | Medium | (found while testing R-10) | Room Allocation opens on the **UTC** date. From midnight to 5:30 AM Sri Lanka time it shows yesterday, and every room looks free although sessions are running. The same UTC pattern sets default record dates on the nurse queue page. | [room-allocation/page.tsx:478](frontend/src/app/admin/room-allocation/page.tsx:478), [queue/page.tsx:61](frontend/src/app/admin/queue/page.tsx:61) |
| 9 | Low | N-35, N-41 | The server lets the queue move before the session is started (the web UI disables the buttons, so only direct API calls can do this). | [queue.js:91](backend/routes/queue.js:91) |
| 10 | Low | N-16, N-27, X-08, N-38 | Actions at the same moment are not safe: three check-ins together sent 3 "Doctor Arrived" notifications to each patient; two starts sent 2 "Session Started"; nurse and reception pressing + together logged 2 consultations for one patient (skews average duration); 5 simultaneous increments ended on 3 instead of 6. | queue update and doctor status routes |
| 11 | Low | N-40, S-02, D-15 | Bad input crashes with 500 instead of 400: token `"abc"`, malformed doctor ID, delay status with no status. A negative token (−5) is accepted and saved. | queue and doctor routes |
| 12 | Low | N-64 | Through the API, a nurse can mark another nurse's patients as arrived (the web screen hides them, so only direct calls can). | [adminRoutes.js:414](backend/routes/adminRoutes.js:414) |
| 13 | Cosmetic | — | The + and − queue buttons have no accessible label. The payment-method dialog stays open, empty, after "Cash payment recorded". The room label reads "Room Room 1". Patient Arrival rows are not sorted by token. | web portal |
| 14 | Info | X-11 | Nurses are matched to doctors by **name**, so two nurse accounts with the same name control the same doctors. Confirmed by code, not exercised. | [queue.js:38](backend/routes/queue.js:38) |

### 8.2 Passed

**API (106):** N-01, N-02, N-04, N-05, N-06, N-08, N-10, N-11, N-12, N-14, N-15, N-20, N-21, N-22, N-23, N-25, N-26, N-30, N-32, N-33, N-34, N-36, N-37, N-50, N-51, N-52, N-54, N-56, N-60, N-61, N-62, N-63, N-70, N-72, N-73, N-75, N-77; D-01, D-02, D-03, D-04, D-07, D-09, D-10, D-13, D-16, D-18; P-01 to P-09, P-20, P-22 to P-27, P-30 to P-34, P-37, P-39 to P-46; R-01 to R-17; X-03, X-06, X-07, X-10; S-01 to S-06.

**Web screens (20):** N-01, N-02, N-13, N-20, N-24, N-30, N-33 (token 2 appeared live), N-35 (buttons disabled), N-50, N-51 (doctor moved to Kamal live, Room 2), N-53, N-60, N-62, N-64, N-70 (popup with doctor, room, clinic time, status), N-73 (no popup for Kamal), R-02 (Nimali's queue emptied live), R-07, R-10 (booked nurses/rooms greyed out), X-09 (backend restart kept token 2), S-06 (expired login sent to login page).

Notes from passing cases:
- P-09: the unpaid hold was released by the background job within a minute; the released token is not reused.
- N-08: when a late doctor is not checked in, the doctor is placed on the **latest** open session's nurse (Kamal), not the morning nurse. This matches the code's rule; confirm it is what reception expects.
- D-13: unpaid patients are left out of the doctor's list altogether.

### 8.3 Fix status (17 Nov 2026)

Defects 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12 and 13 are fixed (7 and 14 are still open). After the fixes the same QA run gives 125 passed, 0 failed (4 extra checks added for defects 2 and 10), the backend unit tests give 66 passed (9 new route tests, Q-18 to Q-26), and the web screens were re-checked in the browser. The patient app and widget changes for defect 6 type-check but were not run on a device. The "payment dialog stays open" part of 13 was not a bug: the dialog already closes, and its close animation stalled only because the test tab was in the background.

### 8.4 Not run

- Doctor and patient mobile app screens on a device or simulator (D-05, D-06, D-11, D-12, D-14, P-27 widget visuals, P-35 push, P-36 offline).
- Card payments through Stripe (P-01 card path, P-10, P-11, R-06 card confirmation): the QA backend uses a dummy Stripe key.
- N-28 (network drop mid-click), N-76 (chime muted), N-27 and N-38 by double-clicking in the browser (covered at API level).
