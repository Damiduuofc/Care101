import type { useStripe } from '@stripe/stripe-react-native';

const API_URL = process.env.EXPO_PUBLIC_API_URL;
const REQUEST_TIMEOUT_MS = 15000;
const CONFIRM_RETRY_DELAYS_MS = [0, 400, 900, 1800, 3000];

type StripeSheet = Pick<ReturnType<typeof useStripe>, 'initPaymentSheet' | 'presentPaymentSheet'>;

export interface PreloadedPaymentIntent {
    clientSecret?: string | null;
    paymentIntentId?: string | null;
    alreadyPaid?: boolean;
    queueNumber?: number | null;
}

export type BillPaymentResult =
    | { status: 'paid'; queueNumber: number | null }
    // Card was charged but the server couldn't record it yet; the server recovers it automatically
    | { status: 'unconfirmed'; message: string }
    | { status: 'canceled' }
    | { status: 'failed'; message: string };

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const apiHeaders = (token: string, json = true): Record<string, string> => ({
    'Authorization': `Bearer ${token}`,
    'ngrok-skip-browser-warning': 'true',
    ...(json ? { 'Content-Type': 'application/json' } : {})
});

const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } catch (err: any) {
        if (err?.name === 'AbortError') {
            throw new Error('Request timed out. Please check your connection and try again.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
};

// Ensures proxy/ngrok HTML pages or empty bodies are never mistaken for a valid JSON API response.
const parseJsonBody = async (res: Response): Promise<{ valid: boolean; data: any }> => {
    const text = await res.text().catch(() => '');
    if (!text) return { valid: false, data: {} };
    try {
        return { valid: true, data: JSON.parse(text) };
    } catch {
        return { valid: false, data: {} };
    }
};

const fetchIntentForBill = async (token: string, billId: string) => {
    let lastError = 'Could not start the payment. Please try again.';
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await wait(400);
        try {
            const res = await fetchWithTimeout(`${API_URL}/payments/create-intent`, {
                method: 'POST',
                headers: apiHeaders(token),
                body: JSON.stringify({ billId })
            });
            const { valid, data } = await parseJsonBody(res);
            if (!valid) {
                lastError = 'Server returned an invalid response. Please try again.';
                continue;
            }
            if (!res.ok) {
                lastError = data.msg || lastError;
                if (res.status < 500) return { ok: false as const, message: lastError };
                continue;
            }
            return { ok: true as const, data };
        } catch (err: any) {
            lastError = err?.message || lastError;
        }
    }
    return { ok: false as const, message: lastError };
};

// Tells the server the bill was paid. It verifies the payment with Stripe and is safe to repeat,
// so we retry quickly through brief network drops or 202 processing states.
const confirmBillPayment = async (token: string, billId: string, paymentIntentId?: string | null) => {
    let lastMessage = 'Could not reach the server.';
    let cancelledOnServer = false;

    for (let attempt = 0; attempt < CONFIRM_RETRY_DELAYS_MS.length; attempt++) {
        const delay = CONFIRM_RETRY_DELAYS_MS[attempt];
        if (delay > 0) await wait(delay);

        try {
            const res = await fetchWithTimeout(`${API_URL}/payments/pay-bill/${billId}`, {
                method: 'PUT',
                headers: apiHeaders(token),
                body: JSON.stringify({ paymentIntentId })
            });
            const { valid, data } = await parseJsonBody(res);
            if (!valid) {
                lastMessage = 'Server returned an invalid response.';
                continue;
            }
            if (res.ok && res.status !== 202) {
                return { ok: true as const, queueNumber: data.queueNumber ?? null };
            }
            lastMessage = data.msg || `Server responded with ${res.status}`;
            if (res.status === 409) {
                cancelledOnServer = true;
                break;
            }
            // 202 = still processing, 5xx = server hiccup: worth retrying. Other 4xx won't change.
            if (res.status !== 202 && res.status < 500) break;
        } catch (err: any) {
            lastMessage = err?.message || lastMessage;
        }
    }

    return { ok: false as const, cancelledOnServer, message: lastMessage };
};

// Runs the full Stripe payment for one bill: reuse a preloaded intent or fetch one, show the sheet, confirm with the server.
export const payBill = async (
    token: string,
    billId: string,
    stripe: StripeSheet,
    preloaded?: PreloadedPaymentIntent | null
): Promise<BillPaymentResult> => {
    try {
        let intentData = preloaded && (preloaded.clientSecret || preloaded.alreadyPaid) ? preloaded : null;

        if (!intentData) {
            const fetched = await fetchIntentForBill(token, billId);
            if (!fetched.ok) {
                return { status: 'failed', message: fetched.message };
            }
            intentData = fetched.data;
        }

        // A previous attempt was charged but not recorded; the server has now recorded it
        if (intentData?.alreadyPaid) {
            return { status: 'paid', queueNumber: intentData.queueNumber ?? null };
        }
        if (!intentData?.clientSecret) {
            return { status: 'failed', message: 'Could not initialize payment session. Please try again.' };
        }

        const { error: initError } = await stripe.initPaymentSheet({
            paymentIntentClientSecret: intentData.clientSecret,
            merchantDisplayName: 'Care101 Hospital',
            returnURL: 'carelink://stripe-redirect',
            defaultBillingDetails: { address: { country: 'LK' } }
        });
        if (initError) {
            return { status: 'failed', message: initError.message };
        }

        const { error: paymentError } = await stripe.presentPaymentSheet();
        if (paymentError) {
            if (paymentError.code === 'Canceled') return { status: 'canceled' };
            return { status: 'failed', message: paymentError.message };
        }

        const confirmed = await confirmBillPayment(token, billId, intentData.paymentIntentId);
        if (confirmed.ok) {
            return { status: 'paid', queueNumber: confirmed.queueNumber };
        }
        if (confirmed.cancelledOnServer) {
            return { status: 'failed', message: confirmed.message };
        }
        return {
            status: 'unconfirmed',
            message: 'Your payment was received, but we could not confirm it yet. It will be updated automatically within a few minutes — please do not pay again.'
        };
    } catch (err: any) {
        return { status: 'failed', message: err?.message || 'Payment system offline. Please try again.' };
    }
};

// Gives an RN <Modal> time to finish closing; presenting the Stripe sheet while it animates out can silently fail on iOS.
export const waitForModalDismiss = () => wait(450);
