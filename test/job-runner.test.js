import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { createJobRunner, MAX_UNLOCK_AGE_MS } from '../src/job-runner.js';
import { createServerClock } from '../src/server-clock.js';

const SERVER_TIME = Date.parse('2026-12-23T05:00:00Z');
const LAPTOP_TIME = SERVER_TIME - 75_000;

// Uses the real Supabase client against a small fake of its REST API, so the filters are checked too.
function setUp(rows, { failedClaims = 0, failedClaimStatus = 503, lostReplies = 0, replyDelayMs = 0, beforeRetry } = {}) {
  let laptopTime = LAPTOP_TIME;
  let claimAttempts = 0;
  const ran = [];
  const jobs = new Map(rows.map((row) => [row.id, { payload: {}, ...row }]));
  const clock = createServerClock({
    now: () => laptopTime,
    fetch: async (input, init) => {
      const url = new URL(input);
      const values = JSON.parse(init.body);
      const job = jobs.get(url.searchParams.get('id').replace('eq.', ''));
      const wantedStatus = url.searchParams.get('status')?.replace('eq.', '');
      const ownClaim = url.searchParams.get('or')?.match(/updated_at\.eq\."([^"]+)"/)?.[1];
      const headers = { 'content-type': 'application/json', date: new Date(SERVER_TIME).toUTCString() };

      laptopTime += replyDelayMs;

      if (values.status === 'processing' && (claimAttempts += 1) <= failedClaims) {
        if (failedClaimStatus === 'dropped') {
          throw new TypeError('fetch failed');
        }

        return new Response(JSON.stringify({ message: 'unavailable' }), {
          status: failedClaimStatus,
          headers,
        });
      }

      const matches =
        job &&
        (ownClaim
          ? job.status === 'pending' ||
            (job.status === 'processing' && job.updated_at === ownClaim)
          : !wantedStatus || job.status === wantedStatus);

      if (matches) {
        Object.assign(job, values);
      }

      if (values.status === 'processing' && claimAttempts <= lostReplies) {
        beforeRetry?.(job);
        return new Response(JSON.stringify({ message: 'reply lost' }), { status: 503, headers });
      }

      return new Response(JSON.stringify(matches ? [job] : []), { status: 200, headers });
    },
  });
  const supabase = createClient('http://localhost', 'test-key', {
    auth: { persistSession: false },
    global: { fetch: clock.fetch },
  });
  const runJob = createJobRunner({
    supabase,
    claimRetryDelayMs: 1,
    getServerTime: clock.now,
    processJob: async (job) => {
      ran.push(job.id);

      if (job.payload.fail) {
        throw new Error('device offline');
      }

      return { result: { ok: true } };
    },
  });

  return { jobs, ran, runJob };
}

const createdAgo = (ms) => new Date(SERVER_TIME - ms).toISOString();

test('runs a pending job and saves its result', async () => {
  const { jobs, ran, runJob } = setUp([
    { id: 'a', type: 'unlock_door', status: 'pending', created_at: createdAgo(1_000) },
  ]);

  await runJob({ id: 'a' });

  assert.deepEqual(ran, ['a']);
  assert.equal(jobs.get('a').status, 'done');
  assert.deepEqual(jobs.get('a').result, { ok: true });
});

test('runs a job once when two copies of the program receive it', async () => {
  const { ran, runJob } = setUp([
    { id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(1_000) },
  ]);

  await Promise.all([runJob({ id: 'a' }), runJob({ id: 'a' })]);

  assert.deepEqual(ran, ['a']);
});

test('does not run a job the app has cancelled', async () => {
  const { jobs, ran, runJob } = setUp([
    { id: 'a', type: 'unlock_door', status: 'failed', created_at: createdAgo(1_000) },
  ]);

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
  assert.equal(jobs.get('a').status, 'failed');
});

test('refuses an old unlock even though the laptop clock is slow', async () => {
  const { jobs, ran, runJob } = setUp([
    { id: 'a', type: 'unlock_door', status: 'pending', created_at: createdAgo(MAX_UNLOCK_AGE_MS + 1_000) },
  ]);

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
  assert.equal(jobs.get('a').status, 'failed');
  assert.match(jobs.get('a').error, /expired/);
});

test('still runs an old membership job, such as one created while the laptop was off', async () => {
  const { jobs, ran, runJob } = setUp([
    { id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(8 * 60 * 60 * 1_000) },
  ]);

  await runJob({ id: 'a' });

  assert.deepEqual(ran, ['a']);
  assert.equal(jobs.get('a').status, 'done');
});

test('saves the reason when the device fails', async () => {
  const { jobs, runJob } = setUp([
    { id: 'a', type: 'add_card', status: 'pending', payload: { fail: true }, created_at: createdAgo(0) },
  ]);

  await runJob({ id: 'a' });

  assert.equal(jobs.get('a').status, 'failed');
  assert.equal(jobs.get('a').error, 'device offline');
});

for (const failedClaimStatus of ['dropped', 522]) {
  test(`keeps trying to claim a job through an outage (${failedClaimStatus})`, async () => {
    const { jobs, ran, runJob } = setUp(
      [{ id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(0) }],
      { failedClaims: 7, failedClaimStatus }
    );

    await runJob({ id: 'a' });

    assert.deepEqual(ran, ['a']);
    assert.equal(jobs.get('a').status, 'done');
  });
}

test('does not open the door when Supabase comes back long after an unlock request', async () => {
  const { jobs, ran, runJob } = setUp(
    [{ id: 'a', type: 'unlock_door', status: 'pending', created_at: createdAgo(60_000) }],
    { failedClaims: 7, failedClaimStatus: 'dropped' }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
  assert.match(jobs.get('a').error, /expired/);
});

test('stops trying and leaves the job pending when Supabase refuses the claim', async () => {
  const { jobs, ran, runJob } = setUp(
    [{ id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(0) }],
    { failedClaims: Infinity, failedClaimStatus: 401 }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
  assert.equal(jobs.get('a').status, 'pending');
});

test('runs a job once when it was claimed but the reply was lost', async () => {
  const { jobs, ran, runJob } = setUp(
    [{ id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(0) }],
    { lostReplies: 2 }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, ['a']);
  assert.equal(jobs.get('a').status, 'done');
});

test('leaves a job alone on a retry when another copy of the program has claimed it', async () => {
  const { ran, runJob } = setUp(
    [{ id: 'a', type: 'add_card', status: 'pending', created_at: createdAgo(0) }],
    {
      lostReplies: 1,
      beforeRetry: (job) => {
        job.updated_at = '2026-12-23T04:59:59.000000Z';
      },
    }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
});

test('refuses an unlock that expired while a slow reply was on its way', async () => {
  const { jobs, ran, runJob } = setUp(
    [{ id: 'a', type: 'unlock_door', status: 'pending', created_at: createdAgo(14_000) }],
    { replyDelayMs: 2_000 }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, []);
  assert.match(jobs.get('a').error, /expired/);
});

test('still runs a fresh unlock on a slow connection', async () => {
  const { ran, runJob } = setUp(
    [{ id: 'a', type: 'unlock_door', status: 'pending', created_at: createdAgo(3_000) }],
    { replyDelayMs: 5_000 }
  );

  await runJob({ id: 'a' });

  assert.deepEqual(ran, ['a']);
});
