import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { likesService, nextFreeTask, nextLikesVideo, pending, pendingNotified, runService } from './lib/zefame.js';
import 'dotenv/config';
import { computeCooldownUntil } from './lib/cooldown.js';
import { discoverVideosForAccount, filterNewVideos } from './lib/discovery.js';
import { runMonitorBatch } from './lib/monitor.js';
import { planRotationTasks } from './lib/rotation.js';
import {
  createSupabaseAdmin,
  loadAccounts,
  loadBotSettings,
  loadServiceStates,
  loadVideos,
  recordCheckOutcome,
  saveDiscoveredVideos,
} from './lib/supabase.js';
import { notifyOnce } from './lib/telegram.js';
import { classifyFailure, failureLabel, logEvent, safeText } from './lib/diagnostics.js';
import { resolveServiceMonitorUrl, type CheckResult } from './types.js';

const runId = randomUUID();

function holdKey(accountId: string, videoId: string | null, service: string, checkedAt: string | null): string {
  const millis = Date.parse(checkedAt ?? '');
  return JSON.stringify(['hold', accountId, videoId, service, Number.isFinite(millis) ? millis : null]);
}

function resultDetails(result: CheckResult): string {
  return [
    result.status === 'error' || result.status === 'blocked_captcha'
      ? failureLabel(result) + '. ' + result.message
      : result.message,
    result.turnstileCode && 'Cloudflare Turnstile code ' + result.turnstileCode,
    result.screenshot && 'Screenshot saved on the worker: ' + basename(result.screenshot),
  ].filter(Boolean).join('\n');
}

