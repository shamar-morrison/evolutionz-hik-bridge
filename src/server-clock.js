// The Date header only has whole seconds, so the real time can be almost a second later.
const DATE_HEADER_PRECISION_MS = 1_000;

// The laptop's clock can be wrong, so job ages are measured with the time Supabase sends back in
// the Date header of every response. The estimate is never behind the real time, even when a reply
// is slow to arrive, so an expired unlock can't look fresh.
export function createServerClock({ fetch: baseFetch = globalThis.fetch, now = Date.now } = {}) {
  let offsetMs = 0;

  return {
    async fetch(...args) {
      const sentAt = now();
      const response = await baseFetch(...args);
      const receivedAt = now();
      const serverTime = Date.parse(response.headers.get('date') ?? '');

      if (Number.isFinite(serverTime)) {
        const elapsedMs = Math.max(0, receivedAt - sentAt);

        offsetMs = serverTime + DATE_HEADER_PRECISION_MS + elapsedMs - receivedAt;
      }

      return response;
    },
    now: () => now() + offsetMs,
  };
}
