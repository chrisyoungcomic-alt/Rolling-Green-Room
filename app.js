"use strict";
/* The Rolling Green Room — Comics calling comics.
   Vanilla JS + Supabase (auth, Postgres, realtime).
   Without a filled-in config.js it runs in local demo mode (localStorage only).
   Location is opt-in, area-level (coords rounded to ~1 km), and expires. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

const cfg = window.RGR_CONFIG || {};
const configured =
  typeof cfg.supabaseUrl === "string" &&
  cfg.supabaseUrl.startsWith("https://") &&
  !cfg.supabaseUrl.includes("YOUR-PROJECT") &&
  typeof cfg.supabaseAnonKey === "string" &&
  cfg.supabaseAnonKey.length > 20 &&
  !cfg.supabaseAnonKey.includes("YOUR-SUPABASE");

const sb = configured && window.supabase
  ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey)
  : null;
const DEMO = !sb;

const state = {
  me: null,            // { id, name, email }
  board: [],           // status rows with profile name joined in
  blocked: new Set(),
  dmWith: null,        // { id, name } or null = lobby
  myCoords: null,      // { lat, lng } rounded, only if user opted in this session
  reportTarget: null,
  channel: null,
  people: [],          // all profiles, for the roster under the board
  myContact: null,     // { phone, messenger } on file, or null if none saved
  bathrooms: [],       // clean bathroom reports
  dismissedAlerts: new Set(), // "id:status" the user waved away this session
  seenAlertKeys: null  // null until first load, so old requests don't buzz
};

/* ---------- local demo storage ---------- */
const demoStore = {
  read(key, fallback) {
    try { return JSON.parse(localStorage.getItem("rgr:" + key)) ?? fallback; }
    catch { return fallback; }
  },
  write(key, value) { localStorage.setItem("rgr:" + key, JSON.stringify(value)); }
};

/* ---------- helpers ---------- */
function setMsg(id, text, isError) {
  const el = $(id);
  el.textContent = text || "";
  el.classList.toggle("error", !!isError);
}
function timeAgo(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + "m ago";
  const hrs = Math.round(mins / 60);
  return hrs < 24 ? hrs + "h ago" : Math.round(hrs / 24) + "d ago";
}
function expiresIn(iso) {
  const mins = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (mins <= 0) return "expired";
  if (mins < 60) return "for " + mins + " more min";
  return "for " + Math.round(mins / 60) + " more hr";
}
function milesBetween(a, b) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}
function fail(prefix, error) {
  console.error(prefix, error);
  return prefix + ": " + (error && error.message ? error.message : "something went wrong");
}
/* In-page notice — replaces browser alert() popups, which iPhone/Chrome
   can block and drivers can miss. */
let toastTimer = null;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 12000);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ---------- tabs ---------- */
document.querySelectorAll("#bottomNav button").forEach((btn) => {
  btn.addEventListener("click", () => showTab(btn.dataset.tab));
});
function showTab(name) {
  ["board", "chat", "tips", "bathrooms", "more"].forEach((t) => {
    $("tab-" + t).classList.toggle("hidden", t !== name);
  });
  document.querySelectorAll("#bottomNav button").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === name));
  if (name === "chat") loadMessages();
  if (name === "tips") loadTips();
  if (name === "bathrooms") loadBathrooms();
  if (name === "more") { loadSponsorsAndDeals(); loadBlocks(); }
}

/* ---------- auth ---------- */
$("authForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const mode = event.submitter && event.submitter.dataset.mode;
  const name = $("authName").value.trim();
  const email = $("authEmail").value.trim();
  const password = $("authPassword").value;

  if (DEMO) {
    if (!name) return setMsg("authMsg", "Enter your stage name to try the demo.", true);
    const me = { id: "demo-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, email };
    demoStore.write("me", me);
    return enterApp(me);
  }
  if (!email || !password) return setMsg("authMsg", "Enter your email and password.", true);
  const authBtns = document.querySelectorAll("#authForm button[type=submit]");
  authBtns.forEach(b => { b.disabled = true; });
  setMsg("authMsg", mode === "signup" ? "Creating your free account… please wait." : "Signing in…");
  try {
    if (mode === "signup") {
      if (!name) return setMsg("authMsg", "Enter your stage name so comics know who you are.", true);
      const { data, error } = await sb.auth.signUp({
        email, password,
        options: {
          data: { display_name: name },
          emailRedirectTo: location.origin + location.pathname
        }
      });
      if (error) throw error;
      if (!data.session) {
        setMsg("authMsg", "✅ Account created! Check your email and tap the confirmation link to finish, then come back here and sign in. (Check spam/junk if you don't see it.)");
        return;
      }
    } else {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
    }
    await restoreSession();
  } catch (e) {
    const m = (e && e.message) || "";
    if (/security purposes|after \d+ seconds/i.test(m)) {
      setMsg("authMsg", "✅ We already sent your confirmation email — check your inbox (and spam/junk) and tap the link, then sign in. No need to click again.", false);
    } else if (/already registered|already exists/i.test(m)) {
      setMsg("authMsg", "That email already has an account — tap Sign in instead. If you never confirmed, check your email for the confirmation link.", true);
    } else {
      setMsg("authMsg", fail(mode === "signup" ? "Could not create account" : "Could not sign in", e), true);
    }
  } finally {
    document.querySelectorAll("#authForm button[type=submit]").forEach(b => { b.disabled = false; });
  }
});

$("signOutBtn").addEventListener("click", async () => {
  if (state.channel && sb) sb.removeChannel(state.channel);
  if (DEMO) demoStore.write("me", null);
  else await sb.auth.signOut();
  location.reload();
});

async function restoreSession() {
  if (DEMO) {
    const me = demoStore.read("me", null);
    if (me) enterApp(me);
    return;
  }
  const { data } = await sb.auth.getSession();
  if (!data.session) return;
  const user = data.session.user;
  let name = (user.user_metadata && user.user_metadata.display_name) || "";
  const { data: profile } = await sb.from("profiles")
    .select("display_name").eq("id", user.id).maybeSingle();
  if (profile && profile.display_name) name = profile.display_name;
  if (!name) name = user.email.split("@")[0];
  // Make sure a profile row exists even if the signup trigger was not run.
  await sb.from("profiles").upsert({ id: user.id, display_name: name }, { onConflict: "id" });
  enterApp({ id: user.id, name, email: user.email });
}

