// Arabiska — daily practice loop.
// No build step: plain script, loaded after the Supabase UMD bundle.

const SUPABASE_URL = "https://gdwvycndaqxydluvqdia.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_PnGf7MRx1nBFcRKo0O4dPQ_L03B64vI";
// Daily 21:00 Stockholm reminder — see worker/src/index.js for the send side.
const REMINDER_WORKER_URL = "https://arabiska-reminder.samfarkhooi.workers.dev";
const REMINDER_VAPID_PUBLIC_KEY = "BOzsjyY0y_jXzY4OvVIDOu-GepDrxTBl-qrq5nJDe4g-hImfS9ZuqxV4auYCDRIrwMwqugK79R9_oJPq0REwUUM";
const REMINDER_SUBSCRIBE_SECRET = "9cKHgeJdVvQpELiV2kqdIlRajQfOiwom";
const REMINDERS_KEY = "arabiska-reminders-enabled";
// Total cards in a set (reviews + new words) — the batch that has to be
// finished for the day to "count" (see finishInitialSetIfPending()).
const SET_SIZE = 10;
// How many of the longest-unreviewed non-mastered words make up the fixed
// daily pool (see getDailyPool()) that every practice run that day draws its
// SET_SIZE cards from — large enough that several runs in one day still
// overlap, small enough to stay a "today" pool rather than the whole backlog.
const POOL_SIZE = 40;

// ---------- Level ----------
//
// The 6 books only actually cover roughly A1 (book 1-2: present tense,
// greetings) through B1 (book 5-6: conditionals, reported speech) — there's
// no B2+ content yet, so the ceiling here is real, not a placeholder. A tier
// counts as "cleared" once most of its words are attempted *and* holding up
// well (ease_factor, the same SM-2 number Hard/Good/Easy already drives).
const CEFR_BY_BOOK = { 1: "A1", 2: "A1", 3: "A2", 4: "A2", 5: "B1", 6: "B1" };
const CEFR_ORDER = ["A1", "A2", "B1"];
const TIER_COVERAGE_THRESHOLD = 0.7;
const TIER_EASE_THRESHOLD = 2.3;

// Hand-authored extras (idioms, everyday words not in any book) carry their
// own explicit `cefr` tag instead of being derived from a book number.
function tierOf(item) {
  return item.cefr || CEFR_BY_BOOK[item.book];
}

function estimateLevel() {
  let cleared = null;
  for (const tier of CEFR_ORDER) {
    const tierItems = state.vocab.filter((v) => tierOf(v) === tier);
    const attempted = tierItems.filter((v) => state.progressById[v.id]);
    const coverage = attempted.length / tierItems.length;
    const avgEase = attempted.length
      ? attempted.reduce((sum, v) => sum + state.progressById[v.id].ease_factor, 0) / attempted.length
      : 0;
    if (coverage >= TIER_COVERAGE_THRESHOLD && avgEase >= TIER_EASE_THRESHOLD) {
      cleared = tier;
    } else {
      break; // tiers are sequential — stop at the first one not yet solid
    }
  }
  return cleared;
}

function renderLevelBadge() {
  const level = estimateLevel();
  const el = $("#level-badge");
  if (el) el.textContent = level ? `Level: ${level}` : "Level: getting started";
}

function levelSummaryText() {
  const level = estimateLevel();
  const ceiling = CEFR_ORDER[CEFR_ORDER.length - 1];
  const current = level ? `Estimated level: ${level}` : "Estimated level: getting started";
  return `${current} (book content currently goes up to ${ceiling})`;
}

function masteredCount() {
  return Object.values(state.progressById).filter((p) => p.mastered).length;
}

function remainingCount() {
  return state.vocab.length - masteredCount();
}

// Words with no progress row at all — never shown yet, as opposed to shown
// before but not yet mastered. "remaining" above lumps both together.
function unseenCount() {
  return state.vocab.filter((v) => !state.progressById[v.id]).length;
}

// `scope` splits the mastered set in two: "normal" is everything retired
// from daily practice the regular way, "simple" is the subset pressed
// "Mastered" a second time, inside a rehearsal round (see showRehearsalNext)
// — words so trivial (mar7aba, walla...) the user never wants them surfacing
// in rehearsal by default, but can still choose to see via the rehearse
// choice screen.
function masteredPool(scope) {
  return state.vocab.filter((v) => {
    const p = state.progressById[v.id];
    if (!p || !p.mastered) return false;
    return scope === "simple" ? !!p.simple : !p.simple;
  });
}

// A day only "counts" once the whole set is finished (see
// finishInitialSetIfPending()) — answering one card isn't enough. Counts
// backward from today; if today isn't finished yet (the day isn't over),
// that alone doesn't break the streak — it just starts counting from
// yesterday instead. state.dailyLog is the freshest source for *today*
// since it's updated in-memory as the user plays, ahead of what logHistory
// (fetched once at load) would show.
function computeStreak() {
  const activeDays = new Set(
    state.logHistory.filter((r) => r.set_completed).map((r) => r.day)
  );
  const todayKey = todayStr();
  if (state.dailyLog.set_completed) activeDays.add(todayKey);

  const cursor = new Date();
  if (!activeDays.has(todayKey)) cursor.setDate(cursor.getDate() - 1);

  let streak = 0;
  while (activeDays.has(cursor.toLocaleDateString("en-CA"))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---------- Daily review pool ----------
//
// Computed once per calendar day — the oldest POOL_SIZE non-mastered words by
// last_reviewed_at, shuffled — then persisted so every practice run that day,
// not just the first, draws its SET_SIZE cards from that same fixed pool.
// That's what makes repeats across same-day runs expected rather than a bug:
// with only POOL_SIZE candidates and SET_SIZE drawn each run, multiple runs
// in a day are bound to overlap.
//
// "Oldest by last_reviewed_at" has to include never-reviewed (unseen) words,
// not just previously-seen ones — an unseen word is the oldest case there is,
// so it naturally sorts to the front and dominates the pool until it's been
// shown. Excluding them here would silently lock new content out of ever
// being introduced once the backlog of seen-but-due words alone fills
// POOL_SIZE, which is exactly what happened right after 31 new words were
// added with ~100 already in rotation.
function poolStorageKey(userId) {
  return `arabiska_pool_${userId}`;
}

function getDailyPool() {
  try {
    const raw = localStorage.getItem(poolStorageKey(state.user.id));
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved.day === todayStr()) {
        const byId = new Map(state.vocab.map((v) => [v.id, v]));
        const pool = saved.itemIds.map((id) => byId.get(id)).filter(Boolean);
        // The vocab bank can grow mid-day (new words added to the data
        // files) — a same-day pool that hasn't filled POOL_SIZE yet
        // shouldn't stay stuck at its original size until tomorrow, so top
        // it up with newly-eligible words instead of trusting the cache
        // blindly. Existing pool order/ids are left untouched so in-progress
        // repeats across runs today still line up.
        if (pool.length < POOL_SIZE) {
          const inPool = new Set(pool.map((v) => v.id));
          const more = state.vocab.filter(
            (v) => !inPool.has(v.id) && !state.progressById[v.id]?.mastered
          );
          const topUp = shuffle(more).slice(0, POOL_SIZE - pool.length);
          if (topUp.length) {
            pool.push(...topUp);
            localStorage.setItem(
              poolStorageKey(state.user.id),
              JSON.stringify({ day: todayStr(), itemIds: pool.map((v) => v.id) })
            );
          }
        }
        return pool;
      }
    }
  } catch {}

  const eligible = state.vocab.filter((v) => !state.progressById[v.id]?.mastered);
  eligible.sort((a, b) => {
    const pa = state.progressById[a.id];
    const pb = state.progressById[b.id];
    const at = pa ? new Date(pa.last_reviewed_at).getTime() : -Infinity;
    const bt = pb ? new Date(pb.last_reviewed_at).getTime() : -Infinity;
    return at - bt;
  });
  const pool = shuffle(eligible.slice(0, POOL_SIZE));
  localStorage.setItem(
    poolStorageKey(state.user.id),
    JSON.stringify({ day: todayStr(), itemIds: pool.map((v) => v.id) })
  );
  return pool;
}