async function main() {
  logEvent('worker.started', { runId });
  const forceRun = process.argv.includes('--force') || process.env.FORCE_CHECK === 'true';
  const db = createSupabaseAdmin();
  const settings = await loadBotSettings(db);

  if (!settings.auto_check_enabled && !forceRun) {
    console.log('Auto-check is paused via /pause. Exiting.');
    return;
  }

  const accounts = await loadAccounts(db);
  let videos = await loadVideos(db);
  const existingUrls = new Set(videos.map((v) => v.url));

  // 1. Auto-discover new public videos and auto-save to Supabase
  const newlyAddedSummary: string[] = [];
  for (const account of accounts) {
    if (!account.enabled || !account.auto_discover) continue;
    const discovered = await discoverVideosForAccount(account);
    const fresh = filterNewVideos(discovered, existingUrls);
    if (fresh.length > 0) {
      const inserted = await saveDiscoveredVideos(db, account, fresh);
      for (const v of inserted) {
        existingUrls.add(v.url);
        videos.push(v);
      }
      if (inserted.length > 0) {
        newlyAddedSummary.push(`• ${account.label} (${account.platform}): +${inserted.length} new video(s)`);
      }
    }
  }

  // 2. Plan next rotation tasks (account-level & video-level, respecting cooldowns)
  const states = await loadServiceStates(db);
  const now = new Date();
  const allServices = process.env.ZEFAME_FREE_SERVICES === 'true';
  if (allServices || process.env.ZEFAME_FREE_LIKES === 'true') {
    const unconfirmed = states.find(state => state.last_message === pending);
    if (unconfirmed) {
      console.log(pending);
      if (process.env.DRY_RUN === 'false') {
        const account = accounts.find(a => a.id === unconfirmed.account_id);
        const video = videos.find(v => v.id === unconfirmed.video_id);
        const sent = await notifyOnce(
          holdKey(unconfirmed.account_id, unconfirmed.video_id, unconfirmed.service_type, unconfirmed.last_checked_at),
          `⚠️ Service on hold: ${account?.label ?? unconfirmed.platform} • ${unconfirmed.service_type}\n` +
          `${video?.url ?? account?.profile_url ?? ''}\nZefame did not confirm this request. Use /holds to review it before retrying.`
        );
        if (sent) {
          const { error } = await db.from('service_states').update({ last_message: pendingNotified })
            .eq('id', unconfirmed.id).eq('last_message', pending);
          if (error) throw error;
        }
      }
    }
    const likes = allServices ? undefined : nextLikesVideo(accounts, videos, states, now);
    const target = allServices ? nextFreeTask(accounts, videos, states, now) : likes && {
      ...likes, platform: likes.account.platform, targetUrl: likes.video.url, serviceType: likesService(likes.account.platform),
    };
    if (!target) {
      console.log('No eligible free service. Check queued links and active cooldowns.');
      return;
    }
    if (process.env.DRY_RUN !== 'false') {
      logEvent('worker.dry_run', { runId, platform: target.platform, service: target.serviceType });
      return;
    }
    console.log(`Checking free ${target.platform} ${target.serviceType}.`);
    const identifiers = {
      accountId: target.account.id, videoId: target.video?.id ?? null,
      platform: target.platform, serviceType: target.serviceType,
    };
    const accountVideos = videos.filter(v => v.enabled && v.account_id === target.account.id);
    const item = target.video
      ? `Video ${accountVideos.findIndex(v => v.id === target.video?.id) + 1}`
      : 'Profile';
    const label = `${item} ${target.serviceType} • ${target.account.label}\n${target.targetUrl}`;
    await notifyOnce(`${runId}:ongoing`, `⏳ Ongoing: ${label}\nChecking Zefame. Please wait for the result.`);

    let reservedAt: string | undefined;
    let result = await runService(target, async () => {
      const at = new Date().toISOString();
      await recordCheckOutcome(db, { ...identifiers, checkedAt: at,
        status: 'error', cooldownUntil: null, message: pending });
      reservedAt = at;
    }, runId);
    if (result.status === 'ready' && result.confirmed !== true) {
      result = { status: 'error', failureKind: 'unexpected', message: 'No order confirmation was observed.' };
    }

    const finished = new Date();
    const needsReview = result.status === 'blocked_captcha' || (reservedAt !== undefined && result.status === 'error');
    // Use the original reservation time for recovery and Telegram deduplication.
    const checkedAt = needsReview && reservedAt ? reservedAt : finished.toISOString();
    let persisted = false;
    try {
      await recordCheckOutcome(db, { ...identifiers, checkedAt,
        status: result.status, message: needsReview ? pending : result.message,
        cooldownUntil: needsReview && result.status === 'error' ? null
          : computeCooldownUntil(identifiers.serviceType, result.status, finished, settings, result.cooldownMinutes) });
      persisted = true;
    } catch (error) {
      logEvent('worker.persist_failed', { runId, message: safeText(error) });
      process.exitCode = 1;
    }

    const resultKey = needsReview
      ? holdKey(identifiers.accountId, identifiers.videoId, identifiers.serviceType, checkedAt)
      : `${runId}:terminal`;
    const prefix = result.confirmed === true ? '✅ Done' : '⚠️ Update';
    const instructions = needsReview
      ? '\nUse /holds in this chat to review the request. Confirm it only after Zefame shows Success.'
      : '';
    const warning = persisted ? '' : '\nThe worker could not save the result. Check the logs before retrying.';
    const sent = await notifyOnce(resultKey, `${prefix} ${label}\n${resultDetails(result)}${instructions}${warning}`, result.screenshot);
    if (needsReview && sent && persisted) {
      let query = db.from('service_states').update({ last_message: pendingNotified })
        .eq('account_id', identifiers.accountId).eq('service_type', identifiers.serviceType)
        .eq('last_checked_at', checkedAt).eq('last_message', pending);
      query = identifiers.videoId ? query.eq('video_id', identifiers.videoId) : query.is('video_id', null);
      const { error } = await query;
      if (error) logEvent('worker.hold_marker_failed', { runId, message: safeText(error.message) });
    }
    if (result.status === 'error' && reservedAt) process.exitCode = 1;
    return;
  }
  const tasks = planRotationTasks({
    accounts,
    videos,
    states,
    now,
    maxItemsPerRun: settings.max_items_per_run,
  });

  if (tasks.length === 0) {
    console.log('All accounts/videos are currently on cooldown. Skipping browser launch.');
    if (newlyAddedSummary.length > 0) {
      await notifyOnce(`${runId}:discovery`,
        `🆕 Auto-detected new videos:\n${newlyAddedSummary.join('\n')}`
      );
    }
    return;
  }

  console.log(`Planned ${tasks.length} task(s):`);
  for (const t of tasks) {
    logEvent('worker.task_planned', { runId, platform: t.platform, service: t.serviceType });
  }

  // 3. Run Playwright permitted availability checks
  const outcomes = await runMonitorBatch(tasks);

  // 4. Persist results & cooldowns to Supabase
  const readyLines: string[] = [];
  const noticeLines: string[] = [];

  for (const { task, result } of outcomes) {
    const checkedAt = new Date();
    const cooldownUntil = computeCooldownUntil(
      task.serviceType,
      result.status,
      checkedAt,
      settings,
      result.cooldownMinutes
    );

    await recordCheckOutcome(db, {
      accountId: task.account.id,
      videoId: task.video?.id ?? null,
      platform: task.platform,
      serviceType: task.serviceType,
      status: result.status,
      checkedAt: checkedAt.toISOString(),
      cooldownUntil,
      message: result.message,
    });

    const itemLabel = `${task.account.label} • ${task.serviceType.toUpperCase()} (${task.platform})`;
    const serviceUrl = resolveServiceMonitorUrl(
      process.env.MONITOR_TARGET_URL?.trim(),
      task.platform,
      task.serviceType
    );
    if (result.status === 'ready') {
      readyLines.push(
        serviceUrl
          ? `✅ ${itemLabel}\n   Link: ${task.targetUrl}\n   Open: ${serviceUrl}`
          : `✅ ${itemLabel}\n   Link: ${task.targetUrl}`
      );
    } else if (result.status === 'blocked_captcha' || result.status === 'error') {
      const key = JSON.stringify([runId, task.account.id, task.video?.id, task.serviceType, 'monitor-result']);
      await notifyOnce(key, `⚠️ ${itemLabel}\n${resultDetails(result)}`, result.screenshot);
    } else if (result.status === 'daily_limit') {
      noticeLines.push(`⏳ ${itemLabel} — Daily limit (24h), rotating next`);
    } else if (result.status === 'cooldown') {
      noticeLines.push(`⏳ ${itemLabel} — ${result.message}`);

    }
  }

  // 5. Send Telegram notification if anything is ready, discovered, or blocked
  const sections: string[] = [];
  if (newlyAddedSummary.length > 0) {
    sections.push(`🆕 Auto-discovered videos:\n${newlyAddedSummary.join('\n')}`);
  }
  if (readyLines.length > 0) {
    sections.push(`📣 Ready for review:\n${readyLines.join('\n')}`);
  }
  if (noticeLines.length > 0) {
    sections.push(`ℹ️ Status notices:\n${noticeLines.join('\n')}`);
  }

  if (sections.length > 0) {
    await notifyOnce(`${runId}:monitor-summary`, sections.join('\n\n'));
  }
}

main().catch(async error => {
  const failure = classifyFailure(error);
  logEvent('worker.failed', { runId, failureKind: failure.kind, message: failure.message });
  const label = failureLabel({ status: 'error', failureKind: failure.kind, message: failure.message });
  const window = Math.floor(Date.now() / (15 * 60_000));
  await notifyOnce(JSON.stringify(['worker-error', window, failure.kind, failure.message]),
    `⚠️ Worker ${label.toLowerCase()}\n${failure.message}`);
  process.exitCode = 1;
});