async function enterApp(me) {
  state.me = me;
  $("authView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  $("bottomNav").classList.remove("hidden");
  $("meLabel").textContent = "Signed in as " + me.name + (me.email ? " (" + me.email + ")" : "") +
    (DEMO ? " — demo mode" : "");
  await loadBlocks();
  await loadBoard();
  await loadCallRequests();
  subscribeRealtime();
}

/* ---------- status + board ---------- */
$("useLocationBtn").addEventListener("click", () => {
  if (!navigator.geolocation) {
    return setMsg("locationMsg", "This device can't share location — type your city/area instead.", true);
  }
  setMsg("locationMsg", "Getting your general area…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // Round to 2 decimals (~1 km) — area level, never an exact spot.
      state.myCoords = {
        lat: Math.round(pos.coords.latitude * 100) / 100,
        lng: Math.round(pos.coords.longitude * 100) / 100
      };
      $("locationOptIn").checked = true;
      setMsg("locationMsg", "Area saved (rounded, not exact). Add a city label above so comics recognize it.");
    },
    () => setMsg("locationMsg", "Location was not shared. That's fine — type your city/area instead.", true),
    { timeout: 10000, maximumAge: 300000 }
  );
});
$("clearLocationBtn").addEventListener("click", () => {
  state.myCoords = null;
  $("areaLabel").value = "";
  $("locationOptIn").checked = false;
  setMsg("locationMsg", "Location cleared. It won't be shared.");
});

$("statusForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const kind = document.querySelector('input[name="kind"]:checked').value;
  if (kind === "off") return turnStatusOff();
  const hours = Number($("statusHours").value);
  const expires = new Date(Date.now() + hours * 3600000).toISOString();
  const optIn = $("locationOptIn").checked;
  const row = {
    user_id: state.me.id,
    kind,
    route_from: $("routeFrom").value.trim() || null,
    route_to: $("routeTo").value.trim() || null,
    note: $("statusNote").value.trim() || null,
    open_to_meet: $("openToMeet").checked,
    wants_chat: $("wantsChat").checked,
    wants_talk: $("wantsTalk").checked,
    location_opt_in: optIn,
    area_label: optIn ? ($("areaLabel").value.trim() || null) : null,
    lat_rounded: optIn && state.myCoords ? state.myCoords.lat : null,
    lng_rounded: optIn && state.myCoords ? state.myCoords.lng : null,
    location_expires_at: optIn ? expires : null,
    expires_at: expires,
    updated_at: new Date().toISOString()
  };
  try {
    if (DEMO) {
      demoStore.write("myStatus", { ...row, display_name: state.me.name });
    } else {
      const { error } = await sb.from("statuses").upsert(row, { onConflict: "user_id" });
      if (error) throw error;
    }
    setMsg("statusMsg", "You're live as " + kind + " " + expiresIn(expires) + ". Safe travels!");
    await loadBoard();
  } catch (e) { setMsg("statusMsg", fail("Could not post status", e), true); }
});

async function turnStatusOff() {
  try {
    if (DEMO) demoStore.write("myStatus", null);
    else {
      const { error } = await sb.from("statuses").delete().eq("user_id", state.me.id);
      if (error) throw error;
    }
    setMsg("statusMsg", "Status off. You're invisible on the board.");
    await loadBoard();
  } catch (e) { setMsg("statusMsg", fail("Could not turn status off", e), true); }
}
$("statusOffBtn").addEventListener("click", turnStatusOff);
$("refreshBoardBtn").addEventListener("click", loadBoard);
$("boardSearch").addEventListener("input", renderBoard);

async function loadBoard() {
  try {
    if (DEMO) {
      const mine = demoStore.read("myStatus", null);
      state.board = mine && new Date(mine.expires_at) > new Date() ? [mine] : [];
    } else {
      const { data, error } = await sb.from("statuses")
        .select("*, profiles!statuses_user_id_fkey(display_name, home_city)")
        .gt("expires_at", new Date().toISOString())
        .order("updated_at", { ascending: false })
        .limit(200);
      if (error) throw error;
      state.board = (data || []).map((r) => ({
        ...r,
        display_name: (r.profiles && r.profiles.display_name) || "A comic"
      }));
    }
  } catch (e) {
    $("boardList").innerHTML = "<p class='muted'>" + esc(fail("Could not load the board", e)) + "</p>";
    return;
  }
  renderBoard();
  loadPeople();
}

async function loadPeople() {
  const el = $("peopleList");
  if (!el) return;
  try {
    if (DEMO) {
      state.people = [];
      renderPeople();
      return;
    }
    const { data, error } = await sb.from("profiles")
      .select("id, display_name, home_city")
      .order("display_name", { ascending: true })
      .limit(500);
    if (error) throw error;
    state.people = (data || []).filter((p) => !state.blocked.has(p.id));
  } catch (e) {
    el.innerHTML = "<p class='muted'>" + esc(fail("Could not load comics", e)) + "</p>";
    return;
  }
  renderPeople();
}

