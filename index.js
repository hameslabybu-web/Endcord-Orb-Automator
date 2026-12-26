const DEFAULTS = {
  enabled: true,
  pollIntervalMinutes: 12,
  videoBaseSeconds: 6.5,
  videoJitterMaxSeconds: 2.5,
  enableVideo: true,
  enableGame: false,
  claimJitterMinMs: 800,
  claimJitterMaxMs: 1500,
  pauseVideoInBackground: true,
};

let stopped = false;
let timer = null;
let memStorage = {};

function getVd() {
  try {
    if (typeof vendetta !== "undefined" && vendetta) return vendetta;
    if (typeof revenge !== "undefined" && revenge) return revenge;
    if (globalThis.vendetta) return globalThis.vendetta;
    if (globalThis.revenge) return globalThis.revenge;
  } catch (e) {}
  return {};
}

function getStorage() {
  try {
    const vd = getVd();
    if (vd.plugin && vd.plugin.storage) return vd.plugin.storage;
  } catch (e) {}
  return memStorage;
}

function ensureDefaults() {
  const s = getStorage();
  for (const k of Object.keys(DEFAULTS)) {
    if (s[k] === undefined) s[k] = DEFAULTS[k];
  }
}

function log(msg) {
  try {
    const vd = getVd();
    if (vd.logger && vd.logger.log) vd.logger.log(msg);
  } catch (e) {}
}

function errLog(msg, e) {
  try {
    const vd = getVd();
    if (vd.logger && vd.logger.error) vd.logger.error(msg, e);
  } catch (_) {}
}

