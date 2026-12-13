/**
 * Webhook transport.
 *
 * Delivers batches over HTTP to the existing unified webhook server
 * (`POST /api/logs`). This is the low-latency path: the server can fan the
 * batch out to alerting, while R2 keeps the durable archive.
 */
import { LogTransportRefusal } from "./refusal.js";
export function createWebhookTransport(options) {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    return {
        name: "webhook",
        async send(batch) {
            if (batch.records.length === 0)
                return;
            if (typeof fetchImpl !== "function") {
                throw new Error("Webhook transport requires a fetch implementation");
            }
            const headers = {
                "Content-Type": "application/json",
                ...options.headers,
            };
            if (options.token)
                headers.Authorization = `Bearer ${options.token}`;
            const response = await fetchImpl(options.url, {
                method: "POST",
                headers,
                body: JSON.stringify(batch),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok) {
                // The status is kept, so the shipper can tell a refusal
                // that will not change from a moment of the receiver.
                throw new LogTransportRefusal(response.status, `Webhook transport failed with HTTP ${response.status}`);
            }
        },
    };
}
//# sourceMappingURL=webhook.js.map