function renderPeople() {
  const el = $("peopleList");
  if (!el) return;
  if (DEMO) { el.innerHTML = "<p class='muted'>Demo mode: only you.</p>"; return; }
  const liveIds = new Set(state.board.map((r) => r.user_id));
  // Available comics already have a full card above — never list anyone twice.
  const rest = state.people.filter((p) => !liveIds.has(p.id));
  const hide = $("hideUnavailable") && $("hideUnavailable").checked;
  if (hide) {
    el.innerHTML = rest.length
      ? "<p class='muted small'>" + rest.length + " comic" + (rest.length === 1 ? "" : "s") +
        " signed up but not available right now — untick “Hide unavailable comics” to see them.</p>"
      : "<p class='muted small'>Everyone signed up is available now, listed above.</p>";
    return;
  }
  if (!rest.length) {
    el.innerHTML = "<p class='muted'>Everyone signed up is available now, listed above.</p>";
    return;
  }
  el.innerHTML = rest.map((p) => {
    const mine = state.me && p.id === state.me.id;
    return `<article class="comic-card dim">
      <h3>${esc(p.display_name)}${mine ? " (you)" : ""}</h3>
      <p><span class="badge">⚪ Not available now</span>
      ${p.home_city ? `<span class="muted"> · ${esc(p.home_city)}</span>` : ""}</p>
      ${mine ? "" : `<div class="row wrap">
        <button class="btn btn-small" data-act="dm" data-id="${esc(p.id)}" data-name="${esc(p.display_name)}">Message</button>
        <button class="btn btn-small" data-act="call" data-id="${esc(p.id)}" data-name="${esc(p.display_name)}">Request call</button>
      </div>`}
    </article>`;
  }).join("");
}
if ($("hideUnavailable")) $("hideUnavailable").addEventListener("change", renderPeople);

function renderBoard() {
  const q = $("boardSearch").value.trim().toLowerCase();
  const rows = state.board.filter((r) =>
    !state.blocked.has(r.user_id) &&
    (!q || [r.display_name, r.area_label, r.route_from, r.route_to, r.note]
      .join(" ").toLowerCase().includes(q)));
  const countEl = $("boardCount");
  if (countEl) countEl.textContent = rows.length ? rows.length + " available" : "";
  if (!rows.length) {
    $("boardList").innerHTML =
      "<p class='muted'>No comics on the board yet" + (q ? " matching that search" : "") +
      ". Post your status above and be the first — comics calling comics.</p>";
    return;
  }
  $("boardList").innerHTML = rows.map((r) => {
    const mine = r.user_id === state.me.id;
    const locLive = r.location_opt_in && r.area_label &&
      (!r.location_expires_at || new Date(r.location_expires_at) > new Date());
    let distance = "";
    if (state.myCoords && r.lat_rounded != null && r.lng_rounded != null && !mine) {
      distance = " · ~" + milesBetween(state.myCoords, { lat: r.lat_rounded, lng: r.lng_rounded }) + " mi away";
    }
    const route = [r.route_from, r.route_to].filter(Boolean).join(" → ");
    return `<article class="comic-card">
      <h3>${esc(r.display_name)}${mine ? " (you)" : ""}</h3>
      <p>
        <span class="badge ${r.kind === "traveling" ? "traveling" : ""}">${r.kind === "driving" ? "🚗 Driving" : "✈️ Traveling"}</span>
        ${r.open_to_meet ? '<span class="badge meet">🍔 Open to meet</span>' : ""}
        ${r.wants_chat ? '<span class="badge">💬 Chat</span>' : ""}
        ${r.wants_talk ? '<span class="badge">📞 Talk</span>' : ""}
      </p>
      ${locLive ? `<p>📍 ${esc(r.area_label)}${esc(distance)}</p>` : ""}
      ${route ? `<p class="muted">${esc(route)}</p>` : ""}
      ${r.note ? `<p>${esc(r.note)}</p>` : ""}
      <p class="fineprint">Live ${esc(expiresIn(r.expires_at))} · updated ${esc(timeAgo(r.updated_at))}</p>
      ${mine ? "" : `<div class="row wrap">
        <button class="btn btn-small" data-act="dm" data-id="${esc(r.user_id)}" data-name="${esc(r.display_name)}">Message</button>
        <button class="btn btn-small" data-act="meal" data-id="${esc(r.user_id)}" data-name="${esc(r.display_name)}">Meet for a meal</button>
        <button class="btn btn-small" data-act="call" data-id="${esc(r.user_id)}" data-name="${esc(r.display_name)}">Request call</button>
        <button class="btn btn-small btn-ghost" data-act="report" data-id="${esc(r.user_id)}" data-name="${esc(r.display_name)}">Report</button>
        <button class="btn btn-small btn-ghost" data-act="block" data-id="${esc(r.user_id)}" data-name="${esc(r.display_name)}">Block</button>
      </div>`}
    </article>`;
  }).join("");
}

document.addEventListener("click", async (event) => {
  if (!event.target.closest("#boardList, #peopleList")) return;
  const btn = event.target.closest("button[data-act]");
  if (!btn) return;
  const { act, id, name } = btn.dataset;
  if (act === "dm" || act === "meal") {
    openDm(id, name);
    if (act === "meal") $("messageInput").value = "Want to meet up for a meal while we're both around?";
  } else if (act === "call") {
    await requestCall(id, name);
  } else if (act === "report") {
    state.reportTarget = { id, name };
    $("reportTitle").textContent = "Report " + name;
    $("reportDialog").showModal();
  } else if (act === "block") {
    if (confirm("Block " + name + "? You won't see their status or messages.")) {
      await blockUser(id);
    }
  }
});

/* ---------- chat ---------- */
function openDm(id, name) {
  state.dmWith = { id, name };
  $("chatTitle").textContent = "Chat with " + name;
  $("dmLabel").textContent = "Direct message";
  $("dmLabel").classList.remove("hidden");
  showTab("chat");
}
$("lobbyBtn").addEventListener("click", () => {
  state.dmWith = null;
  $("chatTitle").textContent = "Green room chat";
  $("dmLabel").classList.add("hidden");
  loadMessages();
});
document.querySelectorAll(".quick-msg").forEach((b) =>
  b.addEventListener("click", () => { $("messageInput").value = b.dataset.text; $("messageInput").focus(); }));

