// The laptop's clock can be wrong, so job ages are measured with the time Supabase sends back in
// the Date header of every response.
export function createServerClock({ fetch: baseFetch = globalThis.fetch, now = Date.now } = {}) {
  let offsetMs = 0;

  return {
    async fetch(...args) {
      const response = await baseFetch(...args);
      const serverTime = Date.parse(response.headers.get('date') ?? '');

      if (Number.isFinite(serverTime)) {
        offsetMs = serverTime - now();
      }

      return response;
    },
    now: () => now() + offsetMs,
  };
}