function findByProps(...args) {
  try {
    const vd = getVd();
    if (vd.metro && typeof vd.metro.findByProps === "function") {
      return vd.metro.findByProps(...args);
    }
  } catch (e) {}
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

function getToken() {
  try {
    const mod = findByProps("getToken");
    if (!mod) return null;
    if (typeof mod.getToken === "function") return mod.getToken();
    if (typeof mod === "function") return mod();
  } catch (e) {}
  return null;
}

async function apiFetch(method, path, body) {
  const token = getToken();
  if (!token) throw new Error("OrbFarmer: no Discord token");
  const res = await fetch("https://discord.com/api/v10" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: token,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OrbFarmer: ${method} ${path} -> ${res.status} ${text}`);
  }
  return res.json().catch(() => ({}));
}

function getAppState() {
  try {
    const store =
      findByProps("getState", "AppStateStore") ||
      findByProps("AppStateStore");
    if (store && typeof store.getState === "function") {
      return store.getState().appState;
    }
    if (store && store.appState) return store.appState;
  } catch (e) {}
  return "active";
}

function getTasks(quest) {
  return (
    (quest &&
      quest.config &&
      ((quest.config.task_config_v2 && quest.config.task_config_v2.tasks) ||
        (quest.config.taskConfigV2 && quest.config.taskConfigV2.tasks) ||
        (quest.config.taskConfig && quest.config.taskConfig.tasks))) ||
    {}
  );
}

function getTaskType(quest) {
  const types = Object.keys(getTasks(quest));
  const pref = [
    "WATCH_VIDEO",
    "WATCH_VIDEO_ON_MOBILE",
    "PLAY_ON_DESKTOP",
    "STREAM_ON_DESKTOP",
    "PLAY_ACTIVITY",
  ];
  for (const p of pref) if (types.includes(p)) return p;
  return types[0] || null;
}

function isVideoType(t) {
  return t === "WATCH_VIDEO" || t === "WATCH_VIDEO_ON_MOBILE";
}

function targetSeconds(quest, type) {
  const tasks = getTasks(quest);
  return (tasks[type] && tasks[type].target) || 0;
}

async function enroll(questId) {
  await apiFetch("POST", `/quests/${questId}/enroll`, {
    location: 11,
    is_targeted: false,
    metadata_raw: null,
  });
  log(`OrbFarmer: enrolled ${questId}`);
}

async function progressVideo(quest, type) {
  const s = getStorage();
  const questId = quest.id;
  const target = targetSeconds(quest, type);
  if (target <= 0) return;

  const status = quest.user_status || {};
  const enrolledAt = status.enrolled_at
    ? new Date(status.enrolled_at).getTime()
    : Date.now() - 1000;
  let done =
    (status.progress && status.progress[type] && status.progress[type].value) ||
    0;
  const maxFuture = 10;

  while (done < target && !stopped) {
    const elapsed = Math.floor((Date.now() - enrolledAt) / 1000);
    if (elapsed + maxFuture <= done) {
      await sleep(1000);
      continue;
    }
    const step =
      Number(s.videoBaseSeconds) +
      Math.random() * Number(s.videoJitterMaxSeconds);
    const next = Math.min(target, done + step);
    const timestamp = Math.min(target, next + Math.random() * 0.5);

    const res = await apiFetch("POST", `/quests/${questId}/video-progress`, {
      timestamp,
    });
    done = Math.min(target, timestamp);
    if (res && res.completed_at) break;
    await sleep(step * 1000);
  }
}

async function claim(questId) {
  const s = getStorage();
  const jitter = rand(Number(s.claimJitterMinMs), Number(s.claimJitterMaxMs));
  await sleep(jitter);
  await apiFetch("POST", `/quests/${questId}/claim-reward`, {
    platform: 0,
    location: 11,
    is_targeted: false,
    metadata_raw: null,
  });
  log(`OrbFarmer: claimed ${questId}`);
}

async function processQuest(quest) {
  const s = getStorage();
  if (!quest.user_status) quest.user_status = {};
  const status = quest.user_status;
  if (status.claimed_at) return;

  if (!status.enrolled_at) {
    await enroll(quest.id);
    status.enrolled_at = new Date().toISOString();
  }

  const type = getTaskType(quest);
  if (!type) return;

  if (isVideoType(type)) {
    if (!s.enableVideo) return;
    if (s.pauseVideoInBackground && getAppState() !== "active") {
      log(`OrbFarmer: video quest ${quest.id} paused (app not active)`);
      return;
    }
    await progressVideo(quest, type);
  } else if (s.enableGame) {
    log(`OrbFarmer: game quest ${quest.id} skipped`);
  }

  if (!status.claimed_at) await claim(quest.id);
}

async function scan() {
  const s = getStorage();
  if (stopped || !s.enabled) return;
  try {
    const data = await apiFetch("GET", "/quests/@me");
    const suspendedUntil =
      data.questAccessSuspendedUntil || data.quest_enrollment_blocked_until;
    if (suspendedUntil) {
      log(`OrbFarmer: quests suspended until ${suspendedUntil}`);
      return;
    }
    const actionable = (data.quests || []).filter(
      (q) => !(q.user_status && q.user_status.claimed_at)
    );
    for (const q of actionable) {
      if (stopped) break;
      try {
        await processQuest(q);
      } catch (e) {
        errLog(`OrbFarmer: quest ${q.id} failed`, e);
      }
    }
  } catch (e) {
    errLog("OrbFarmer: scan failed", e);
  }
}

function loop() {
  const s = getStorage();
  if (stopped) return;
  scan().finally(() => {
    if (stopped) return;
    timer = setTimeout(
      loop,
      Math.max(1, Number(s.pollIntervalMinutes)) * 60 * 1000
    );
  });
}

function Settings() {
  try {
    const vd = getVd();
    const common = vd.metro && vd.metro.common;
    const React = (common && common.React) || findByProps("createElement", "useState");
    const RN =
      (common && common.ReactNative) || findByProps("View", "Text", "Switch");
    if (!React || !RN) return null;

    const h = React.createElement;
    const { useState } = React;
    const { View, Text, Switch, ScrollView } = RN;
    const s = getStorage();
    const [, force] = useState(0);
    const refresh = () => force((x) => x + 1);

    const row = (label, key) =>
      h(
        View,
        {
          style: {
            flexDirection: "row",
            alignItems: "center",
            paddingVertical: 10,
            paddingHorizontal: 16,
          },
        },
        h(Text, { style: { color: "#fff", flex: 1, fontSize: 16 } }, label),
        h(Switch, {
          value: !!s[key],
          onValueChange: () => {
            s[key] = !s[key];
            refresh();
          },
        })
      );

    return h(
      ScrollView,
      { style: { flex: 1, backgroundColor: "#1e1f22" } },
      row("Enabled", "enabled"),
      row("Video quests", "enableVideo"),
      row("Game quests", "enableGame"),
      row("Pause in background", "pauseVideoInBackground")
    );
  } catch (e) {
    return null;
  }
}

export default {
  onLoad() {
    try {
      ensureDefaults();
      stopped = false;
      log("OrbFarmer loaded");
      timer = setTimeout(loop, 6000);
    } catch (e) {
      errLog("OrbFarmer: onLoad failed", e);
    }
  },
  onUnload() {
    stopped = true;
    if (timer) clearTimeout(timer);
    log("OrbFarmer unloaded");
  },
  settings: Settings,
};