async function loadMessages() {
  if (!state.me) return;
  let rows = [];
  try {
    if (DEMO) {
      rows = demoStore.read("messages", []).filter((m) =>
        state.dmWith
          ? (m.sender_id === state.me.id && m.recipient_id === state.dmWith.id) ||
            (m.sender_id === state.dmWith.id && m.recipient_id === state.me.id)
          : !m.recipient_id);
    } else {
      let query = sb.from("messages")
        .select("*, profiles!messages_sender_id_fkey(display_name)")
        .order("created_at", { ascending: true }).limit(200);
      query = state.dmWith
        ? query.or(`and(sender_id.eq.${state.me.id},recipient_id.eq.${state.dmWith.id}),and(sender_id.eq.${state.dmWith.id},recipient_id.eq.${state.me.id})`)
        : query.is("recipient_id", null);
      const { data, error } = await query;
      if (error) throw error;
      rows = (data || []).map((m) => ({
        ...m, display_name: (m.profiles && m.profiles.display_name) || "A comic"
      }));
    }
  } catch (e) {
    $("messageList").innerHTML = "<p class='muted'>" + esc(fail("Could not load messages", e)) + "</p>";
    return;
  }
  rows = rows.filter((m) => !state.blocked.has(m.sender_id));
  $("messageList").innerHTML = rows.length ? rows.map((m) => `
    <div class="bubble ${m.sender_id === state.me.id ? "mine" : ""}">
      <span class="who">${esc(m.sender_id === state.me.id ? "You" : (m.display_name || "A comic"))}</span>
      ${esc(m.body)}
      <span class="when">${esc(timeAgo(m.created_at))}</span>
    </div>`).join("")
    : "<p class='muted'>No messages yet. Say hello — comics calling comics.</p>";
  $("messageList").scrollTop = $("messageList").scrollHeight;
}

$("messageForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = $("messageInput").value.trim();
  if (!body) return;
  $("messageInput").value = "";
  try {
    if (DEMO) {
      const all = demoStore.read("messages", []);
      all.push({
        id: Date.now(), sender_id: state.me.id, display_name: state.me.name,
        recipient_id: state.dmWith ? state.dmWith.id : null,
        body, created_at: new Date().toISOString()
      });
      demoStore.write("messages", all);
    } else {
      const { error } = await sb.from("messages").insert({
        sender_id: state.me.id,
        recipient_id: state.dmWith ? state.dmWith.id : null,
        body
      });
      if (error) throw error;
    }
    await loadMessages();
  } catch (e) { alert(fail("Could not send", e)); }
});

/* ---------- call requests + private phone ---------- */
$("savePhoneBtn").addEventListener("click", async () => {
  const phone = $("myPhone").value.trim();
  const messenger = $("myMessenger").value.trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?(m\.me|facebook\.com)\//i, "").replace(/\/$/, "");
  if (!phone && !messenger) return setMsg("savePhoneMsg", "Enter your cell number and/or Messenger username first.", true);
  try {
    if (DEMO) { demoStore.write("myPhone", phone); demoStore.write("myMessenger", messenger); }
    else {
      const { error } = await sb.from("private_contacts")
        .upsert({ user_id: state.me.id, phone: phone || null, messenger: messenger || null }, { onConflict: "user_id" });
      if (error) throw error;
    }
    state.myContact = { phone: phone || null, messenger: messenger || null };
    renderPhoneStatus();
    setMsg("savePhoneMsg", "✅ Saved privately. Shared only with a comic whose call request you accept (or who accepts yours) — they can tap to call or message you on Messenger.");
    toast("✅ Contact info saved privately.");
  } catch (e) { setMsg("savePhoneMsg", fail("Could not save number", e), true); }
});

function renderPhoneStatus() {
  const el = $("phoneStatus");
  const c = state.myContact;
  const hasPhone = !!(c && c.phone);
  if (el) {
    if (hasPhone) {
      el.textContent = "✅ Cell number on file: " + c.phone + " — private until a call is accepted.";
      el.className = "phone-status ok";
    } else if (c && c.messenger) {
      el.textContent = "⚠️ Messenger on file, but no cell number — comics can't ring you. Add your cell below.";
      el.className = "phone-status missing";
    } else {
      el.textContent = "⚠️ No cell number on file — comics can't call you back. Add it below; it stays private until you accept a call.";
      el.className = "phone-status missing";
    }
  }
  const prompt = $("phonePrompt");
  if (prompt) prompt.classList.toggle("hidden", hasPhone);
}
if ($("phonePromptBtn")) $("phonePromptBtn").addEventListener("click", () => {
  showTab("chat");
  $("myPhone").focus();
  $("myPhone").scrollIntoView({ behavior: "smooth", block: "center" });
});

async function requestCall(id, name) {
  // One tap sends it — no confirmation popups to fumble with on the road.
  try {
    if (DEMO) {
      const all = demoStore.read("calls", []);
      all.push({ id: Date.now(), requester_id: state.me.id, recipient_id: id, recipient_name: name, status: "pending", created_at: new Date().toISOString() });
      demoStore.write("calls", all);
    } else {
      const { error } = await sb.from("call_requests")
        .insert({ requester_id: state.me.id, recipient_id: id });
      if (error) throw error;
    }
    toast("📞 Call request sent to " + name + ". Keep this app open — a big banner will appear here the moment they accept. Your number is shared only if they accept.");
    await loadCallRequests();
  } catch (e) { toast(fail("Could not send call request", e)); }
}

