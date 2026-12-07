/* ==================================================================
   Socket Chat — frontend only
   ------------------------------------------------------------------
   No server, no backend, no dependencies. Everything runs in the
   browser and syncs across tabs/windows of the same origin using
   the BroadcastChannel API.

   Core idea: every incoming message is appended to the DOM as a <p>.

   How "realtime" works without a server:
     • BroadcastChannel  — instant fan-out to every open tab
     • localStorage      — persistence, so a refresh keeps history
     • heartbeat         — each tab pings every 2s so we can show
                           who is currently online
   ================================================================== */

(() => {
  "use strict";

  /* ------------------------------ DOM ------------------------------ */
  const $ = (id) => document.getElementById(id);

  const stream = $("stream");
  const streamInner = $("streamInner");
  const composer = $("composer");
  const input = $("input");
  const sendBtn = $("sendBtn");
  const charCount = $("charCount");
  const onlineCount = $("onlineCount");
  const msgCount = $("msgCount");
  const peopleList = $("peopleList");
  const peopleBadge = $("peopleBadge");
  const meAvatar = $("meAvatar");
  const meName = $("meName");
  const meStatus = $("meStatus");
  const connBadge = $("connBadge");
  const connText = $("connText");
  const typingStrip = $("typingStrip");
  const typingText = $("typingText");
  const overlay = $("overlay");
  const nameForm = $("nameForm");
  const nameInput = $("nameInput");
  const toastEl = $("toast");
  const sidebar = $("sidebar");

  /* ----------------------------- Config ---------------------------- */
  const CHANNEL = "socket-chat:general";
  const LS_MESSAGES = "sc:messages";
  const LS_PEERS = "sc:peers";
  const LS_NAME = "sc:name";
  const LS_THEME = "sc:theme";

  const MAX_HISTORY = 300;
  const MAX_TEXT = 1000;
  const HEARTBEAT_MS = 2000;
  const PEER_TTL_MS = 6000; // consider a tab offline after 6s of silence

  const PALETTE = [
    "#f472b6", "#fb923c", "#facc15", "#4ade80",
    "#34d399", "#22d3ee", "#60a5fa", "#a78bfa",
    "#e879f9", "#f87171",
  ];

  /* ----------------------------- State ----------------------------- */
  let me = null; // { id, name, color }
  let myName = localStorage.getItem(LS_NAME) || "";
  let messages = []; // persisted history
  let peers = new Map(); // id -> { id, name, color, lastSeen }
  let totalMessages = 0;
  let lastDayKey = "";
  let channel = null;
  let heartbeatTimer = null;
  let gcTimer = null;

  const typingPeers = new Map(); // id -> { name, timer }
  const seen = new Set(); // dedupe by message id

  const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const supportsChannel = typeof BroadcastChannel === "function";

  /* ---------------------------- Helpers ---------------------------- */

  const uid = () =>
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const initials = (name) =>
    name.trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase();

  const timeOf = (ts) =>
    new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const dayKey = (ts) => new Date(ts).toDateString();

  function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yest = new Date();
    yest.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === yest.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function pickColor(seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    return PALETTE[hash % PALETTE.length];
  }

  function clean(text) {
    return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove("show"), 2200);
  }

  function nearBottom() {
    return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 140;
  }

  function scrollToBottom(smooth = true) {
    requestAnimationFrame(() => {
      stream.scrollTo({
        top: stream.scrollHeight,
        behavior: smooth && !prefersReduced ? "smooth" : "auto",
      });
    });
  }

  /* -------------------------- Persistence -------------------------- */

  function loadMessages() {
    try {
      const raw = localStorage.getItem(LS_MESSAGES);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.slice(-MAX_HISTORY) : [];
    } catch {
      return [];
    }
  }

  function saveMessages() {
    try {
      localStorage.setItem(LS_MESSAGES, JSON.stringify(messages.slice(-MAX_HISTORY)));
    } catch {
      /* quota exceeded — history is best-effort */
    }
  }

  /* ------------------------ Paragraph maker ------------------------ */

  function ensureDayDivider(ts) {
    const key = dayKey(ts);
    if (key === lastDayKey) return;
    lastDayKey = key;
    const div = document.createElement("div");
    div.className = "day-divider";
    div.textContent = dayLabel(ts);
    streamInner.appendChild(div);
  }

  /** Build the <p> for a chat or system message. */
  function createParagraph(message) {
    const p = document.createElement("p");
    p.className = "para";
    p.dataset.id = message.id;

    if (message.type === "system") {
      p.classList.add("system");
      p.textContent = message.text;
      return p;
    }

    if (me && message.from.id === me.id) p.classList.add("mine");

    const who = document.createElement("span");
    who.className = "who";
    who.textContent = message.from.name;
    who.style.color = message.from.color;

    const when = document.createElement("span");
    when.className = "when";
    when.textContent = timeOf(message.at);

    // textContent — never innerHTML — so messages can't inject markup.
    p.append(who, document.createTextNode(message.text), when);
    return p;
  }

  /** Append a message to the page as a paragraph. */
  function appendParagraph(message, { animate = true, forceScroll = false } = {}) {
    if (!message || !message.id) return false;
    if (seen.has(message.id)) return false;
    seen.add(message.id);

    const stick = forceScroll || nearBottom();
    ensureDayDivider(message.at);

    const p = createParagraph(message);
    if (!animate) p.style.animation = "none";
    else if (message.type === "chat") p.classList.add("flash");

    streamInner.appendChild(p);

    if (message.type === "chat") {
      totalMessages += 1;
      msgCount.textContent = totalMessages;
    }

    if (stick) scrollToBottom();
    return true;
  }

  /* --------------------------- Rendering --------------------------- */

  function renderPeople() {
    const list = [...peers.values()].sort((a, b) => a.joinedAt - b.joinedAt);

    peopleList.textContent = "";
    list.forEach((u) => {
      const li = document.createElement("li");
      li.className = "person";

      const av = document.createElement("span");
      av.className = "avatar";
      av.textContent = initials(u.name);
      av.style.background = u.color;

      const nm = document.createElement("span");
      nm.className = "person-name";
      nm.textContent = u.name;

      li.append(av, nm);

      if (me && u.id === me.id) {
        const tag = document.createElement("span");
        tag.className = "person-you";
        tag.textContent = "you";
        li.appendChild(tag);
      }
      peopleList.appendChild(li);
    });

    peopleBadge.textContent = list.length;
    onlineCount.textContent = list.length;
  }

  function setMe(user) {
    me = user;
    meAvatar.textContent = initials(user.name);
    meAvatar.style.background = user.color;
    meName.textContent = user.name;
    meStatus.textContent = "you're online";
    myName = user.name;
    localStorage.setItem(LS_NAME, myName);
  }

  function setConn(state, text) {
    connBadge.dataset.state = state;
    connText.textContent = text;
  }

  function renderGreeting() {
    if (streamInner.querySelector(".greeting")) return;
    const box = document.createElement("div");
    box.className = "greeting";
    box.innerHTML = `
      <h3>Welcome to #general</h3>
      <p>
        This page has <strong>no backend</strong> — it's pure HTML, CSS and JavaScript.
        Messages are appended as <code>&lt;p&gt;</code> paragraphs and synced to every open
        tab with <code>BroadcastChannel</code>. Open this file in a second tab to watch it work.
      </p>`;
    streamInner.prepend(box);
  }

  /* ---------------------------- Typing ----------------------------- */

  function renderTyping() {
    const names = [...typingPeers.values()].map((v) => v.name);
    if (!names.length) {
      typingStrip.classList.remove("on");
      typingText.textContent = "";
      return;
    }
    typingStrip.classList.add("on");
    typingText.textContent =
      names.length === 1
        ? `${names[0]} is typing…`
        : names.length === 2
        ? `${names[0]} and ${names[1]} are typing…`
        : `${names.length} people are typing…`;
  }

  function peerTyping({ id, name, typing }) {
    if (id === me?.id) return;
    clearTimeout(typingPeers.get(id)?.timer);
    if (typing) {
      const timer = setTimeout(() => {
        typingPeers.delete(id);
        renderTyping();
      }, 3000);
      typingPeers.set(id, { name, timer });
    } else {
      typingPeers.delete(id);
    }
    renderTyping();
  }

  /* -------------------------- Message bus -------------------------- */

  /** Send an event to all other tabs. */
  function post(type, payload = {}) {
    if (!channel) return;
    try {
      channel.postMessage({ type, from: me?.id, ...payload });
    } catch {
      /* channel closed */
    }
  }

  /** Record a chat message, persist it, and render it locally. */
  function commitMessage(message, { broadcast = true } = {}) {
    if (seen.has(message.id)) return false;

    messages.push(message);
    if (messages.length > MAX_HISTORY) messages = messages.slice(-MAX_HISTORY);
    saveMessages();

    appendParagraph(message, { forceScroll: true });

    if (broadcast) post("message", { message });
    return true;
  }

  function handleIncoming(data) {
    if (!data || typeof data.type !== "string") return;
    if (data.from && data.from === me?.id) return; // ignore our own echo

    switch (data.type) {
      case "message": {
        const m = data.message;
        if (!m || seen.has(m.id)) return;
        messages.push(m);
        if (messages.length > MAX_HISTORY) messages = messages.slice(-MAX_HISTORY);
        saveMessages();
        appendParagraph(m);
        break;
      }

      case "typing":
        peerTyping({ id: data.from, name: data.name, typing: data.typing });
        break;

      case "hello":
        // A new tab announced itself — reply so it learns about us.
        announce();
        break;

      case "bye":
        peers.delete(data.from);
        renderPeople();
        break;

      case "ping":
        peers.set(data.from, {
          id: data.from,
          name: data.name,
          color: data.color,
          joinedAt: data.joinedAt || Date.now(),
          lastSeen: Date.now(),
        });
        renderPeople();
        break;

      case "clear":
        messages = [];
        saveMessages();
        streamInner.textContent = "";
        seen.clear();
        lastDayKey = "";
        totalMessages = 0;
        msgCount.textContent = "0";
        renderGreeting();
        break;
    }
  }

  /** Tell the room we exist (and refresh our heartbeat timestamp). */
  function announce() {
    // Refresh our OWN entry too — BroadcastChannel does not echo back to the
    // sender, so without this the GC would eventually drop us from our own list.
    if (me) {
      const self = peers.get(me.id);
      peers.set(me.id, {
        id: me.id,
        name: me.name,
        color: me.color,
        joinedAt: self?.joinedAt || me.joinedAt,
        lastSeen: Date.now(),
      });
    }

    post("ping", {
      name: me.name,
      color: me.color,
      joinedAt: me.joinedAt,
    });
  }

  /* ------------------------- Peer liveness ------------------------- */

  function startHeartbeat() {
    stopHeartbeat();

    announce();
    heartbeatTimer = setInterval(announce, HEARTBEAT_MS);

    gcTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, p] of peers) {
        if (me && id === me.id) continue; // never evict ourselves
        if (now - p.lastSeen > PEER_TTL_MS) {
          peers.delete(id);
          changed = true;
        }
      }
      if (changed) renderPeople();
    }, 1500);
  }

  function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    clearInterval(gcTimer);
  }

  /* ---------------------------- Sending ---------------------------- */

  function send() {
    const text = clean(input.value);
    if (!text) return;

    const message = {
      id: uid(),
      type: "chat",
      text,
      from: { id: me.id, name: me.name, color: me.color },
      at: Date.now(),
    };

    commitMessage(message);

    input.value = "";
    autoGrow();
    updateCounter();
    // Reset the typing state so the next keystroke announces a fresh burst.
    clearTimeout(typingTimer);
    typingSent = false;
    post("typing", { name: me.name, typing: false });
  }

  function autoGrow() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
  }

  function updateCounter() {
    const len = input.value.length;
    charCount.textContent = `${len}/1000`;
    charCount.classList.toggle("show", len > 0);
    charCount.classList.toggle("over", len > 900);
    sendBtn.disabled = len === 0 || !input.value.trim();
  }

  /* ----------------------------- Boot ------------------------------ */

  function start(name) {
    me = {
      id: uid(),
      name,
      color: pickColor(name + Math.random()),
      joinedAt: Date.now(),
    };
    setMe(me);

    // Seed our own presence.
    peers.set(me.id, { ...me, lastSeen: Date.now() });

    // Restore history.
    messages = loadMessages();
    messages.forEach((m) => appendParagraph(m, { animate: false }));
    totalMessages = messages.filter((m) => m.type === "chat").length;
    msgCount.textContent = totalMessages;
    renderGreeting();
    scrollToBottom(false);

    if (supportsChannel) {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (ev) => handleIncoming(ev.data);
      setConn("online", "live");
      meStatus.textContent = "you're online";
      startHeartbeat();
      announce();
    } else {
      // Very old browser: single-tab mode, still fully usable.
      setConn("offline", "single tab");
      meStatus.textContent = "single-tab mode";
      toast("BroadcastChannel unsupported — running solo");
    }

    renderPeople();
  }

  function stop() {
    stopHeartbeat();
    if (channel) {
      try {
        post("bye");
        channel.close();
      } catch {
        /* ignore */
      }
      channel = null;
    }
    peers.clear();
  }

  /* ---------------------------- Events ----------------------------- */

  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    send();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  let typingSent = false;
  let typingTimer = null;
  input.addEventListener("input", () => {
    autoGrow();
    updateCounter();

    if (!me) return;
    if (!typingSent) {
      typingSent = true;
      post("typing", { name: me.name, typing: true });
    }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      typingSent = false;
      post("typing", { name: me.name, typing: false });
    }, 1500);
  });

  nameForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const name =
      nameInput.value.trim().slice(0, 24) ||
      `Guest-${Math.floor(Math.random() * 900 + 100)}`;
    localStorage.setItem(LS_NAME, name);
    overlay.classList.remove("show");
    start(name);
    setTimeout(() => input.focus(), 250);
  });

  $("themeBtn").addEventListener("click", () => {
    const root = document.documentElement;
    const next = root.dataset.theme === "light" ? "dark" : "light";
    root.dataset.theme = next;
    localStorage.setItem(LS_THEME, next);
  });

  $("clearBtn").addEventListener("click", () => {
    if (!confirm("Clear the conversation for every tab?")) return;
    messages = [];
    saveMessages();
    streamInner.textContent = "";
    seen.clear();
    lastDayKey = "";
    totalMessages = 0;
    msgCount.textContent = "0";
    renderGreeting();
    post("clear");
    toast("Conversation cleared");
  });

  $("menuBtn").addEventListener("click", () => sidebar.classList.toggle("open"));

  document.addEventListener("click", (e) => {
    if (
      sidebar.classList.contains("open") &&
      !sidebar.contains(e.target) &&
      !$("menuBtn").contains(e.target)
    ) {
      sidebar.classList.remove("open");
    }
  });

  // Announce departure only on a real unload. `pagehide` also fires when a tab
  // is merely backgrounded on mobile, so we don't treat that as leaving.
  window.addEventListener("beforeunload", stop);

  // Coming back from bfcache: re-announce so peers see us again.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && me) {
      peers.set(me.id, { ...me, lastSeen: Date.now() });
      startHeartbeat();
      renderPeople();
    }
  });

  /* --------------------------- Bootstrap --------------------------- */

  const savedTheme = localStorage.getItem(LS_THEME);
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  else if (window.matchMedia("(prefers-color-scheme: light)").matches)
    document.documentElement.dataset.theme = "light";

  updateCounter();
  input.focus();

  if (myName) {
    nameInput.value = myName;
    start(myName);
  } else {
    overlay.classList.add("show");
    setTimeout(() => nameInput.focus(), 300);
  }
})();
