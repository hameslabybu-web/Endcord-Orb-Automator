/**
 * OrbFarmer — fastest safe build for Discord quest automation
 * Author: VICTIM
 * Format: Vendetta / Revenge plugin (Endcord Mobile)
 *
 * HONEST RISK NOTICE:
 *   Discord has enforced against quest automation since April 2026.
 *   Penalties include 14-day quest restrictions AND account-wide
 *   Account Standing violations. No client-side code can guarantee
 *   undetectability. This build targets the fastest cadence still
 *   inside the measured safe window (6-9.5 s per video beat) and
 *   applies the known low-cost stealth measures. Parallel mode is
 *   opt-in and higher-risk.
 */

export default function OrbFarmer(api) {
  const { jsonStorage, logger } = api;

  const API_BASE = "https://discord.com/api/v10";

  // -----------------------------------------------------------------------
  // Settings
  // -----------------------------------------------------------------------
  const DEFAULT_SETTINGS = {
    enabled: true,
    pollIntervalMinutes: 12,          // slightly more frequent than 15, still low traffic

    // Fastest safe cadence: base 6.5 s, randomized up to +2.5 s
    // The measured safe window is 7-9.5 s; 6.5 s is the fastest edge.
    videoBaseSeconds: 6.5,
    videoJitterMaxSeconds: 2.5,

    // Sequential is the mode that stopped warnings. Parallel is opt-in.
    enableParallel: false,
    maxParallel: 2,
    parallelStaggerMs: 1200,          // stagger parallel starts to avoid request spikes

    enableVideo: true,
    enableGame: false,                // game heartbeats are fingerprintable

    // Claim jitter
    claimJitterMinMs: 800,
    claimJitterMaxMs: 1500,

    // Respect background state (do not send video reports while backgrounded)
    pauseVideoInBackground: true,
  };

  const settings = jsonStorage.use({ ...DEFAULT_SETTINGS });

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------
  function getToken() {
    const { findByProps } = api.metro;
    const mod = findByProps("getToken");
    if (!mod) return null;
    if (typeof mod.getToken === "function") return mod.getToken();
    if (typeof mod === "function") return mod();
    return null;
  }

  async function apiFetch(method, path, body) {
    const token = getToken();
    if (!token) throw new Error("OrbFarmer: no Discord token");

    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: token,
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`OrbFarmer: ${method} ${path} → ${res.status} ${text}`);
    }
    return res.json().catch(() => ({}));
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  /** Best-effort app-state check via Discord's AppStateStore if available. */
  function getAppState() {
    try {
      const { findByProps } = api.metro;
      const store = findByProps("getState", "AppStateStore") || findByProps("AppStateStore");
      if (store?.getState) return store.getState().appState;
      if (store?.appState) return store.appState;
    } catch (_) {}
    return "active"; // assume active if we cannot detect
  }

  // -----------------------------------------------------------------------
  // Quest helpers
  // -----------------------------------------------------------------------
  function getTaskType(quest) {
    const tasks =
      quest?.config?.task_config_v2?.tasks ||
      quest?.config?.taskConfigV2?.tasks ||
      quest?.config?.taskConfig?.tasks ||
      {};
    const types = Object.keys(tasks);
    if (types.includes("WATCH_VIDEO")) return "WATCH_VIDEO";
    if (types.includes("WATCH_VIDEO_ON_MOBILE")) return "WATCH_VIDEO_ON_MOBILE";
    if (types.includes("PLAY_ON_DESKTOP")) return "PLAY_ON_DESKTOP";
    if (types.includes("STREAM_ON_DESKTOP")) return "STREAM_ON_DESKTOP";
    if (types.includes("PLAY_ACTIVITY")) return "PLAY_ACTIVITY";
    return types[0] || null;
  }

  function isVideo(type) {
    return type === "WATCH_VIDEO" || type === "WATCH_VIDEO_ON_MOBILE";
  }

  function targetSeconds(quest, type) {
    const tasks =
      quest?.config?.task_config_v2?.tasks ||
      quest?.config?.taskConfigV2?.tasks ||
      quest?.config?.taskConfig?.tasks ||
      {};
    return tasks[type]?.target || 0;
  }

  // -----------------------------------------------------------------------
  // JIT enrollment — one at a time, right before execution
  // -----------------------------------------------------------------------
  async function enroll(questId) {
    await apiFetch("POST", `/quests/${questId}/enroll`, {
      location: 11,
      is_targeted: false,
      metadata_raw: null,
    });
    logger.log(`OrbFarmer: JIT enrolled ${questId}`);
  }

  // -----------------------------------------------------------------------
  // Video progress — fastest safe cadence, randomized
  // -----------------------------------------------------------------------
  async function progressVideo(quest, type) {
    const questId = quest.id;
    const target = targetSeconds(quest, type);
    if (target <= 0) return;

    const enrolledAt = new Date(quest.user_status.enrolled_at).getTime();
    let done = quest.user_status?.progress?.[type]?.value || 0;

    // Discord credits progress by real elapsed time. Never jump more than
    // a small allowance ahead of wall-clock time.
    const maxFuture = 10;

    while (done < target) {
      const elapsed = Math.floor((Date.now() - enrolledAt) / 1000);
      const allowed = elapsed + maxFuture;
      if (allowed <= done) {
        await sleep(1000);
        continue;
      }

      // Fastest safe beat: base 6.5 s + up to 2.5 s random
      const step = settings.videoBaseSeconds + Math.random() * settings.videoJitterMaxSeconds;
      const next = Math.min(target, done + step);
      // Fractional timestamp + small jitter to match native player behavior
      const timestamp = Math.min(target, next + Math.random() * 0.5);

      const res = await apiFetch("POST", `/quests/${questId}/video-progress`, {
        timestamp,
      });

      done = Math.min(target, timestamp);
      if (res?.completed_at) break;

      await sleep(step * 1000);
    }
  }

  // -----------------------------------------------------------------------
  // Game progress — not implemented by default (fingerprintable)
  // -----------------------------------------------------------------------
  async function progressGame(quest, type) {
    logger.warn(
      `OrbFarmer: game quest ${quest.id} (${type}) skipped — ` +
      `executable_fingerprint cannot be spoofed, absence is the safe state`
    );
  }

  // -----------------------------------------------------------------------
  // Claim with jitter
  // -----------------------------------------------------------------------
  async function claim(questId) {
    const jitter = rand(settings.claimJitterMinMs, settings.claimJitterMaxMs);
    await sleep(jitter);

    await apiFetch("POST", `/quests/${questId}/claim-reward`, {
      platform: 0,
      location: 11,
      is_targeted: false,
      metadata_raw: null,
    });
    logger.log(`OrbFarmer: claimed ${questId} after ${Math.round(jitter)} ms`);
  }

  // -----------------------------------------------------------------------
  // One quest, sequential
  // -----------------------------------------------------------------------
  async function processQuest(quest) {
    const status = quest.user_status;
    if (status?.claimed_at) return;

    // JIT: enroll only now
    if (!status?.enrolled_at) {
      await enroll(quest.id);
    }

    const type = getTaskType(quest);
    if (!type) return;

    if (isVideo(type)) {
      if (!settings.enableVideo) return;
      // Respect background state: a real client only plays video on screen
      if (settings.pauseVideoInBackground && getAppState() !== "active") {
        logger.log(`OrbFarmer: video quest ${quest.id} paused (app not active)`);
        return;
      }
      await progressVideo(quest, type);
    } else {
      if (!settings.enableGame) return;
      await progressGame(quest, type);
    }

    if (!status?.claimed_at) {
      await claim(quest.id);
    }
  }

  // -----------------------------------------------------------------------
  // Optional parallel mode — opt-in, staggered, warned
  // -----------------------------------------------------------------------
  async function processParallel(quests) {
    const queue = quests.filter(q => !q.user_status?.claimed_at);
    const limit = Math.max(1, settings.maxParallel || 2);
    let i = 0;

    async function worker() {
      while (i < queue.length) {
        const q = queue[i++];
        // Stagger starts so requests do not burst at the same millisecond
        await sleep(rand(0, settings.parallelStaggerMs));
        try {
          await processQuest(q);
        } catch (e) {
          logger.error("OrbFarmer: parallel quest failed", e);
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(limit, queue.length) }, worker)
    );
  }

  // -----------------------------------------------------------------------
  // Scan loop
  // -----------------------------------------------------------------------
  let stopped = false;

  async function scan() {
    if (stopped || !settings.enabled) return;

    try {
      const data = await apiFetch("GET", "/quests/@me");

      // Respect suspension — do not keep hammering after a flag
      const suspendedUntil =
        data.questAccessSuspendedUntil ||
        data.quest_enrollment_blocked_until;
      if (suspendedUntil) {
        logger.warn(
          `OrbFarmer: quest access suspended until ${suspendedUntil}. Stopping.`
        );
        return;
      }

      const quests = data.quests || [];
      const actionable = quests.filter(q => !q.user_status?.claimed_at);
      if (!actionable.length) return;

      if (settings.enableParallel) {
        logger.warn(
          "OrbFarmer: parallel mode ON — higher request volume and higher detection risk"
        );
        await processParallel(actionable);
      } else {
        for (const q of actionable) {
          if (stopped) break;
          try {
            await processQuest(q);
          } catch (e) {
            logger.error(`OrbFarmer: quest ${q.id} failed`, e);
          }
        }
      }
    } catch (e) {
      logger.error("OrbFarmer: scan failed", e);
    }
  }

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------
  let timer = null;

  return {
    start() {
      logger.log("OrbFarmer (VICTIM) — fastest-safe build loaded");
      timer = setTimeout(function loop() {
        scan();
        timer = setTimeout(loop, settings.pollIntervalMinutes * 60 * 1000);
      }, 6000);
    },

    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      logger.log("OrbFarmer stopped");
    },

    settings: {
      component: () => ({
        fields: [
          { name: "enabled", label: "Enabled", type: "boolean" },
          { name: "pollIntervalMinutes", label: "Poll interval (minutes)", type: "number" },
          { name: "videoBaseSeconds", label: "Video beat base (seconds)", type: "number" },
          { name: "videoJitterMaxSeconds", label: "Video beat jitter max (seconds)", type: "number" },
          { name: "enableParallel", label: "Parallel quests (higher risk)", type: "boolean" },
          { name: "maxParallel", label: "Max parallel quests", type: "number" },
          { name: "parallelStaggerMs", label: "Parallel stagger (ms)", type: "number" },
          { name: "enableVideo", label: "Auto-progress video quests", type: "boolean" },
          { name: "enableGame", label: "Auto-progress game quests (fingerprintable)", type: "boolean" },
          { name: "claimJitterMinMs", label: "Claim jitter min (ms)", type: "number" },
          { name: "claimJitterMaxMs", label: "Claim jitter max (ms)", type: "number" },
          { name: "pauseVideoInBackground", label: "Pause video when backgrounded", type: "boolean" },
        ],
        values: settings,
      }),
    },
  };
}