async function loadCallRequests() {
  if (!state.me) return;
  let rows = [];
  try {
    if (DEMO) {
      rows = demoStore.read("calls", []);
      state.myContact = { phone: demoStore.read("myPhone", "") || null, messenger: demoStore.read("myMessenger", "") || null };
      if (state.myContact.phone) $("myPhone").value = state.myContact.phone;
      if (state.myContact.messenger) $("myMessenger").value = state.myContact.messenger;
    } else {
      const { data: mine } = await sb.from("private_contacts").select("phone, messenger").eq("user_id", state.me.id).maybeSingle();
      state.myContact = mine || null;
      if (mine) { if (mine.phone) $("myPhone").value = mine.phone; if (mine.messenger) $("myMessenger").value = mine.messenger; }
      const { data, error } = await sb.from("call_requests")
        .select("*").order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      rows = data || [];
      // Resolve names + accepted numbers.
      const ids = [...new Set(rows.flatMap((r) => [r.requester_id, r.recipient_id]))];
      if (ids.length) {
        const { data: profs } = await sb.from("profiles").select("id, display_name").in("id", ids);
        const names = Object.fromEntries((profs || []).map((p) => [p.id, p.display_name]));
        rows.forEach((r) => {
          r.requester_name = names[r.requester_id] || "A comic";
          r.recipient_name = names[r.recipient_id] || "A comic";
        });
      }
      for (const r of rows.filter((x) => x.status === "accepted")) {
        const other = r.requester_id === state.me.id ? r.recipient_id : r.requester_id;
        const { data: contact } = await sb.from("private_contacts")
          .select("phone, messenger").eq("user_id", other).maybeSingle();
        if (contact) { r.other_phone = contact.phone; r.other_messenger = contact.messenger; }
      }
    }
  } catch (e) {
    $("callList").innerHTML = "<p class='muted'>" + esc(fail("Could not load call requests", e)) + "</p>";
    return;
  }
  renderPhoneStatus();
  renderCallAlert(rows);
  $("callList").innerHTML = rows.length ? rows.map((r) => {
    const incoming = r.recipient_id === state.me.id;
    const otherName = incoming ? (r.requester_name || "A comic") : (r.recipient_name || "A comic");
    return `<div class="comic-card">
      <p>${incoming ? "📞 <strong>" + esc(otherName) + "</strong> wants to talk" : "You asked <strong>" + esc(otherName) + "</strong> for a call"}
      · ${esc(r.status)} · ${esc(timeAgo(r.created_at))}</p>
      ${r.status === "accepted" && (r.other_phone || r.other_messenger)
        ? `<p class="muted small">Choose how to reach ${esc(otherName)}:</p><div class="row wrap">
            ${r.other_phone ? `<a class="btn btn-primary" href="tel:${esc(String(r.other_phone).replace(/[^0-9+]/g, ""))}">📞 Call ${esc(r.other_phone)} now</a>
            <a class="btn btn-small" href="sms:${esc(String(r.other_phone).replace(/[^0-9+]/g, ""))}">💬 Text</a>` : ""}
            ${r.other_messenger ? `<a class="btn btn-small btn-primary" href="https://m.me/${esc(r.other_messenger)}" target="_blank" rel="noopener">💬 Messenger</a>` : ""}
          </div>`
        : r.status === "accepted" ? "<p class='muted small'>Accepted — they haven't saved contact info yet. Message them in the app instead.</p>" : ""}
      ${incoming && r.status === "pending" ? `<div class="row">
        <button class="btn btn-small btn-primary" data-call="accepted" data-id="${esc(r.id)}">Accept &amp; share my contact info</button>
        <button class="btn btn-small btn-ghost" data-call="declined" data-id="${esc(r.id)}">Decline</button>
      </div>` : ""}
    </div>`;
  }).join("") : "<p class='muted small'>No call requests yet. Use “Request call” on a comic's board card.</p>";
}

/* Big, hard-to-miss in-page banner for call requests and approvals.
   This replaces relying on browser popups or a small note on the page:
   realtime reloads call requests, so this appears on its own. */
function renderCallAlert(rows) {
  const el = $("callAlert");
  if (!el || !state.me) return;
  const fresh = (r) => !state.dismissedAlerts.has(r.id + ":" + r.status);
  const incoming = rows.find((r) => r.recipient_id === state.me.id && r.status === "pending" && fresh(r));
  const approved = rows.find((r) => r.status === "accepted" && fresh(r) &&
    new Date(r.created_at) > new Date(Date.now() - 24 * 3600000));
  const waiting = rows.find((r) => r.requester_id === state.me.id && r.status === "pending" && fresh(r));

  // Buzz once when a genuinely new request/approval shows up (not on first load).
  const keys = new Set(rows
    .filter((r) => (r.recipient_id === state.me.id && r.status === "pending") || r.status === "accepted")
    .map((r) => r.id + ":" + r.status));
  if (state.seenAlertKeys && [...keys].some((k) => !state.seenAlertKeys.has(k))) {
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  }
  state.seenAlertKeys = keys;

  let html = "";
  if (incoming) {
    const name = incoming.requester_name || "A comic";
    html = `<h2>📞 ${esc(name)} wants to talk!</h2>
      <p>Accept and your contact info is shared with ${esc(name)} only, so you can call each other.</p>
      <div class="row">
        <button class="btn btn-call-now" type="button" data-call="accepted" data-id="${esc(incoming.id)}">✅ Accept call</button>
        <button class="btn btn-ghost" type="button" data-call="declined" data-id="${esc(incoming.id)}">Decline</button>
      </div>`;
  } else if (approved) {
    const incoming2 = approved.recipient_id === state.me.id;
    const name = incoming2 ? (approved.requester_name || "A comic") : (approved.recipient_name || "A comic");
    const tel = approved.other_phone ? String(approved.other_phone).replace(/[^0-9+]/g, "") : "";
    html = `<h2>✅ ${esc(name)} approved your call!</h2>
      ${approved.other_phone
        ? `<p>Tap the big button to ring ${esc(name)} now.</p>
           <div class="row">
             <a class="btn btn-call-now" href="tel:${esc(tel)}">📞 Call ${esc(approved.other_phone)} now</a>
             <a class="btn" href="sms:${esc(tel)}">💬 Text</a>
             ${approved.other_messenger ? `<a class="btn" href="https://m.me/${esc(approved.other_messenger)}" target="_blank" rel="noopener">💬 Messenger</a>` : ""}
             <button class="btn btn-ghost" type="button" data-dismiss="${esc(approved.id)}:${esc(approved.status)}">Later</button>
           </div>`
        : approved.other_messenger
          ? `<p>${esc(name)} shared Messenger instead of a number.</p>
             <div class="row">
               <a class="btn btn-call-now" href="https://m.me/${esc(approved.other_messenger)}" target="_blank" rel="noopener">💬 Message on Messenger</a>
               <button class="btn btn-ghost" type="button" data-dismiss="${esc(approved.id)}:${esc(approved.status)}">Later</button>
             </div>`
          : `<p>${esc(name)} accepted but hasn't saved contact info yet — message them in the app (Chat tab).</p>
             <div class="row"><button class="btn btn-ghost" type="button" data-dismiss="${esc(approved.id)}:${esc(approved.status)}">Got it</button></div>`}`;
  } else if (waiting) {
    const name = waiting.recipient_name || "that comic";
    html = `<h2>⏳ Waiting on ${esc(name)}…</h2>
      <p>Your call request is sent. Keep this app open — this banner will turn into a big “Call now” button the moment ${esc(name)} accepts. No need to keep tapping.</p>
      <div class="row"><button class="btn btn-ghost" type="button" data-dismiss="${esc(waiting.id)}:${esc(waiting.status)}">Hide for now</button></div>`;
  }
  el.innerHTML = html;
  el.classList.toggle("hidden", !html);
  document.title = html
    ? "📞 " + (incoming ? "Call request!" : approved ? "Call approved!" : "Waiting on a call…") + " — The Rolling Green Room"
    : "The Rolling Green Room — Comics calling comics.";
}
document.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-dismiss]");
  if (!btn) return;
  state.dismissedAlerts.add(btn.dataset.dismiss);
  loadCallRequests();
});

