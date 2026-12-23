import { setTimeout as delay } from 'node:timers/promises';

// The app stops waiting for an unlock after 10 seconds, so an older one must not open the door.
export const MAX_UNLOCK_AGE_MS = 15_000;

const CLAIM_RETRY_DELAY_MS = 2_000;
const MAX_CLAIM_RETRY_DELAY_MS = 30_000;

function isExpiredUnlock(job, serverTime) {
  return job.type === 'unlock_door' && serverTime - Date.parse(job.created_at) > MAX_UNLOCK_AGE_MS;
}

// Random microseconds keep two copies of the program from sharing a timestamp in practice.
function createClaimTimestamp(serverTime) {
  const microseconds = String(Math.floor(Math.random() * 1_000)).padStart(3, '0');

  return new Date(serverTime).toISOString().replace('Z', `${microseconds}Z`);
}

// The client reports status 0 when the connection drops. A 4xx other than a timeout or rate limit is a
// refusal that trying again would not change.
function isTemporaryFailure(status) {
  return !status || status >= 500 || status === 408 || status === 429;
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
  // cancelled never runs at all. While Supabase can't be reached this keeps trying, which also holds
  // back the jobs behind it, because none of them could be claimed either.
  async function claimJob(jobId) {
    const claimedAt = createClaimTimestamp(getServerTime());

    for (let attempt = 1; ; attempt += 1) {
      const claim = supabase
        .from('access_control_jobs')
        .update({ status: 'processing', updated_at: claimedAt })
        .eq('id', jobId);

      // A failed attempt may have claimed the job and only lost the reply, so a retry also accepts a
      // job carrying this claim's own timestamp. Another copy's claim carries a different one.
      const { data, error, status } = await (
        attempt === 1
          ? claim.eq('status', 'pending')
          : claim.or(
              `status.eq.pending,and(status.eq.processing,updated_at.eq."${claimedAt}")`
            )
      )
        .select('*')
        .maybeSingle();

      if (!error) {
        if (!data) {
          console.log(`[bridge] Skipped job ${jobId}: already handled or cancelled`);
        }

        return data;
      }

      console.error(`[bridge] Could not claim job ${jobId} (attempt ${attempt}):`, error.message);

      if (!isTemporaryFailure(status)) {
        return null;
      }

      await delay(Math.min(claimRetryDelayMs * 2 ** (attempt - 1), MAX_CLAIM_RETRY_DELAY_MS));
    }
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
