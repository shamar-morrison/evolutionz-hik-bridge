import { createClient } from '@supabase/supabase-js';
import { createServerClock } from './server-clock.js';

const serverClock = createServerClock();

let supabase = null;

export const getServerTime = serverClock.now;

function getRequiredEnv(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

export function getSupabaseClient() {
  if (supabase) {
    return supabase;
  }

  supabase = createClient(
    getRequiredEnv('SUPABASE_URL'),
    getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
    { global: { fetch: serverClock.fetch } }
  );

  return supabase;
}