async function handleCallAction(event) {
  const btn = event.target.closest("button[data-call]");
  if (!btn) return;
  try {
    if (DEMO) {
      const all = demoStore.read("calls", []);
      const row = all.find((r) => String(r.id) === btn.dataset.id);
      if (row) row.status = btn.dataset.call;
      demoStore.write("calls", all);
    } else {
      const { error } = await sb.from("call_requests")
        .update({ status: btn.dataset.call, updated_at: new Date().toISOString() })
        .eq("id", btn.dataset.id);
      if (error) throw error;
    }
    toast(btn.dataset.call === "accepted"
      ? "✅ Call accepted — contact info shared. Tap the big Call now button up top."
      : "Call request declined.");
    await loadCallRequests();
  } catch (e) { toast(fail("Could not update call request", e)); }
}
$("callList").addEventListener("click", handleCallAction);
$("callAlert").addEventListener("click", handleCallAction);

/* ---------- travel tips ---------- */
$("tipForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const row = {
    author_id: state.me.id,
    title: $("tipTitle").value.trim(),
    city: $("tipCity").value.trim() || null,
    state: $("tipState").value.trim() || null,
    category: $("tipCategory").value,
    body: $("tipBody").value.trim()
  };
  try {
    if (DEMO) {
      const all = demoStore.read("tips", []);
      all.unshift({ ...row, id: Date.now(), display_name: state.me.name, created_at: new Date().toISOString() });
      demoStore.write("tips", all);
    } else {
      const { error } = await sb.from("travel_tips").insert(row);
      if (error) throw error;
    }
    event.target.reset();
    setMsg("tipMsg", "Tip posted. Thanks for helping the next comic through town.");
    await loadTips();
  } catch (e) { setMsg("tipMsg", fail("Could not post tip", e), true); }
});

async function loadTips() {
  if (!state.me) return;
  let rows = [];
  try {
    if (DEMO) rows = demoStore.read("tips", []);
    else {
      const { data, error } = await sb.from("travel_tips")
        .select("*, profiles!travel_tips_author_id_fkey(display_name)")
        .order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      rows = (data || []).map((t) => ({
        ...t, display_name: (t.profiles && t.profiles.display_name) || "A comic"
      }));
    }
  } catch (e) {
    $("tipList").innerHTML = "<p class='muted'>" + esc(fail("Could not load tips", e)) + "</p>";
    return;
  }
  rows = rows.filter((t) => !state.blocked.has(t.author_id));
  $("tipList").innerHTML = rows.length ? rows.map((t) => `
    <article class="tip-card">
      <h3>${esc(t.title)}</h3>
      <p class="muted small">${esc(t.category)}${t.city ? " · " + esc(t.city) + (t.state ? ", " + esc(t.state) : "") : ""}
        · by ${esc(t.display_name || "A comic")} · ${esc(timeAgo(t.created_at))}</p>
      <p>${esc(t.body)}</p>
    </article>`).join("")
    : "<p class='muted'>No travel tips yet. Post the first good-food or cheap-gas find.</p>";
}

/* ---------- clean bathrooms ---------- */
/* Comics report good clean bathrooms / road stops. Place is only what the
   reporter types — no user location is required or stored. Signed-in only
   (RLS on public.bathroom_reports); reporters can delete their own. */
function bathTableMissing(e) {
  const m = ((e && (e.code + " " + e.message)) || "").toLowerCase();
  return m.includes("42p01") || m.includes("pgrst205") || m.includes("bathroom_reports") && (m.includes("does not exist") || m.includes("not find") || m.includes("schema cache"));
}
const BATH_SETUP_MSG = "🚻 Clean bathrooms is almost ready — the database table still needs to be created in Supabase (one SQL paste). Reports will work right after that.";

$("bathForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const ratingEl = document.querySelector('input[name="bathRating"]:checked');
  const row = {
    reporter_id: state.me.id,
    place_name: $("bathPlace").value.trim(),
    town: $("bathTown").value.trim(),
    state: $("bathState").value.trim() || null,
    highway_exit: $("bathHighway").value.trim() || null,
    clean_rating: ratingEl ? Number(ratingEl.value) : 5,
    feels_safe_night: $("bathSafe").checked,
    open_late: $("bathOpenLate").checked,
    easy_parking: $("bathParking").checked,
    buy_something_first: $("bathBuyFirst").checked,
    note: $("bathNote").value.trim() || null
  };
  if (!row.place_name || !row.town) return setMsg("bathMsg", "Add the place name and town.", true);
  try {
    if (DEMO) {
      const all = demoStore.read("bathrooms", []);
      all.unshift({ ...row, id: Date.now(), display_name: state.me.name, created_at: new Date().toISOString() });
      demoStore.write("bathrooms", all);
    } else {
      const { error } = await sb.from("bathroom_reports").insert(row);
      if (error) throw error;
    }
    event.target.reset();
    const five = document.querySelector('input[name="bathRating"][value="5"]');
    if (five) five.checked = true;
    setMsg("bathMsg", "Posted — thanks for looking out for the next comic through town. 🚻");
    toast("🚻 Clean bathroom posted. Thanks!");
    await loadBathrooms();
  } catch (e) {
    setMsg("bathMsg", bathTableMissing(e) ? BATH_SETUP_MSG : fail("Could not post report", e), true);
  }
});

