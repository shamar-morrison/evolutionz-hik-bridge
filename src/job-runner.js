import { setTimeout as delay } from 'node:timers/promises';

// The app stops waiting for an unlock after 10 seconds, so an older one must not open the door.
export const MAX_UNLOCK_AGE_MS = 15_000;

const CLAIM_ATTEMPTS = 5;
const CLAIM_RETRY_DELAY_MS = 2_000;

function isExpiredUnlock(job, serverTime) {
  return job.type === 'unlock_door' && serverTime - Date.parse(job.created_at) > MAX_UNLOCK_AGE_MS;
}

export function createJobRunner({
  supabase,
  processJob,
  getServerTime,
  claimRetryDelayMs = CLAIM_RETRY_DELAY_MS,
}) {
  async function updateJob(jobId, values) {
    const { error } = await supabase
      .from('access_control_jobs')
      .update({ ...values, updated_at: new Date(getServerTime()).toISOString() })
      .eq('id', jobId);

    if (error) {
      console.error(`[bridge] Could not save the result of job ${jobId}:`, error.message);
    }
  }

  // Only one caller can move a job out of "pending", so a job never runs twice, and one the app has
  // cancelled never runs at all.
  async function claimJob(jobId) {
    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
      const { data, error } = await supabase
        .from('access_control_jobs')
        .update({ status: 'processing', updated_at: new Date(getServerTime()).toISOString() })
        .eq('id', jobId)
        .eq('status', 'pending')
        .select('*')
        .maybeSingle();

      if (!error) {
        if (!data) {
          console.log(`[bridge] Skipped job ${jobId}: already handled or cancelled`);
        }

        return data;
      }

      console.error(`[bridge] Could not claim job ${jobId} (attempt ${attempt}):`, error.message);

      if (attempt < CLAIM_ATTEMPTS) {
        await delay(claimRetryDelayMs);
      }
    }

    return null;
  }

  return async function runJob({ id }) {
    const job = await claimJob(id);

    if (!job) {
      return;
    }

    if (isExpiredUnlock(job, getServerTime())) {
      console.log(`[bridge] Skipped job ${job.id}: unlock request is too old`);
      await updateJob(job.id, { status: 'failed', error: 'Unlock request expired before it ran.' });
      return;
    }

    try {
      const { result } = await processJob(job);

      await updateJob(job.id, { status: 'done', result });
      console.log(`[bridge] ✓ Job ${job.id} (${job.type}) completed`);
    } catch (err) {
      console.error(`[bridge] ✗ Job ${job.id} (${job.type}) failed:`, err.message);
      await updateJob(job.id, { status: 'failed', error: err.message });
    }
  };
}
