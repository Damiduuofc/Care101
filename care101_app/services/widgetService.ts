import { NativeModules, Platform, AppState } from 'react-native';
import { io, Socket } from 'socket.io-client';

const { QueueWidgetModule } = NativeModules;
// Android: AppWidget + foreground service. iOS: WidgetKit extension (ios/QueueWidget).
const WIDGET_SUPPORTED = Platform.OS === 'android' || Platform.OS === 'ios';

export interface WidgetData {
  state: 'queue' | 'upcoming' | 'completed' | 'empty';
  doctorId?: string | null;
  hospitalName?: string;
  doctorName?: string;
  room?: string;
  myToken?: number | string;
  ongoingToken?: number | string;
  peopleAhead?: number;
  awaitingPayment?: boolean;
  isArrived?: boolean;
  isDelayed?: boolean;
  delayMessage?: string;
  channelingStatus?: string;
  formattedDate?: string;
  channelingTime?: string;
  hasUpcoming?: boolean;
  nextDoctorName?: string;
  nextHospitalName?: string;
  nextRoom?: string;
  nextToken?: number | string;
  nextDate?: string;
  // Set by the server: true only when the booking shown is for today
  isToday?: boolean;
}

let widgetSocket: Socket | null = null;
let activeToken: string | null = null;
let activePatientId: string | null = null;
let lastWidgetPayload: WidgetData | null = null;
let appStateSubscription: any = null;
// Bumped on logout/clear so in-flight syncs started before it don't repopulate the widget
let sessionGeneration = 0;
// Monotonic request id so an older, slower response can't overwrite a newer one
let syncRequestSeq = 0;
let lastAppliedSyncSeq = 0;
const SYNC_TIMEOUT_MS = 8000;

// Live doctor events (arrival, delay, queue moves) are broadcast to every connected app.
// They only concern the patient when the widget is showing today's booking with that doctor;
// a booking for tomorrow with the same doctor must not react to today's session.
const isLiveForDoctor = (doctorId: any): boolean =>
  Boolean(
    lastWidgetPayload &&
      lastWidgetPayload.isToday === true &&
      lastWidgetPayload.doctorId &&
      doctorId &&
      String(lastWidgetPayload.doctorId) === String(doctorId)
  );

const formatDoctorName = (raw?: string | null): string => {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return 'Doctor';
  const withoutPrefix = trimmed.replace(/^dr\.?\s*/i, '').trim();
  if (!withoutPrefix || withoutPrefix.toLowerCase() === 'doctor') return 'Doctor';
  return `Dr. ${withoutPrefix}`;
};