// ---------- In-progress set persistence ----------
//
// Lets closing and reopening the app mid-set pick back up on the same card
// instead of rebuilding (and reshuffling) from scratch. Scoped by user +
// day so a stale save never leaks into tomorrow's set.
function queueStorageKey(userId) {
  return `arabiska_queue_${userId}`;
}

function saveQueueState() {
  const itemIds = (state.current ? [state.current, ...state.queue] : state.queue).map((i) => i.id);
  if (itemIds.length === 0) {
    clearQueueState();
    return;
  }
  localStorage.setItem(
    queueStorageKey(state.user.id),
    JSON.stringify({
      day: todayStr(),
      itemIds,
      initialSetPending: state.initialSetPending,
      // The in-progress card's own type/direction, so reopening mid-card (the
      // process got killed in the background) doesn't reroll en2ar vs ar2en —
      // that would let the still-fresh memory of the other direction give the
      // answer away.
      currentType: state.current ? currentExerciseType : null,
      currentDirection: state.current ? currentDirection : null,
      // The actual rendered options/word-bank, so reopening mid-card shows the
      // exact same distractors instead of rolling a fresh, different set.
      currentOptions: state.current ? state.currentOptions || null : null,
    })
  );
}

function clearQueueState() {
  localStorage.removeItem(queueStorageKey(state.user.id));
}

function loadQueueState() {
  try {
    const raw = localStorage.getItem(queueStorageKey(state.user.id));
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (saved.day !== todayStr()) return null;
    const byId = new Map(state.vocab.map((v) => [v.id, v]));
    const queue = saved.itemIds.map((id) => byId.get(id)).filter(Boolean);
    return queue.length
      ? {
          queue,
          initialSetPending: !!saved.initialSetPending,
          currentType: saved.currentType || null,
          currentDirection: saved.currentDirection || null,
          currentOptions: Array.isArray(saved.currentOptions) ? saved.currentOptions : null,
        }
      : null;
  } catch {
    return null;
  }
}

const $ = (sel) => document.querySelector(sel);
const screens = {
  loading: $("#screen-loading"),
  login: $("#screen-login"),
  checkEmail: $("#screen-check-email"),
  dashboard: $("#screen-dashboard"),
  session: $("#screen-session"),
  continue: $("#screen-continue"),
  done: $("#screen-done"),
  rehearseChoice: $("#screen-rehearse-choice"),
  rehearsalDone: $("#screen-rehearsal-done"),
  search: $("#screen-search"),
  myWords: $("#screen-my-words"),
};

function show(name) {
  for (const key in screens) screens[key].hidden = key !== name;
}

// ---------- Theme ----------
//
// Harbor Night is the default (set in the CSS itself) — this is a manual
// light/dark toggle, not tied to the OS theme. The inline script in <head>
// applies a saved "light" preference before first paint so it doesn't flash
// dark first; this just keeps the toggle button and meta theme-color in
// sync with it afterward.

const THEME_KEY = "arabiska-theme";
const THEME_COLOR = { dark: "#141D24", light: "#DCE6EC" };
const themeToggleBtn = $("#theme-toggle");

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeToggleBtn.textContent = theme === "light" ? "🌙" : "☀️";
  themeToggleBtn.setAttribute("aria-label", theme === "light" ? "Switch to dark mode" : "Switch to light mode");
  $("#meta-theme-color").setAttribute("content", THEME_COLOR[theme]);
}

themeToggleBtn.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch (e) {}
  applyTheme(next);
});

applyTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");

// ---------- Push reminders ----------
//
// A Cloudflare Worker (worker/src/index.js) sends one push at 21:00
// Stockholm time on any day the set isn't done yet. This is just the
// subscribe side: register the service worker, get a PushSubscription, and
// hand it to the worker along with the signed-in user's id.