async function loadBathrooms() {
  if (!state.me) return;
  try {
    if (DEMO) state.bathrooms = demoStore.read("bathrooms", []);
    else {
      const { data, error } = await sb.from("bathroom_reports")
        .select("*, profiles!bathroom_reports_reporter_id_fkey(display_name)")
        .order("created_at", { ascending: false }).limit(200);
      if (error) throw error;
      state.bathrooms = (data || []).map((b) => ({
        ...b, display_name: (b.profiles && b.profiles.display_name) || "A comic"
      }));
    }
  } catch (e) {
    $("bathList").innerHTML = "<p class='muted'>" + esc(bathTableMissing(e) ? BATH_SETUP_MSG : fail("Could not load clean bathrooms", e)) + "</p>";
    return;
  }
  renderBathrooms();
}

function renderBathrooms() {
  const q = ($("bathSearch").value || "").trim().toLowerCase();
  const sort = $("bathSort").value;
  let rows = state.bathrooms.filter((b) => !state.blocked.has(b.reporter_id));
  if (q) rows = rows.filter((b) =>
    [b.place_name, b.town, b.state, b.highway_exit, b.note]
      .filter(Boolean).join(" ").toLowerCase().includes(q));
  rows = [...rows].sort((a, b) => {
    if (sort === "cleanest") return (b.clean_rating - a.clean_rating) || (new Date(b.created_at) - new Date(a.created_at));
    if (sort === "safest") return ((b.feels_safe_night ? 1 : 0) - (a.feels_safe_night ? 1 : 0)) || (b.clean_rating - a.clean_rating) || (new Date(b.created_at) - new Date(a.created_at));
    return new Date(b.created_at) - new Date(a.created_at);
  });
  $("bathList").innerHTML = rows.length ? rows.map((b) => {
    const badges = [
      b.feels_safe_night ? '<span class="badge meet">🌙 Feels safe at night</span>' : "",
      b.open_late ? '<span class="badge">🕐 Open late</span>' : "",
      b.easy_parking ? '<span class="badge">🅿️ Easy parking</span>' : "",
      b.buy_something_first ? '<span class="badge traveling">🛒 Buy something first</span>' : ""
    ].join("");
    const where = [b.town + (b.state ? ", " + b.state : ""), b.highway_exit].filter(Boolean).join(" · ");
    return `
    <article class="bath-card">
      <h3>${esc(b.place_name)}</h3>
      <p class="bath-stars" aria-label="Clean rating ${esc(b.clean_rating)} of 5">${"⭐".repeat(Math.max(1, Math.min(5, b.clean_rating || 1)))}</p>
      <p class="muted small">${esc(where)} · reported by ${esc(b.display_name || "A comic")} · ${esc(timeAgo(b.created_at))}</p>
      ${badges ? `<p class="bath-badges">${badges}</p>` : ""}
      ${b.note ? `<p>${esc(b.note)}</p>` : ""}
      ${state.me && b.reporter_id === state.me.id ? `<button class="btn btn-small btn-ghost" type="button" data-bath-delete="${esc(b.id)}">Delete my report</button>` : ""}
    </article>`;
  }).join("")
    : "<p class='muted'>" + (q ? "No stops match that search yet." : "No clean bathrooms reported yet. Post the first good stop below. 🚻") + "</p>";
}
$("bathSearch").addEventListener("input", renderBathrooms);
$("bathSort").addEventListener("change", renderBathrooms);
$("refreshBathBtn").addEventListener("click", loadBathrooms);
$("bathList").addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-bath-delete]");
  if (!btn) return;
  btn.disabled = true;
  try {
    if (DEMO) {
      demoStore.write("bathrooms", demoStore.read("bathrooms", []).filter((b) => String(b.id) !== btn.dataset.bathDelete));
    } else {
      const { error } = await sb.from("bathroom_reports").delete().eq("id", btn.dataset.bathDelete);
      if (error) throw error;
    }
    toast("Report deleted.");
    await loadBathrooms();
  } catch (e) { btn.disabled = false; toast(fail("Could not delete report", e)); }
});

/* ---------- sponsors, deals, tip jar ---------- */
async function loadSponsorsAndDeals() {
  if (DEMO) return; // placeholders in the HTML stay as-is
  try {
    const { data: sponsors } = await sb.from("sponsors")
      .select("*").eq("active", true).order("sort_order").limit(5);
    if (sponsors && sponsors.length) {
      $("sponsorList").innerHTML = sponsors.map((s) => `
        <p><strong>${esc(s.name)}</strong>${s.tagline ? " — " + esc(s.tagline) : ""}
        ${s.url ? `<br><a href="${esc(s.url)}" target="_blank" rel="noopener">Visit sponsor</a>` : ""}</p>`).join("");
    }
    const { data: deals } = await sb.from("local_deals")
      .select("*").eq("active", true).order("created_at", { ascending: false }).limit(20);
    const live = (deals || []).filter((d) => !d.expires_at || new Date(d.expires_at) > new Date());
    if (live.length) {
      $("dealList").innerHTML = live.map((d) => `
        <div class="comic-card">
          <h3>${esc(d.business_name)}</h3>
          <p class="muted small">${esc([d.city, d.state].filter(Boolean).join(", "))}</p>
          <p>${esc(d.offer_text)}</p>
          ${d.url ? `<p><a href="${esc(d.url)}" target="_blank" rel="noopener">Details</a></p>` : ""}
        </div>`).join("");
    }
  } catch (e) { console.error("sponsors/deals", e); }
}