export const WidgetService = {
  /**
   * Save auth and server details so Android native widget can self-refresh via background network calls.
   */
  setAuthContext: async (token: string, apiUrl: string, patientId: string) => {
    if (!WIDGET_SUPPORTED || !QueueWidgetModule) return;
    try {
      await QueueWidgetModule.setAuthContext(token, apiUrl, patientId);
    } catch (error) {
      console.warn('QueueWidgetModule.setAuthContext error:', error);
    }
  },

  /**
   * Trigger a native heads-up notification on the Android phone notification bar.
   */
  showLocalNotification: async (id: string, title: string, message: string) => {
    if (!WIDGET_SUPPORTED || !QueueWidgetModule || !message) return;
    try {
      await QueueWidgetModule.showLocalNotification(
        id || `${Date.now()}`,
        title || 'CareLink 101 Alert',
        message
      );
    } catch (error) {
      console.warn('QueueWidgetModule.showLocalNotification error:', error);
    }
  },

  /**
   * Directly push state data to the Android home screen widget.
   */
  updateWidgetData: async (data: WidgetData) => {
    if (!WIDGET_SUPPORTED || !QueueWidgetModule) return;
    try {
      const normalizedData: WidgetData = {
        ...data,
        ...(data.doctorName ? { doctorName: formatDoctorName(data.doctorName) } : {}),
        ...(data.nextDoctorName ? { nextDoctorName: formatDoctorName(data.nextDoctorName) } : {}),
      };
      lastWidgetPayload = normalizedData;
      if (normalizedData.doctorId && widgetSocket?.connected) {
        widgetSocket.emit('joinDoctorRoom', normalizedData.doctorId);
      }
      await QueueWidgetModule.updateWidgetData(JSON.stringify(normalizedData));
    } catch (error) {
      console.warn('QueueWidgetModule.updateWidgetData error:', error);
    }
  },

  /**
   * Start a persistent global Socket.IO connection + real-time sync loop dedicated to keeping
   * the Android Home Screen Widget and Phone Notification Bar updated in real-time.
   */
  startRealtimeSocket: (token: string, patientId: string) => {
    if (!WIDGET_SUPPORTED || !token || !patientId) return;

    const apiUrl = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:5002';
    WidgetService.setAuthContext(token, apiUrl, patientId);

    if (widgetSocket && activeToken === token && activePatientId === patientId) {
      if (!widgetSocket.connected) {
        widgetSocket.connect();
      }
      return;
    }

    WidgetService.stopRealtimeSocket();
    activeToken = token;
    activePatientId = patientId;

    let socketUrl = apiUrl;
    try {
      const urlObj = new URL(apiUrl);
      socketUrl = urlObj.origin;
    } catch (e) {
      console.warn('Invalid API URL for widget socket:', e);
    }

    widgetSocket = io(socketUrl, {
      auth: { token },
      extraHeaders: {
        'ngrok-skip-browser-warning': 'true',
        'Authorization': `Bearer ${token}`,
        'x-auth-token': token || ''
      },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 2000,
    });

    widgetSocket.on('connect_error', (err: any) => {
      // Server rejects the handshake when the token is missing/expired; let the HTTP sync
      // confirm with a 401 and clear the widget instead of reconnecting forever.
      if (String(err?.message || '').toLowerCase().includes('authentication')) {
        WidgetService.syncWithServer(token, patientId);
      }
    });

    widgetSocket.on('connect', () => {
      console.log('⚡ Widget Real-Time Socket.IO Connected');
      if (lastWidgetPayload?.doctorId) {
        widgetSocket?.emit('joinDoctorRoom', lastWidgetPayload.doctorId);
      }
      WidgetService.syncWithServer(token, patientId);
    });

    // 1. Instant optimistic update + server sync on doctor status change (Arrival / Delay / Session Start)
    widgetSocket.on('doctorStatusUpdated', async (updatedDoc: any) => {
      if (lastWidgetPayload && updatedDoc) {
        const isOurDoc = isLiveForDoctor(updatedDoc._id);

        if (isOurDoc) {
          const currentServing = updatedDoc.currentQueueNumber ?? lastWidgetPayload.ongoingToken ?? 0;
          // Keep the server's paid-only count; the sync below brings the new one
          // (my token - current token would also count unpaid tokens)
          const peopleAhead = Number(lastWidgetPayload.peopleAhead ?? 0);
          const isArrived =
            updatedDoc.isArrived !== undefined
              ? !!updatedDoc.isArrived
              : !!lastWidgetPayload.isArrived;
          const channelingStatus = String(
            updatedDoc.channelingStatus || lastWidgetPayload.channelingStatus || 'On Time'
          );
          const isDelayed = channelingStatus.toLowerCase() !== 'on time' && !isArrived;
          const room = updatedDoc.allocatedRoom || lastWidgetPayload.room || 'Room TBA';

          // Unpaid bookings have no token, so they never move into the live queue view
          if (updatedDoc.sessionStarted && !updatedDoc.sessionEndedToday && !lastWidgetPayload.awaitingPayment) {
            await WidgetService.updateWidgetData({
              ...lastWidgetPayload,
              state: 'queue',
              ongoingToken: currentServing,
              peopleAhead,
              isArrived: true,
              isDelayed: channelingStatus.toLowerCase() !== 'on time',
              channelingStatus,
              delayMessage:
                channelingStatus.toLowerCase() !== 'on time'
                  ? `Delayed: ${channelingStatus}`
                  : 'Session in progress',
              room,
            });
          } else if (!updatedDoc.sessionEndedToday) {
            await WidgetService.updateWidgetData({
              ...lastWidgetPayload,
              state: 'upcoming',
              isArrived,
              isDelayed,
              channelingStatus,
              delayMessage: isArrived
                ? `Doctor Arrived • Ready in ${room}`
                : isDelayed
                  ? `Doctor Delayed: ${channelingStatus}`
                  : 'Doctor On Time',
              room,
            });
          }
        }
      }
      await WidgetService.syncWithServer(token, patientId);
    });

    // 2. Instant Doctor Arrival Alert -> Update Widget + Pop Phone Notification Bar
    widgetSocket.on('doctorArrivalAlert', async (payload: any) => {
      if (payload && lastWidgetPayload) {
        const isOurDoc = isLiveForDoctor(payload.doctorId);

        if (isOurDoc) {
          const room = payload.allocatedRoom || lastWidgetPayload.room || 'Room TBA';
          const isArrived = !!payload.isArrived;
          await WidgetService.updateWidgetData({
            ...lastWidgetPayload,
            isArrived,
            isDelayed: isArrived ? false : lastWidgetPayload.isDelayed,
            room,
            delayMessage: isArrived
              ? `Doctor Arrived • Ready in ${room}`
              : lastWidgetPayload.delayMessage,
          });

          if (isArrived) {
            const docLabel = formatDoctorName(payload.doctorName || lastWidgetPayload.doctorName);
            await WidgetService.showLocalNotification(
              `arrival_${payload.doctorId}_${new Date().toDateString()}`,
              'Doctor Arrived at Clinic',
              lastWidgetPayload.awaitingPayment
                ? `${docLabel} has arrived at ${room}. Please pay the fee to get your queue token.`
                : `${docLabel} has arrived at ${room}. Your Token is #${lastWidgetPayload.myToken || '--'}.`
            );
          }
        }
      }
      await WidgetService.syncWithServer(token, patientId);
    });

    // 3. Instant Queue Token Update
    widgetSocket.on('queueUpdated', async (payload: any) => {
      if (lastWidgetPayload && payload && payload.currentToken !== undefined) {
        const isOurDoc = isLiveForDoctor(payload.doctorId);

        if (isOurDoc && !lastWidgetPayload.awaitingPayment) {
          const myTokenNum = Number(lastWidgetPayload.myToken) || 0;
          // The doctor-room event for this patient's own token carries the server's paid-only
          // count; otherwise keep the last one until the sync below brings the new one
          const ownEvent = payload.patientQueueNumber !== undefined && Number(payload.patientQueueNumber) === myTokenNum;
          const peopleAhead = Number(ownEvent ? payload.peopleAhead : lastWidgetPayload.peopleAhead ?? 0);
          // Only a running session means "queue"; otherwise keep the current state so the
          // widget (and the alerts based on it) do not flip back and forth before the sync below
          const state = payload.sessionEndedToday
            ? 'completed'
            : payload.sessionStarted === false
              ? lastWidgetPayload.state
              : 'queue';
          await WidgetService.updateWidgetData({
            ...lastWidgetPayload,
            state,
            ongoingToken: payload.currentToken,
            peopleAhead,
            isArrived: payload.isArrived ?? lastWidgetPayload.isArrived,
            room: payload.allocatedRoom || lastWidgetPayload.room,
          });
        }
      }
      await WidgetService.syncWithServer(token, patientId);
    });

    // 4. Instant Doctor Delay Alert -> Update Widget + Pop Phone Notification Bar
    widgetSocket.on('doctorDelayAlert', async (payload: any) => {
      if (payload && lastWidgetPayload) {
        const isOurDoc = isLiveForDoctor(payload.doctorId);

        if (isOurDoc) {
          const status = String(payload.channelingStatus || payload.status || 'Delayed');
          const isDelayed = status.toLowerCase() !== 'on time';
          const room = payload.allocatedRoom || lastWidgetPayload.room || 'Room TBA';

          await WidgetService.updateWidgetData({
            ...lastWidgetPayload,
            isDelayed: isDelayed && !lastWidgetPayload.isArrived,
            channelingStatus: status,
            room,
            delayMessage: isDelayed ? `Doctor Delayed: ${status}` : 'Doctor On Time',
          });

          const docLabel = formatDoctorName(payload.doctorName || lastWidgetPayload.doctorName);
          await WidgetService.showLocalNotification(
            `delay_${payload.doctorId}_${status}`,
            isDelayed ? 'Doctor Delay Notice' : 'Doctor Back On Schedule',
            isDelayed
              ? `${docLabel} is ${status} (${room}).`
              : `Good news! ${docLabel} is now on schedule.`
          );
        }
      }
      await WidgetService.syncWithServer(token, patientId);
    });

    // 5. Instant Direct Notification Event -> Pop on Phone Notification Bar
    widgetSocket.on('newNotification', async (notif: any) => {
      if (notif && String(notif.userId) === String(patientId)) {
        const title =
          notif.title ||
          (notif.type === 'arrival'
            ? 'Doctor Arrived'
            : notif.type === 'doctor_status'
              ? 'Clinic Status Update'
              : notif.type === 'reminder'
                ? 'Live Queue Alert'
                : 'CareLink 101 Alert');
        await WidgetService.showLocalNotification(
          notif._id || `${Date.now()}`,
          title,
          notif.message || ''
        );
        await WidgetService.syncWithServer(token, patientId);
      }
    });

    widgetSocket.on('appointmentUpdated', () => {
      WidgetService.syncWithServer(token, patientId);
    });

    // Re-verify state when app transitions between background and foreground (Android Foreground Service keeps Socket.IO active)
    if (appStateSubscription) {
      appStateSubscription.remove();
    }
    appStateSubscription = AppState.addEventListener('change', (nextState) => {
      if ((nextState === 'active' || nextState === 'background') && activeToken && activePatientId) {
        WidgetService.setAuthContext(
          activeToken,
          process.env.EXPO_PUBLIC_API_URL || 'http://localhost:5002',
          activePatientId
        );
      }
    });
  },

  stopRealtimeSocket: () => {
    if (widgetSocket) {
      widgetSocket.disconnect();
      widgetSocket = null;
    }
    if (appStateSubscription) {
      appStateSubscription.remove();
      appStateSubscription = null;
    }
    activeToken = null;
    activePatientId = null;
    lastWidgetPayload = null;
  },

  /**
   * Fetch latest widget data from backend and update the widget.
   */
  syncWithServer: async (token: string, patientId: string) => {
    if (!WIDGET_SUPPORTED || !token || !patientId) return;

    const apiUrl = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:5002';
    const generation = sessionGeneration;
    const requestSeq = ++syncRequestSeq;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS);
    try {
      // 1. Ensure widget has auth credentials for independent background refresh
      if (QueueWidgetModule) {
        await QueueWidgetModule.setAuthContext(token, apiUrl, patientId);
      }

      // 2. Fetch widget status payload
      const cleanUrl = apiUrl.endsWith('/') ? apiUrl.slice(0, -1) : apiUrl;
      const res = await fetch(`${cleanUrl}/appointments/widget-status`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true',
        },
        signal: controller.signal,
      });

      // Logged out meanwhile, or a newer sync already landed: drop this response
      if (generation !== sessionGeneration || requestSeq < lastAppliedSyncSeq) return;

      if (res.status === 401) {
        // Token expired/invalid: stale data can never refresh, so reset to the empty widget
        console.warn('Widget sync: token rejected (401), clearing widget');
        await WidgetService.clearWidget();
        return;
      }

      if (res.ok) {
        const rawPayload = (await res.json().catch(() => null)) as WidgetData | null;
        if (generation !== sessionGeneration || requestSeq < lastAppliedSyncSeq) return;
        if (!rawPayload || typeof rawPayload !== 'object' || !rawPayload.state) {
          console.warn('Widget sync: unexpected payload shape', rawPayload);
          return;
        }
        lastAppliedSyncSeq = requestSeq;
        const payload: WidgetData = {
          ...rawPayload,
          ...(rawPayload.doctorName ? { doctorName: formatDoctorName(rawPayload.doctorName) } : {}),
          ...(rawPayload.nextDoctorName ? { nextDoctorName: formatDoctorName(rawPayload.nextDoctorName) } : {}),
        };
        lastWidgetPayload = payload;
        if (payload.doctorId && widgetSocket?.connected) {
          widgetSocket.emit('joinDoctorRoom', payload.doctorId);
        }
        if (QueueWidgetModule) {
          await QueueWidgetModule.updateWidgetData(JSON.stringify(payload));
        }
      } else {
        console.warn('Widget sync error: HTTP', res.status);
      }
    } catch (error) {
      // Network failure/timeout: keep the last known widget state
      console.warn('Failed to sync Android widget with server:', error);
    } finally {
      clearTimeout(timeoutId);
    }
  },

  /**
   * Reset widget to the empty state (app logo on white background).
   */
  clearWidget: async () => {
    sessionGeneration++;
    WidgetService.stopRealtimeSocket();
    if (!WIDGET_SUPPORTED || !QueueWidgetModule) return;
    try {
      await QueueWidgetModule.clearWidgetData();
    } catch (error) {
      console.warn('QueueWidgetModule.clearWidgetData error:', error);
    }
  },
};