function urlBase64ToUint8Array(base64url) {
  const padding = "=".repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

const remindersBtn = $("#enable-reminders-btn");

// Once reminders are on there's nothing left to tap, so the button just
// disappears rather than sitting there disabled with a "Reminders on" label.
function updateRemindersBtn() {
  const enabled = localStorage.getItem(REMINDERS_KEY) === "1";
  remindersBtn.hidden = enabled;
}

async function enableReminders() {
  try {
    const registration = await navigator.serviceWorker.register("sw.js");
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return;

    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(REMINDER_VAPID_PUBLIC_KEY),
    });

    await fetch(`${REMINDER_WORKER_URL}/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscribe-Secret": REMINDER_SUBSCRIBE_SECRET,
      },
      body: JSON.stringify({ subscription, userId: state.user.id }),
    });

    localStorage.setItem(REMINDERS_KEY, "1");
    updateRemindersBtn();
  } catch (e) {
    console.error("enableReminders failed", e);
  }
}

if ("serviceWorker" in navigator && "PushManager" in window) {
  updateRemindersBtn();
  remindersBtn.addEventListener("click", enableReminders);
}

function todayStr() {
  // local calendar day, not UTC
  return new Date().toLocaleDateString("en-CA");
}

// ---------- Mascot ----------
//
// One donkey, moved between screens via appendChild (not cloned), so its mood
// and idle animations carry over rather than restarting. Reactions (happy/sad)
// are one-shot CSS animations retriggered by removing+re-adding the class.

const MASCOT = document.createElement("div");
MASCOT.className = "mascot";
MASCOT.dataset.mood = "idle";
MASCOT.innerHTML = `
  <svg viewBox="0 0 200 200">
    <g id="mascot-wrap">
      <g id="mascot-tail">
        <path d="M42 150 q-20 10 -12 34" stroke="#5A4A3A" stroke-width="7" fill="none" stroke-linecap="round"/>
        <circle cx="28" cy="186" r="8" fill="#5A4A3A"/>
      </g>
      <ellipse cx="100" cy="178" rx="54" ry="28" fill="#B9A78C"/>
      <g id="mascot-ear-left">
        <ellipse cx="60" cy="38" rx="17" ry="40" fill="#B9A78C" transform="rotate(-16 60 38)"/>
        <ellipse cx="61" cy="42" rx="8" ry="27" fill="#E2A468" transform="rotate(-16 61 42)"/>
      </g>
      <g id="mascot-ear-right">
        <ellipse cx="140" cy="38" rx="17" ry="40" fill="#B9A78C" transform="rotate(16 140 38)"/>
        <ellipse cx="139" cy="42" rx="8" ry="27" fill="#E2A468" transform="rotate(16 139 42)"/>
      </g>
      <ellipse cx="100" cy="102" rx="59" ry="53" fill="#B9A78C"/>
      <path d="M76 58 q6 -18 12 -3 q6 -20 12 2 q6 -20 12 -2 q6 15 12 3"
            fill="none" stroke="#5A4A3A" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="100" cy="132" rx="40" ry="30" fill="#EFE3CC"/>
      <g fill="#5A4A3A">
        <ellipse cx="87" cy="136" rx="3.2" ry="4.4"/>
        <ellipse cx="113" cy="136" rx="3.2" ry="4.4"/>
      </g>
      <g id="mascot-eye-left">
        <circle cx="76" cy="93" r="12" fill="#FFFFFF"/>
        <circle cx="78" cy="94" r="6.4" fill="#2B2620"/>
      </g>
      <g id="mascot-eye-right">
        <circle cx="124" cy="93" r="12" fill="#FFFFFF"/>
        <circle cx="122" cy="94" r="6.4" fill="#2B2620"/>
      </g>
      <path d="M86 116 q14 9 28 0" class="mascot-mouth mouth-idle" stroke="#5A4A3A" stroke-width="4.5" fill="none" stroke-linecap="round"/>
      <path d="M80 112 q20 20 40 0" class="mascot-mouth mouth-happy" stroke="#5A4A3A" stroke-width="4.5" fill="none" stroke-linecap="round"/>
      <path d="M84 124 q16 -10 32 0" class="mascot-mouth mouth-sad" stroke="#5A4A3A" stroke-width="4.5" fill="none" stroke-linecap="round"/>
    </g>
  </svg>
`;

function mountMascot(slotId, mood) {
  const slot = document.getElementById(slotId);
  if (slot && !slot.contains(MASCOT)) slot.appendChild(MASCOT);
  setMascotMood(mood || "idle");
}

function setMascotMood(mood, react) {
  MASCOT.dataset.mood = mood;
  if (react) {
    MASCOT.classList.remove("react-happy", "react-sad");
    void MASCOT.offsetWidth; // reflow so the animation restarts even for the same mood twice in a row
    MASCOT.classList.add("react-" + react);
  }
}

// ---------- Auth ----------
//
// Sign-in is a typed 6-digit code, not a link. Two reasons a link doesn't work
// for an installed PWA: tapping it opens Safari, which doesn't share storage
// with the home-screen app, so the resulting session is invisible to it; and
// even just long-pressing a link to copy it makes iOS prefetch it for a
// preview, which silently consumes the one-time token before the user ever
// uses it. A manually-typed code has nothing to tap or preview.

let pendingEmail = null;

async function handleAuthScreen() {
  const { data: { session } } = await sb.auth.getSession();
  if (session) {
    startSession(session.user);
  } else {
    mountMascot("slot-login", "idle");
    show("login");
  }
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("#login-email").value.trim();
  if (!email) return;
  $("#login-submit").disabled = true;
  const { error } = await sb.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: window.location.origin + window.location.pathname },
  });
  $("#login-submit").disabled = false;
  if (error) {
    $("#login-error").textContent = error.message;
    $("#login-error").hidden = false;
    return;
  }
  pendingEmail = email;
  $("#check-email-address").textContent = email;
  show("checkEmail");
});

$("#otp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = $("#otp-input").value.trim();

  $("#otp-submit").disabled = true;
  const { error } = await sb.auth.verifyOtp({ email: pendingEmail, token, type: "email" });
  $("#otp-submit").disabled = false;
  if (error) {
    $("#otp-error").textContent = "That code didn't work — check you typed it right, or request a new one.";
    $("#otp-error").hidden = false;
    return;
  }
  // onAuthStateChange picks up the resulting SIGNED_IN session and starts the app.
});

$("#otp-back").addEventListener("click", (e) => {
  e.preventDefault();
  pendingEmail = null;
  $("#otp-input").value = "";
  $("#otp-error").hidden = true;
  show("login");
});

sb.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_IN" && session) startSession(session.user);
});

// ---------- SRS (simplified SM-2) ----------

function grade(progressRow, rating) {
  // progressRow: { repetitions, ease_factor, interval_days } or null (first time)
  const p = progressRow || { repetitions: 0, ease_factor: 2.5, interval_days: 0 };
  let { repetitions, ease_factor: ease, interval_days: interval } = p;

  if (rating === "again") {
    return { repetitions: 0, ease_factor: Math.max(1.3, ease - 0.2), interval_days: 0, requeue: true };
  }
  // good
  repetitions += 1;
  interval = repetitions === 1 ? 1 : repetitions === 2 ? 6 : Math.round(interval * ease);
  return { repetitions, ease_factor: ease, interval_days: interval, requeue: false };
}

// ---------- Session building ----------

let state = null; // { user, vocab, progressById, queue, dailyLog, current }

async function startSession(user) {
  show("loading");

  const [bookVocab, extraVocab, progressRes, logRes] = await Promise.all([
    fetch("data/vocab.json", { cache: "no-cache" }).then((r) => r.json()),
    fetch("data/extra-vocab.json", { cache: "no-cache" }).then((r) => r.json()),
    sb.from("progress").select("*"),
    sb.from("daily_log").select("*"),
  ]);

  // Hand-authored extras go first so they surface soon via the normal
  // new-item pacing, rather than waiting until all 243 book words are done.
  const vocab = [...extraVocab, ...bookVocab];
  const progressById = {};
  for (const row of progressRes.data || []) progressById[row.item_id] = row;

  const logHistory = logRes.data || [];
  const dailyLog = logHistory.find((r) => r.day === todayStr()) || {
    day: todayStr(),
    new_items_count: 0,
    reviewed_items_count: 0,
    set_completed: false,
  };

  state = { user, vocab, progressById, queue: [], dailyLog: { ...dailyLog }, logHistory, current: null, forcedType: {}, rehearsalMode: false };

  const resume = loadQueueState();
  if (resume) {
    state.queue = resume.queue;
    state.initialSetPending = resume.initialSetPending;
    if (resume.currentType) {
      state.forcedType[resume.queue[0].id] = {
        type: resume.currentType,
        direction: resume.currentDirection,
        options: resume.currentOptions,
      };
    }
    renderLevelBadge();
    nextCard();
    return;
  }

  renderDashboard();
}

function renderDashboard() {
  const streak = computeStreak();
  const doneToday = !!state.dailyLog.set_completed;
  $("#dash-streak").textContent = streak;
  $("#dash-fire").classList.toggle("lit", doneToday);
  $("#dash-mastered").textContent = masteredCount();
  $("#dash-remaining").textContent = remainingCount();
  $("#dash-level").textContent = estimateLevel() || "New";
  $("#dash-new-btn").textContent = `🆕 ${unseenCount()} words not introduced yet`;
  $("#rehearse-btn").hidden = masteredCount() === 0;
  mountMascot("slot-dashboard", doneToday ? "happy" : "idle");
  show("dashboard");
}

function beginPractice() {
  // dailyPoolRemaining() is the same POOL_SIZE words all day, unseen ones
  // included (sorted first, as the oldest case there is) — filtering
  // mastered here (rather than baking it into the stored pool) means
  // marking one mastered mid-day still pulls it out of a later run, initial
  // set or extra round alike, that same day.
  const pool = dailyPoolRemaining();
  state.queue = shuffle(pool).slice(0, SET_SIZE);
  state.initialSetPending = true;
  state.rehearsalMode = false;
  renderLevelBadge();
  nextCard();
}

// Rehearsal: a look-back-only loop over words already marked "mastered" —
// doesn't touch the SM-2 progress rows or the day's reviewed/new counts,
// since it's just a refresher and not part of the paced daily set. It does
// still count as a day's practice for the streak (see markStreakDay() in
// nextCard()). See the state.rehearsalMode branches in nextCard(),
// renderMultipleChoice(), and renderWordOrder() for how grading is skipped.
const REHEARSAL_BATCH = 10;

// Which words have already come up in a rehearsal round today — client-side
// only (like the daily pool/queue caches above), scoped by user + day so it
// resets on its own tomorrow. Lets a round (and "Rehearse more" after it)
// exclude anything already shown today instead of a reshuffle risking the
// same word twice in one day.
function rehearsedTodayKey(userId) {
  return `arabiska_rehearsed_${userId}`;
}

function getRehearsedToday() {
  try {
    const raw = localStorage.getItem(rehearsedTodayKey(state.user.id));
    if (!raw) return new Set();
    const saved = JSON.parse(raw);
    return saved.day === todayStr() ? new Set(saved.itemIds) : new Set();
  } catch {
    return new Set();
  }
}

function markRehearsedToday(itemId) {
  const seen = getRehearsedToday();
  seen.add(itemId);
  localStorage.setItem(
    rehearsedTodayKey(state.user.id),
    JSON.stringify({ day: todayStr(), itemIds: [...seen] })
  );
}

// The dashboard button lands here first rather than jumping straight into a
// round — "normal" (mastered once, via daily practice) and "simple" (mastered
// a second time, inside a rehearsal) are kept as separate pools so the user
// can skip the truly trivial words by default and still dip into them on
// purpose. Counts picked here, not with CSS, so an empty pool's button can be
// hidden outright instead of landing on a dead click. Counts exclude words
// already rehearsed today, so they double as "left to rehearse today".
function openRehearseChoice() {
  const seenToday = getRehearsedToday();
  const normalCount = masteredPool("normal").filter((v) => !seenToday.has(v.id)).length;
  const simpleCount = masteredPool("simple").filter((v) => !seenToday.has(v.id)).length;
  $("#rehearse-normal-btn").hidden = normalCount === 0;
  $("#rehearse-normal-count").textContent = `${normalCount} word${normalCount === 1 ? "" : "s"}`;
  $("#rehearse-simple-btn").hidden = simpleCount === 0;
  $("#rehearse-simple-count").textContent = `${simpleCount} word${simpleCount === 1 ? "" : "s"}`;
  mountMascot("slot-rehearse-choice", "idle");
  show("rehearseChoice");
}

// Sorts every word in the bank into exactly one of four buckets — mirrors
// the same mastered/simple split the rehearse pools use, plus the two
// states that never show up there: not yet mastered, and never seen at all.
function wordBuckets() {
  const simple = [];
  const normal = [];
  const learning = [];
  const unseen = [];
  for (const v of state.vocab) {
    const p = state.progressById[v.id];
    if (!p) unseen.push(v);
    else if (p.mastered) (p.simple ? simple : normal).push(v);
    else learning.push(v);
  }
  return { simple, normal, learning, unseen };
}

// Only the two already-mastered buckets get a move button — "learning" and
// "unseen" words aren't mastered yet, so simple/normal doesn't apply to them.
function wordRowHtml(v, bucket) {
  const moveBtn =
    bucket === "simple"
      ? `<button class="word-move" type="button" data-item="${escapeAttr(v.id)}" data-to="normal">→ Normal</button>`
      : bucket === "normal"
      ? `<button class="word-move" type="button" data-item="${escapeAttr(v.id)}" data-to="simple">→ Simple</button>`
      : "";
  return `
    <div class="search-result">
      <div class="sr-text">
        <div class="sr-ar" dir="rtl">${v.ar_full}</div>
        <div class="sr-en">${v.en}${v.translit ? ` · ${v.translit}` : ""}</div>
      </div>
      <div class="sr-actions">
        ${moveBtn}
        <button class="speak-btn sr-speak" type="button" data-ar="${escapeAttr(v.ar_full)}">🔊</button>
      </div>
    </div>
  `;
}

// A plain <details> per bucket — the "not introduced yet" one especially can
// run into the hundreds, so it stays collapsed by default rather than
// dumping the whole bank onto the screen.
function wordSectionHtml(title, items, bucket, openByDefault) {
  const body = items.length
    ? `<div class="word-list">${items.map((v) => wordRowHtml(v, bucket)).join("")}</div>`
    : `<p class="sub" style="text-align:left; margin-top:10px;">Nothing here yet.</p>`;
  return `
    <details class="word-section" ${openByDefault ? "open" : ""}>
      <summary>${title} <span class="word-count">${items.length}</span></summary>
      ${body}
    </details>
  `;
}

// `preserveOpenState` re-reads which sections are currently expanded before
// rebuilding — used after a move so flipping one word doesn't collapse
// whichever sections the user had opened to find it.
function openMyWords(preserveOpenState) {
  const container = $("#my-words-sections");
  let opens = [true, true, false, false];
  if (preserveOpenState) {
    const current = [...container.querySelectorAll(".word-section")].map((d) => d.open);
    if (current.length === 4) opens = current;
  }
  const { simple, normal, learning, unseen } = wordBuckets();
  container.innerHTML = [
    wordSectionHtml("🌱 Mastered · Simple", simple, "simple", opens[0]),
    wordSectionHtml("📘 Mastered · Normal", normal, "normal", opens[1]),
    wordSectionHtml("📚 Still learning", learning, "learning", opens[2]),
    wordSectionHtml("🆕 Not introduced yet", unseen, "unseen", opens[3]),
  ].join("");
  container.querySelectorAll(".sr-speak").forEach((btn) => {
    btn.addEventListener("click", () => speak(btn.dataset.ar));
  });
  container.querySelectorAll(".word-move").forEach((btn) => {
    btn.addEventListener("click", () => moveWordBucket(btn.dataset.item, btn.dataset.to));
  });
  show("myWords");
}

async function moveWordBucket(itemId, to) {
  await setWordSimple(itemId, to === "simple");
  openMyWords(true);
}

// `scope` defaults to whatever the current round is already using, so
// "Rehearse more" from the done screen continues the same pool instead of
// silently falling back to "normal".
function beginRehearsal(scope) {
  state.rehearsalScope = scope || state.rehearsalScope || "normal";
  const seenToday = getRehearsedToday();
  const pool = masteredPool(state.rehearsalScope).filter((v) => !seenToday.has(v.id));
  state.queue = shuffle(pool).slice(0, REHEARSAL_BATCH);
  state.initialSetPending = false;
  state.rehearsalMode = true;
  renderLevelBadge();
  nextCard();
}

// Marks today's daily_log row as set_completed — the thing computeStreak()
// checks — without touching reviewed/new counts or SM-2 progress. Shared by
// the daily set (via finishInitialSetIfPending) and by finishing a rehearsal
// round, since either one is a real day of practice for streak purposes.
async function markStreakDay() {
  if (state.dailyLog.set_completed) return;
  state.dailyLog.set_completed = true;
  await sb.from("daily_log").upsert({
    user_id: state.user.id,
    day: todayStr(),
    set_completed: true,
  });
}

// Marks today's daily_log row as set_completed once the day's initial batch
// (reviews + new words, including anything requeued after a wrong
// answer — see the `requeue` push in submitRating()) has been fully
// drained. Extra "Keep practicing" rounds afterward don't re-trigger this —
// initialSetPending is already false by the time that button exists.
async function finishInitialSetIfPending() {
  if (!state.initialSetPending) return;
  state.initialSetPending = false;
  await markStreakDay();
}

$("#start-practice-btn").addEventListener("click", beginPractice);
$("#rehearse-btn").addEventListener("click", openRehearseChoice);
$("#rehearse-normal-btn").addEventListener("click", () => beginRehearsal("normal"));
$("#rehearse-simple-btn").addEventListener("click", () => beginRehearsal("simple"));
$("#my-words-btn").addEventListener("click", openMyWords);
$("#my-words-back").addEventListener("click", (e) => {
  e.preventDefault();
  openRehearseChoice();
});
$("#rehearse-choice-back").addEventListener("click", (e) => {
  e.preventDefault();
  renderDashboard();
});
$("#continue-home-btn").addEventListener("click", (e) => {
  e.preventDefault();
  renderDashboard();
});
$("#done-home-btn").addEventListener("click", () => renderDashboard());
$("#rehearse-more-btn").addEventListener("click", () => beginRehearsal());
$("#rehearse-done-btn").addEventListener("click", (e) => {
  e.preventDefault();
  renderDashboard();
});

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- Dictionary search ----------
//
// A plain two-way lookup over the whole vocab bank (not just today's pool or
// what's been reviewed) — type English or Arabic (or the chat-alphabet
// translit) and get whichever side you didn't type. No fuzzy matching beyond
// substring + a startsWith boost, since the bank is small enough (a few
// hundred entries) that this is already fast and good enough. Deliberately
// not an exact-match lookup — the point of the dropdown is that the user
// doesn't have to know a word's exact stored spelling (verb forms especially)
// to find it; a few letters anywhere in the word surfaces it as a suggestion.
const SEARCH_RESULTS_CAP = 8;

function searchVocab(rawQuery) {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const fieldsOf = (v) => [v.en, v.ar, v.ar_full, v.translit];
  const matches = state.vocab.filter((v) =>
    fieldsOf(v).some((f) => f && f.toLowerCase().includes(q))
  );
  matches.sort((a, b) => {
    const starts = (v) => fieldsOf(v).some((f) => f && f.toLowerCase().startsWith(q)) ? 0 : 1;
    return starts(a) - starts(b);
  });
  return matches.slice(0, SEARCH_RESULTS_CAP);
}

function openSearch() {
  $("#search-input").value = "";
  renderSearchResults("");
  show("search");
  $("#search-input").focus();
}

// The dropdown is a floating panel, not inline content — it's only ever
// shown while there's a query to suggest against (see the focus/blur
// listeners below for when it's dismissed).
function renderSearchResults(query) {
  const dropdown = $("#search-results");
  const hintEl = $("#search-hint");
  const q = query.trim();
  if (!q) {
    dropdown.hidden = true;
    dropdown.innerHTML = "";
    hintEl.hidden = false;
    hintEl.textContent = "Search any word in your bank, English or Arabic.";
    return;
  }
  hintEl.hidden = true;
  const matches = searchVocab(q);
  dropdown.hidden = false;
  if (matches.length === 0) {
    dropdown.innerHTML = `<div class="search-empty-row">No matches for "${query}".</div>`;
    return;
  }
  dropdown.innerHTML = matches
    .map(
      (v) => `
        <div class="search-result">
          <div class="sr-text">
            <div class="sr-ar" dir="rtl">${v.ar_full}</div>
            <div class="sr-en">${v.en}${v.translit ? ` · ${v.translit}` : ""}</div>
          </div>
          <button class="speak-btn sr-speak" type="button" data-ar="${escapeAttr(v.ar_full)}">🔊</button>
        </div>
      `
    )
    .join("");
  dropdown.querySelectorAll(".sr-speak").forEach((btn) => {
    btn.addEventListener("click", () => speak(btn.dataset.ar));
  });
}

$("#search-btn").addEventListener("click", openSearch);
$("#search-input").addEventListener("input", (e) => renderSearchResults(e.target.value));
// Refocusing an already-typed query reopens the dropdown; a short delay on
// blur (rather than hiding immediately) gives a tap on a result's speak
// button time to register before the panel disappears out from under it.
$("#search-input").addEventListener("focus", (e) => renderSearchResults(e.target.value));
$("#search-input").addEventListener("blur", () => {
  setTimeout(() => {
    $("#search-results").hidden = true;
  }, 150);
});
$("#search-back").addEventListener("click", (e) => {
  e.preventDefault();
  renderDashboard();
});

// ---------- Card UI ----------
//
// Every item is quizzed, new or not — guessing cold and getting corrected is
// the teaching moment; showing the meaning first would make it trivial.
// Two shapes: tap the right translation (multiple choice, always available —
// the only option for a word seen for the first time), or rebuild a
// multi-word phrase from a shuffled word bank (review only — only for
// phrases, and only once the word's actually been seen before). Audio is
// always an optional extra tap, never required to answer.

const root = $("#exercise-root");
let exerciseDone = false; // guards against double-submit while feedback is showing
// Which exercise type the card currently on screen was rendered as — recorded
// so a wrong answer can force the *same* type on its requeued reappearance
// (see the forcedType stash in submitRating()). Otherwise a hard word-order
// miss could resurface as easy multiple-choice recognition instead.
let currentExerciseType = null;
// Which way a multiple-choice card is quizzing: "ar2en" shows the Arabic and
// asks for the English meaning (the original direction), "en2ar" shows the
// English and asks to pick the matching Arabic. Randomized per card so both
// directions of recognition get practiced; irrelevant for word order, which
// is already English-shown/Arabic-built in one fixed direction.
let currentDirection = null;

function isWordOrderEligible(item) {
  const words = item.ar.trim().split(/\s+/);
  return words.length >= 2 && !item.ar.includes("/");
}

// Vocab `en` fields carry grammar notes and usage asides alongside the
// translation — sometimes the Arabic word itself (e.g. "boy · pl. ⁦ولاد⁩
// wlaad"), sometimes pure English filler (e.g. "I swear, seriously (filler
// for emphasis)"). Fine as a learning aid on its own, but not as a
// multiple-choice option, where only the core translation belongs.
function cleanEn(en) {
  let clean = en;
  // Drop anything after a "·"/"—" separator — grammar tails ("· pl. ⁦ولاد⁩
  // wlaad"), usage asides ("· also 'for ages'"), and idiom explanations
  // ("— let bygones be bygones...") alike. Keeping those in would make the
  // multiple-choice option needlessly long and, for idioms especially, an
  // obvious giveaway next to short single-word distractors. Only split at
  // depth 0 — a few asides use the same dash inside their own parens (e.g.
  // "yoghurt (in the Levant — not milk)"), and splitting there would cut off
  // mid-parenthesis and leave an unclosed "(".
  const sepMatch = clean.match(/ · | — /);
  if (sepMatch) {
    let depth = 0;
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] === "(") depth++;
      else if (clean[i] === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && (clean.startsWith(" · ", i) || clean.startsWith(" — ", i))) {
        clean = clean.slice(0, i);
        break;
      }
    }
  }
  // Parenthetical asides go — grammar markers, usage notes — except a
  // "lit. ..." literal-translation gloss, worth keeping on its own even when
  // the rest of the same parens is filler (e.g. "(polite request, lit. \"God
  // keep you\")" keeps just the gloss), and a bare "(f)"/"(p)" disambiguating
  // which "you" is meant — English doesn't mark that distinction itself, so
  // it has to survive into the option text rather than get discarded as a
  // grammar note (unlike the period-bearing "(f.)"/"(pl.)" adjective-gender
  // markers elsewhere, which stay filler).
  clean = clean.replace(/\s*\(([^()]*)\)/g, (_, inner) => {
    const trimmed = inner.trim();
    if (/^[fp]$/i.test(trimmed)) return ` (${trimmed.toLowerCase()})`;
    const lit = inner.match(/lit\.\s*("(?:[^"\\]|\\.)*"|[^,)]*)/i);
    return lit ? ` (lit. ${lit[1].trim()})` : "";
  });
  clean = clean.replace(/[؀-ۿ⁦-⁩]/g, "");
  clean = clean.replace(/\s{2,}/g, " ").trim();
  // Collapse "/"-separated alternatives left identical once their markers
  // are gone (e.g. "this (m.) / this (f.)" -> "this / this" -> "this").
  const parts = clean.split(" / ").map((p) => p.trim());
  return parts.filter((p, i) => p !== parts[i - 1]).join(" / ");
}

// A short phrase next to three single words (or vice versa) gives the
// answer away by shape alone, without needing any Arabic. Bucket by word
// count and prefer decoys from the correct answer's own bucket, so the
// options are at least superficially comparable; only fall back to the
// rest of the vocab once that bucket runs out of unique candidates.
function wordCount(text) {
  return text.trim().split(/\s+/).length;
}
function lengthBucket(text) {
  const n = wordCount(text);
  return n <= 2 ? "short" : n <= 5 ? "medium" : "long";
}

// Whether the correct answer is in definite ("the x" / "ال‑x") form is
// otherwise a free tell: a decoy in the other form stands out by shape
// alone, without needing to know any Arabic or English. Normalize every
// decoy to match the correct answer's definiteness before it's offered.
function hasDefiniteArticle(text) {
  return /^ال/.test(text) || /^the\s+/i.test(text);
}
// Kinship nouns like "my dad" / "his mother" (Arabic: أبوي / إمه, a possessive
// suffix baked into the noun itself) are already definite without "the"/ال —
// forcing it on produces "the my dad" / "الأبوي". Exempt them instead.
function isPossessiveForm(text) {
  return /^(my|your|his|her|its|our|their)\b/i.test(text);
}
function withDefiniteArticle(text, exempt) {
  if (exempt || hasDefiniteArticle(text)) return text;
  // An indefinite "a"/"an" is the English counterpart of no article at all —
  // swap it for "the" rather than stacking both ("the a courtyard").
  const bare = text.replace(/^(a|an)\s+/i, "");
  return /[؀-ۿ]/.test(bare) ? "ال" + bare : "the " + bare;
}
function withoutDefiniteArticle(text) {
  if (/^ال/.test(text)) return text.slice(2);
  if (/^the\s+/i.test(text)) return text.replace(/^the\s+/i, "");
  return text;
}
function matchDefiniteness(text, correct, exempt) {
  return hasDefiniteArticle(correct) ? withDefiniteArticle(text, exempt) : withoutDefiniteArticle(text);
}

// Same tell, different shape: a handful of items are imperatives ("get up!")
// or questions ("what do you want?") and keep that trailing mark in their
// option text, while almost everything else doesn't — so the mark alone
// would single out the correct option. Normalize decoys to match.
function stripTrailingMark(text) {
  return text.replace(/[!؟?]+\s*$/, "").replace(/\s+$/, "");
}
function trailingMarkClass(text) {
  if (/!\s*$/.test(text)) return "bang";
  if (/[؟?]\s*$/.test(text)) return "question";
  return null;
}
function matchTrailingMark(text, correct) {
  const cls = trailingMarkClass(correct);
  const base = stripTrailingMark(text);
  if (!cls) return base;
  if (cls === "bang") return base + "!";
  return /[؀-ۿ]/.test(base) ? base + "؟" : base + "?";
}
function matchDecoyShape(text, correct, exempt) {
  return matchTrailingMark(matchDefiniteness(text, correct, exempt), correct);
}

// A handful of items carry a finer sub-shape within their part of speech
// that would otherwise give the answer away on sight alone, without needing
// to know any Arabic: verbs by person+tense (verb_form, e.g. "he did" next
// to "I will" / "X!"), the ـي/ـك/ـه… possessive suffixes by their leading
// tatweel (ـ) — visibly unlike any plain word — and the sg←pl / "noun(s)"
// pair-teaching cards by their arrow/"(s)" marker. Numerals are their own
// giveaway too: a digit-string English gloss ("100") next to spelled-out
// function-word options ("before", "also") is identifiable on sight alone —
// the Arabic side doesn't have this problem since these numbers are spelled
// out in Arabic script, not digits, same as every other function word.
// Group by this key before falling back to any same-pos candidate.
function shapeGroupOf(text, pos, verbForm) {
  if (pos === "verb" && verbForm) return "verb:" + verbForm;
  if (pos === "function" && (/^ـ/.test(text) || isPossessiveForm(text))) return "suffix";
  if (pos === "noun" && (/←/.test(text) || /\(s\)/.test(text))) return "pair";
  if (pos === "function" && /^\d/.test(text)) return "number";
  return null;
}

// Ranks decoy candidates into tiers — same shape group (see shapeGroupOf)
// and same length bucket first, down to neither matching — so an item's
// grammatical shape (visibly an adjective, say, or one of the finer groups
// above) doesn't give away the answer by being the only one of its kind
// among the options, on top of the existing length-shape guard.
function pickDecoys(item, count, textOf) {
  const correct = textOf(item);
  const targetBucket = lengthBucket(correct);
  const correctGroup = shapeGroupOf(correct, item.pos, item.verb_form);
  const candidates = state.vocab
    .filter((v) => v.id !== item.id)
    // "the"/ال only ever belongs on a plain noun — forcing it onto a verb,
    // adjective, adverb, phrase, or particle decoy (e.g. "the quickly",
    // "اليلا") is ungrammatical regardless of the correct answer's shape.
    // Possessiveness is a property of the underlying word, not of which
    // language it's displayed in, so check the English gloss even when
    // textOf() returns the Arabic form.
    .map((v) => ({
      text: matchDecoyShape(textOf(v), correct, v.pos !== "noun" || isPossessiveForm(cleanEn(v.en))),
      pos: v.pos,
      verbForm: v.verb_form,
    }))
    .map((c) => ({ ...c, group: shapeGroupOf(c.text, c.pos, c.verbForm) }))
    .filter((c) => c.text !== correct);

  const sameGroup = correctGroup ? (c) => c.group === correctGroup : () => false;

  const tiers = [
    candidates.filter((c) => sameGroup(c) && lengthBucket(c.text) === targetBucket),
    candidates.filter((c) => sameGroup(c) && lengthBucket(c.text) !== targetBucket),
    candidates.filter((c) => c.pos === item.pos && !sameGroup(c) && lengthBucket(c.text) === targetBucket),
    candidates.filter((c) => c.pos === item.pos && !sameGroup(c) && lengthBucket(c.text) !== targetBucket),
    candidates.filter((c) => c.pos !== item.pos && lengthBucket(c.text) === targetBucket),
    candidates.filter((c) => c.pos !== item.pos && lengthBucket(c.text) !== targetBucket),
  ];

  const picked = [];
  const used = new Set();
  for (const tier of tiers) {
    for (const { text } of shuffle(tier)) {
      if (picked.length >= count) break;
      if (!used.has(text)) {
        used.add(text);
        picked.push(text);
      }
    }
  }
  return picked;
}

function pickDistractors(item, count) {
  return pickDecoys(item, count, (v) => cleanEn(v.en));
}

// Same approach as pickDistractors, but for the reverse (English shown,
// pick the matching Arabic) direction — decoys come from other items'
// ar_full text instead of their cleaned English.
function pickArabicDistractors(item, count) {
  return pickDecoys(item, count, (v) => v.ar_full);
}

// Single-word decoys drawn from other items' Arabic, for the word-order bank
// — otherwise the bank holds exactly the right words and ordering is the
// only thing being tested, rather than also recognizing which words belong.
function pickWordDecoys(item, target, count) {
  const pool = [];
  const seen = new Set(target);
  for (const v of state.vocab) {
    if (v.id === item.id) continue;
    for (const w of v.ar.trim().split(/\s+/)) {
      if (!w || seen.has(w)) continue;
      seen.add(w);
      pool.push(w);
    }
  }
  return shuffle(pool).slice(0, count);
}

async function nextCard() {
  if (state.queue.length === 0) {
    state.current = null;
    if (state.rehearsalMode) {
      await markStreakDay();
      renderRehearsalDone();
    } else {
      clearQueueState();
      await finishInitialSetIfPending();
      renderContinuePrompt();
    }
    return;
  }
  state.current = state.queue.shift();
  exerciseDone = false;
  const item = state.current;
  const isNew = !state.progressById[item.id];
  if (state.rehearsalMode) markRehearsedToday(item.id);

  $("#card-book").textContent = state.rehearsalMode ? `🎓 Rehearsal · ${item.book_title}` : item.book_title;
  $("#card-progress").textContent = `${state.queue.length} left`;
  mountMascot("slot-session", "idle");

  const forced = state.forcedType[item.id];
  delete state.forcedType[item.id];
  const useWordOrder = forced ? forced.type === "wordOrder" : !isNew && isWordOrderEligible(item) && Math.random() < 0.5;
  currentExerciseType = useWordOrder ? "wordOrder" : "multipleChoice";
  currentDirection = forced && forced.direction ? forced.direction : Math.random() < 0.5 ? "ar2en" : "en2ar";

  if (useWordOrder) {
    renderWordOrder(item, forced && forced.options);
  } else {
    renderMultipleChoice(item, isNew, currentDirection, forced && forced.options);
  }
  // Rendered after the exercise is built (not before) so state.currentOptions
  // holds the actual materialized options/word-bank — the thing a resume
  // needs to reproduce identically instead of rolling fresh ones.
  if (!state.rehearsalMode) saveQueueState();

  show("session");
}

// Safari (iOS in particular) has a long-standing bug where an utterance with
// no other reference gets garbage-collected mid-speech and simply goes
// silent — holding one here is the documented workaround. Picking an actual
// Arabic voice (when the device has one) also matters: `lang` alone is a
// hint some engines ignore, again failing silently rather than erroring.
let activeUtterance = null;

function pickArabicVoice() {
  const voices = speechSynthesis.getVoices();
  return voices.find((v) => v.lang && v.lang.toLowerCase().startsWith("ar")) || null;
}

function speak(text) {
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = "ar";
  const voice = pickArabicVoice();
  if (voice) utter.voice = voice;
  activeUtterance = utter;
  speechSynthesis.speak(utter);
}

// Voice lists load asynchronously on some browsers — this nudges Safari to
// populate speechSynthesis.getVoices() before the first tap of the speaker
// button needs it.
if ("speechSynthesis" in window) {
  speechSynthesis.getVoices();
  speechSynthesis.addEventListener("voiceschanged", () => speechSynthesis.getVoices());
}

function renderMultipleChoice(item, isNew, direction, forcedOptions) {
  const isReverse = direction === "en2ar";
  const correctText = isReverse ? item.ar_full : cleanEn(item.en);
  // Reuse the exact options saved before a resume rather than rolling fresh
  // distractors, unless that saved set is missing or stale.
  const options =
    forcedOptions && forcedOptions.includes(correctText)
      ? forcedOptions
      : shuffle([correctText, ...(isReverse ? pickArabicDistractors(item, 3) : pickDistractors(item, 3))]);
  state.currentOptions = options;
  const optionClass = isReverse ? "mc-option ar-option" : "mc-option";
  const promptHtml = isReverse
    ? `<div class="en-answer">${cleanEn(item.en)}</div>`
    : `<div class="ar-word" dir="rtl">${item.ar_full}</div>`;

  root.innerHTML = `
    ${isNew ? '<span class="new-badge">NEW</span>' : ""}
    ${promptHtml}
    <button class="speak-btn" type="button" data-action="speak">🔊</button>
    <div class="mc-options">
      ${options.map((opt) => `<button class="${optionClass}" type="button" data-text="${escapeAttr(opt)}" ${isReverse ? 'dir="rtl"' : ""}>${opt}</button>`).join("")}
    </div>
  `;
  root.querySelector('[data-action="speak"]').addEventListener("click", () => speak(item.ar_full));

  root.querySelectorAll(".mc-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (exerciseDone) return;
      exerciseDone = true;
      const correct = btn.dataset.text === correctText;
      root.querySelectorAll(".mc-option").forEach((b) => {
        b.disabled = true;
        if (b.dataset.text === correctText) b.classList.add("correct");
        else if (b === btn) b.classList.add("wrong");
      });
      setMascotMood(correct ? "happy" : "sad", correct ? "happy" : "sad");
      if (state.rehearsalMode) {
        showRehearsalNext();
      } else if (correct) {
        showRatingPrompt();
      } else {
        showNextButton();
      }
    });
  });
}

// A wrong answer stays on screen — correct option highlighted, or correct
// word order revealed — until the user taps Next, instead of auto-advancing,
// so there's a moment to actually register the right answer.
function showNextButton() {
  const wrap = document.createElement("div");
  wrap.innerHTML = `<button class="btn-primary" type="button" style="margin-top:14px;">Next</button>`;
  root.appendChild(wrap);
  wrap.querySelector("button").addEventListener("click", () => submitRating("again"), { once: true });
}

// Rehearsal cards never touch the SM-2 schedule — right or wrong, this just
// advances to the next card without grading (see state.rehearsalMode). The
// "Mastered" button here is a second, deeper tier on top of that: pressing it
// flips `simple` (see markRehearsalSimple below), moving the word into the
// "Simple" rehearsal pool so it stops surfacing in the default "Normal" one.
// Only offered in the "normal" scope — a word already in "Simple" has
// nowhere further to go.
function showRehearsalNext() {
  const offerMastered = state.rehearsalScope !== "simple";
  const wrap = document.createElement("div");
  wrap.innerHTML = offerMastered
    ? `<div class="rate-row">
        <button class="rate-next" type="button" data-rate="next">Next →</button>
        <button class="rate-mastered" type="button" data-rate="mastered">Mastered</button>
      </div>`
    : `<button class="btn-primary" type="button" data-rate="next" style="margin-top:14px;">Next</button>`;
  root.appendChild(wrap);
  wrap.querySelector('[data-rate="next"]').addEventListener("click", () => nextCard(), { once: true });
  const masteredBtn = wrap.querySelector('[data-rate="mastered"]');
  if (masteredBtn) masteredBtn.addEventListener("click", () => markRehearsalSimple(state.current), { once: true });
}

// Shared by the rehearsal "Mastered" button and the My words move buttons —
// both just flip which of the two already-mastered pools a word sits in.
async function setWordSimple(itemId, simple) {
  const row = { ...state.progressById[itemId], simple };
  state.progressById[itemId] = row;
  await sb.from("progress").upsert(row);
}

async function markRehearsalSimple(item) {
  await setWordSimple(item.id, true);
  nextCard();
}

// Wrong answers are unambiguous — just reschedule soon and move on. A correct
// answer only needs one more bit of input: keep this in the normal SRS
// rotation ("Next"), or retire it as permanently known ("Mastered").
function showRatingPrompt() {
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div class="rate-row">
      <button class="rate-next" type="button" data-rate="good">Next →</button>
      <button class="rate-mastered" type="button" data-rate="mastered">Mastered</button>
    </div>
  `;
  root.appendChild(wrap);
  wrap.querySelectorAll("[data-rate]").forEach((btn) => {
    btn.addEventListener("click", () => submitRating(btn.dataset.rate));
  });
}

// A fresh random count each time (3-6) rather than a fixed number, so the
// bank size itself isn't a tell.
function randomDecoyCount() {
  return 3 + Math.floor(Math.random() * 4);
}

// Whether `pool` still contains every word `target` needs — true for a
// forced pool restored from a resume, unless the save predates a vocab
// change and is missing a word the target now requires.
function poolCoversTarget(pool, target) {
  const remaining = pool.slice();
  return target.every((w) => {
    const i = remaining.indexOf(w);
    if (i === -1) return false;
    remaining.splice(i, 1);
    return true;
  });
}

function renderWordOrder(item, forcedPool) {
  const target = item.ar.trim().split(/\s+/);
  // Reuse the exact word bank saved before a resume rather than rolling a
  // fresh one, unless that saved bank is missing or stale.
  const pool =
    forcedPool && poolCoversTarget(forcedPool, target)
      ? forcedPool
      // `pool` keeps each word's position fixed for the whole exercise — only
      // `picked` (which pool slots are already used) changes, so tapping a
      // word never reshuffles the ones still left in the bank.
      : shuffle([...target, ...pickWordDecoys(item, target, randomDecoyCount())]);
  state.currentOptions = pool;
  const picked = new Array(pool.length).fill(false);
  const answer = []; // indices into `pool`, in the order they were tapped

  root.innerHTML = `
    <div class="en-answer">${cleanEn(item.en)}</div>
    <button class="speak-btn" type="button" data-action="speak">🔊</button>
    <div class="order-answer" id="order-answer" dir="rtl"></div>
    <div class="order-bank" id="order-bank" dir="rtl"></div>
    <button class="btn-primary order-check-btn" type="button" id="order-check-btn" disabled>Check</button>
  `;
  root.querySelector('[data-action="speak"]').addEventListener("click", () => speak(item.ar));

  const answerEl = root.querySelector("#order-answer");
  const bankEl = root.querySelector("#order-bank");
  const checkBtn = root.querySelector("#order-check-btn");

  function renderChips() {
    bankEl.innerHTML = pool
      .map((w, i) => {
        const cls = picked[i] ? "word-chip picked" : "word-chip";
        return `<button class="${cls}" type="button" data-idx="${i}" ${picked[i] ? "disabled" : ""}>${w}</button>`;
      })
      .join("");
    answerEl.innerHTML = answer
      .map((poolIdx, i) => `<button class="word-chip in-answer" type="button" data-idx="${i}">${pool[poolIdx]}</button>`)
      .join("");
    checkBtn.disabled = answer.length === 0;

    bankEl.querySelectorAll(".word-chip:not(.picked)").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (exerciseDone) return;
        const idx = Number(chip.dataset.idx);
        picked[idx] = true;
        answer.push(idx);
        renderChips();
      });
    });
    answerEl.querySelectorAll(".word-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (exerciseDone) return;
        const idx = Number(chip.dataset.idx);
        picked[answer[idx]] = false;
        answer.splice(idx, 1);
        renderChips();
      });
    });
  }

  checkBtn.addEventListener("click", () => {
    if (exerciseDone || answer.length === 0) return;
    checkOrder();
  });

  function checkOrder() {
    exerciseDone = true;
    checkBtn.disabled = true;
    const correct = answer.map((i) => pool[i]).join(" ") === target.join(" ");
    answerEl.classList.add(correct ? "correct" : "wrong");
    if (!correct) {
      answerEl.innerHTML = target
        .map((w) => `<span class="word-chip in-answer">${w}</span>`)
        .join("");
    }
    setMascotMood(correct ? "happy" : "sad", correct ? "happy" : "sad");
    if (state.rehearsalMode) {
      if (correct) setTimeout(() => showRehearsalNext(), 400);
      else showRehearsalNext();
    } else if (correct) {
      setTimeout(() => showRatingPrompt(), 400);
    } else {
      showNextButton();
    }
  }

  renderChips();
}