$("pledgeForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const dollars = Number($("pledgeAmount").value);
  if (!dollars || dollars < 1) return setMsg("pledgeMsg", "Enter an amount of $1 or more.", true);
  try {
    if (DEMO) {
      const all = demoStore.read("pledges", []);
      all.push({ amount_cents: Math.round(dollars * 100), note: $("pledgeNote").value.trim(), created_at: new Date().toISOString() });
      demoStore.write("pledges", all);
    } else {
      const { error } = await sb.from("tip_pledges").insert({
        from_user_id: state.me.id,
        amount_cents: Math.round(dollars * 100),
        note: $("pledgeNote").value.trim() || null
      });
      if (error) throw error;
    }
    setMsg("pledgeMsg", "Pledge recorded — thank you! No charge was made; real tips turn on later.");
    event.target.reset();
    $("pledgeAmount").value = 5;
  } catch (e) { setMsg("pledgeMsg", fail("Could not record pledge", e), true); }
});

/* ---------- report / block ---------- */
$("reportCancel").addEventListener("click", () => $("reportDialog").close());
$("reportForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.reportTarget) return;
  try {
    if (DEMO) {
      const all = demoStore.read("reports", []);
      all.push({ reported: state.reportTarget, reason: $("reportReason").value, details: $("reportDetails").value });
      demoStore.write("reports", all);
    } else {
      const { error } = await sb.from("reports").insert({
        reporter_id: state.me.id,
        reported_user_id: state.reportTarget.id,
        reason: $("reportReason").value,
        details: $("reportDetails").value.trim() || null
      });
      if (error) throw error;
    }
    $("reportDialog").close();
    alert("Report sent. Thanks for keeping the green room safe.");
  } catch (e) { alert(fail("Could not send report", e)); }
});

async function blockUser(id) {
  try {
    if (DEMO) {
      const all = demoStore.read("blocks", []);
      if (!all.includes(id)) all.push(id);
      demoStore.write("blocks", all);
    } else {
      const { error } = await sb.from("blocks")
        .upsert({ blocker_id: state.me.id, blocked_id: id }, { onConflict: "blocker_id,blocked_id" });
      if (error) throw error;
    }
    state.blocked.add(id);
    renderBoard();
    loadBlocks();
  } catch (e) { alert(fail("Could not block", e)); }
}

async function loadBlocks() {
  if (!state.me) return;
  let rows = [];
  try {
    if (DEMO) {
      rows = demoStore.read("blocks", []).map((id) => ({ blocked_id: id, display_name: id }));
    } else {
      const { data, error } = await sb.from("blocks")
        .select("blocked_id, profiles!blocks_blocked_id_fkey(display_name)")
        .eq("blocker_id", state.me.id);
      if (error) throw error;
      rows = (data || []).map((b) => ({
        blocked_id: b.blocked_id,
        display_name: (b.profiles && b.profiles.display_name) || "A comic"
      }));
    }
  } catch (e) { console.error("blocks", e); return; }
  state.blocked = new Set(rows.map((r) => r.blocked_id));
  $("blockList").innerHTML = rows.length ? rows.map((r) => `
    <div class="row space-between"><span>${esc(r.display_name)}</span>
      <button class="btn btn-small btn-ghost" data-unblock="${esc(r.blocked_id)}">Unblock</button></div>`).join("")
    : "<p class='muted small'>You haven't blocked anyone.</p>";
}
$("blockList").addEventListener("click", async (event) => {
  const btn = event.target.closest("button[data-unblock]");
  if (!btn) return;
  const id = btn.dataset.unblock;
  try {
    if (DEMO) demoStore.write("blocks", demoStore.read("blocks", []).filter((x) => x !== id));
    else {
      const { error } = await sb.from("blocks").delete()
        .eq("blocker_id", state.me.id).eq("blocked_id", id);
      if (error) throw error;
    }
    state.blocked.delete(id);
    await loadBlocks();
    renderBoard();
  } catch (e) { alert(fail("Could not unblock", e)); }
});

/* ---------- realtime ---------- */
function subscribeRealtime() {
  if (DEMO || state.channel) return;
  state.channel = sb.channel("rgr-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "statuses" }, () => loadBoard())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, () => {
      if (!$("tab-chat").classList.contains("hidden")) loadMessages();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "call_requests" }, () => loadCallRequests())
    .subscribe();
}

/* ---------- PWA install + service worker ---------- */
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  $("installBtn").classList.remove("hidden");
});
$("installBtn").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $("installBtn").classList.add("hidden");
});
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch((e) => console.error("SW", e));
  });
}

/* ---------- boot ---------- */
if (DEMO) {
  const banner = $("modeBanner");
  banner.textContent = "Demo mode: no backend connected yet, so data stays in this browser. " +
    "Add config.js (see README) to go live for the beta.";
  banner.classList.remove("hidden");
}
if (/type=(signup|email)/.test(location.hash)) {
  setTimeout(() => setMsg("authMsg", "✅ Email confirmed — welcome! You're signed in, or sign in below to get started."), 400);
}
restoreSession();


/* ---------- talk-to-text (voice dictation) ---------- */
(function setupDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  document.querySelectorAll(".mic-btn").forEach((btn) => {
    if (!SR) {
      btn.addEventListener("click", () =>
        alert("Talk-to-text isn't supported in this browser. Try Chrome, or use your keyboard's microphone key."));
      return;
    }
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.mic);
      if (!target) return;
      const rec = new SR();
      rec.lang = "en-US";
      rec.interimResults = true;
      rec.continuous = false;
      const original = btn.textContent;
      const baseText = target.value ? target.value.replace(/\s+$/, "") + " " : "";
      btn.textContent = "🔴 Listening… tap to stop";
      btn.disabled = false;
      let stopped = false;
      btn.onclick = () => { stopped = true; try { rec.stop(); } catch {} };
      rec.onresult = (event) => {
        let text = "";
        for (const result of event.results) text += result[0].transcript;
        target.value = (baseText + text).slice(0, target.maxLength > 0 ? target.maxLength : undefined);
        target.dispatchEvent(new Event("input", { bubbles: true }));
      };
      rec.onerror = (event) => {
        if (event.error !== "aborted" && event.error !== "no-speech") {
          alert("Dictation stopped: " + event.error + ". Check microphone permission and try again.");
        }
      };
      rec.onend = () => {
        btn.textContent = original;
        btn.onclick = null;
        target.focus();
      };
      try { rec.start(); } catch { btn.textContent = original; }
    });
  });
})();
