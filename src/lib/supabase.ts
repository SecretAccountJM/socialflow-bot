import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  Account,
  BotSettings,
  CheckStatus,
  DiscoveredVideo,
  Platform,
  ServiceState,
  ServiceType,
  Video,
} from '../types.js';

export function createSupabaseAdmin(): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable.');
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

export async function loadBotSettings(db: SupabaseClient): Promise<BotSettings> {
  const { data, error } = await db
    .from('bot_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  return (
    data ?? {
      id: 1,
      auto_check_enabled: true,
      max_items_per_run: 30,
      default_cooldown_minutes: 60,
      followers_cooldown_hours: 24,
    }
  );
}

export async function loadAccounts(db: SupabaseClient): Promise<Account[]> {
  const { data, error } = await db
    .from('accounts')
    .select('*')
    .order('platform', { ascending: true })
    .order('sort_order', { ascending: true });

  if (error) throw error;
  return (data ?? []) as Account[];
}

export async function loadVideos(db: SupabaseClient): Promise<Video[]> {
  const { data, error } = await db
    .from('videos')
    .select('*')
    .order('created_at', { ascending: true });

  if (error) throw error;
  return (data ?? []) as Video[];
}

export async function loadServiceStates(db: SupabaseClient): Promise<ServiceState[]> {
  const { data, error } = await db.from('service_states').select('*');
  if (error) throw error;
  return (data ?? []) as ServiceState[];
}

export async function saveDiscoveredVideos(
  db: SupabaseClient,
  account: Account,
  newVideos: DiscoveredVideo[]
): Promise<Video[]> {
  if (newVideos.length === 0) return [];

  const rows = newVideos.map((v) => ({
    account_id: account.id,
    platform: account.platform,
    url: v.url,
    title: v.title,
    source: 'auto_discovered' as const,
    enabled: true,
  }));

  const { data, error } = await db
    .from('videos')
    .upsert(rows, { onConflict: 'url', ignoreDuplicates: true })
    .select('*');

  if (error) throw error;
  return (data ?? []) as Video[];
}

export async function recordCheckOutcome(
  db: SupabaseClient,
  params: {
    accountId: string;
    videoId: string | null;
    platform: Platform;
    serviceType: ServiceType;
    status: CheckStatus;
    checkedAt: string;
    cooldownUntil: string | null;
    message: string;
  }
): Promise<void> {
  // Update or insert service_states (partial unique indexes require manual lookup or RPC;
  // doing lookup + update/insert keeps schema clean and portable)
  let query = db
    .from('service_states')
    .select('id')
    .eq('account_id', params.accountId)
    .eq('service_type', params.serviceType);

  query = params.videoId ? query.eq('video_id', params.videoId) : query.is('video_id', null);

  const { data: existing, error: selectErr } = await query.maybeSingle();
  if (selectErr) throw selectErr;

  const payload = {
    account_id: params.accountId,
    video_id: params.videoId,
    platform: params.platform,
    service_type: params.serviceType,
    status: params.status,
    last_checked_at: params.checkedAt,
    cooldown_until: params.cooldownUntil,
    last_message: params.message,
    updated_at: params.checkedAt,
  };

  if (existing?.id) {
    const { error } = await db.from('service_states').update(payload).eq('id', existing.id);
    if (error) throw error;
  } else {
    const { error } = await db.from('service_states').insert(payload);
    if (error) throw error;
  }

  // Update video.last_checked_at so round-robin moves to the next video
  if (params.videoId) {
    const { error: videoErr } = await db
      .from('videos')
      .update({ last_checked_at: params.checkedAt })
      .eq('id', params.videoId);
    if (videoErr) throw videoErr;
  }

  // Write audit log
  const { error: logErr } = await db.from('check_logs').insert({
    account_id: params.accountId,
    video_id: params.videoId,
    platform: params.platform,
    service_type: params.serviceType,
    status: params.status,
    details: params.message,
    checked_at: params.checkedAt,
  });
  if (logErr) throw logErr;
}