function escapeAttr(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// "Mastered" permanently retires an item as its own flashcard — a way to
// blow through the words that are already far too easy (walla, mar7aba...)
// without waiting on SM-2 to space them out gradually. It still fully
// satisfies the current rep so isWordOrderEligible items keep contributing
// their Arabic to other cards' word banks; only startSession() and the
// continue-prompt pools skip it going forward (see the `mastered` filters
// there).
const MASTERED_INTERVAL_DAYS = 36500; // ~100 years — effectively "never due"

async function submitRating(rating) {
  const item = state.current;
  const prev = state.progressById[item.id];
  const wasNew = !prev;

  let row;
  if (rating === "mastered") {
    row = {
      user_id: state.user.id,
      item_id: item.id,
      repetitions: (prev?.repetitions || 0) + 1,
      ease_factor: Math.max(prev?.ease_factor || 2.5, 2.8),
      interval_days: MASTERED_INTERVAL_DAYS,
      due_at: new Date(Date.now() + MASTERED_INTERVAL_DAYS * 86400000).toISOString(),
      mastered: true,
      last_result: rating,
      last_reviewed_at: new Date().toISOString(),
    };
  } else {
    const result = grade(prev, rating);
    row = {
      user_id: state.user.id,
      item_id: item.id,
      repetitions: result.repetitions,
      ease_factor: result.ease_factor,
      interval_days: result.interval_days,
      due_at: new Date(Date.now() + result.interval_days * 86400000).toISOString(),
      mastered: false,
      last_result: rating,
      last_reviewed_at: new Date().toISOString(),
    };
    if (result.requeue) {
      state.queue.push(item);
      state.forcedType[item.id] = { type: currentExerciseType, direction: currentDirection };
    }
  }
  state.progressById[item.id] = row;

  // fire-and-forget-ish, but we await so a flaky connection doesn't silently drop progress
  await sb.from("progress").upsert(row);

  state.dailyLog.reviewed_items_count += 1;
  if (wasNew) state.dailyLog.new_items_count += 1;
  await sb.from("daily_log").upsert({
    user_id: state.user.id,
    day: todayStr(),
    new_items_count: state.dailyLog.new_items_count,
    reviewed_items_count: state.dailyLog.reviewed_items_count,
  });

  renderLevelBadge();
  nextCard();
}

const EXTRA_REVIEW_BATCH = 10;

// Same day-pool as beginPractice() — so a word that's still unseen or due
// keeps the same shot at showing up in an extra round as it did in the
// initial set. If enough of the pool got mastered mid-day that fewer than
// EXTRA_REVIEW_BATCH remain, the round is just shorter than usual.
function dailyPoolRemaining() {
  return getDailyPool().filter((item) => !state.progressById[item.id]?.mastered);
}

// Today's assigned new words + reviews are a fixed, paced batch — but once
// that's done, there's no reason to force a stop as long as the day's pool
// still has anything left in it.
function renderContinuePrompt() {
  if (dailyPoolRemaining().length === 0) {
    renderDone();
    return;
  }
  $("#continue-reviewed").textContent = state.dailyLog.reviewed_items_count;
  $("#continue-new").textContent = state.dailyLog.new_items_count;
  $("#continue-level").textContent = levelSummaryText();
  mountMascot("slot-continue", "happy");
  setMascotMood("happy", "happy");
  show("continue");
}

$("#continue-more-btn").addEventListener("click", () => {
  state.queue = shuffle(dailyPoolRemaining()).slice(0, EXTRA_REVIEW_BATCH);
  nextCard();
});

function renderRehearsalDone() {
  state.rehearsalMode = false;
  mountMascot("slot-rehearsal-done", "happy");
  setMascotMood("happy", "happy");
  show("rehearsalDone");
}

function renderDone() {
  $("#done-reviewed").textContent = state.dailyLog.reviewed_items_count;
  $("#done-new").textContent = state.dailyLog.new_items_count;
  $("#done-level").textContent = levelSummaryText();
  mountMascot("slot-done", "happy");
  setMascotMood("happy", "happy");
  show("done");
}

// ---------- Boot ----------

handleAuthScreen();
