# Socket Chat

A realtime messaging website built with **HTML, CSS, JavaScript and the native WebSocket API**.

No Socket.IO, no client-side libraries, no build step. The browser's built-in `WebSocket`
object talks to a small `ws` server over the standard WebSocket protocol.

The defining feature: **every incoming message is appended to the page as a new `<p>` paragraph.**
No virtual DOM, no re-render — the server pushes a frame over the socket and the client calls
`appendChild()` with a freshly built `<p>` element.

---

## Quick start

```bash
cd socket-chat
npm install
npm start
```

Open **http://localhost:3000** in two browser tabs, pick a name in each, and type.
Messages appear instantly in both tabs as new paragraphs.

---

## How it works

### Transport

A single raw WebSocket connection per client, upgraded from the same HTTP server that
serves the static files — no extra port, no proxy config.

```
Browser  ──HTTP GET /──▶  Express  ──▶  public/index.html
Browser  ──WS upgrade─▶  ws       ──▶  wss.on("connection")
```

Every frame is a small JSON object with a `type` field:

```json
{ "type": "message", "text": "hello" }
{ "type": "message", "message": { "id": "...", "from": {...}, "text": "hello" } }
```

### Protocol

| `type` | Direction | Purpose |
|---|---|---|
| `hello` | server → client | Connection opened, provisional identity assigned |
| `join` | client → server | Announce display name |
| `welcome` | server → client | Your identity, the roster, and message history |
| `message` | client → server | Send a chat message |
| `message` | server → client | Someone else's message (broadcast) |
| `sent` | server → client | Confirmation of *your* message (exactly-once) |
| `presence` | server → client | Updated roster on join/leave |
| `system` | server → client | "X joined / left the room" |
| `typing` | both ways | Live "Alex is typing…" indicator |
| `ping` / `pong` | both ways | Latency measurement |

**Exactly-once delivery:** the server broadcasts to everyone *except* the sender, then
returns the sender its own copy as `sent`. Each client renders each message once.

**Heartbeat:** the server pings every 30s and terminates sockets that miss a pong, so the
online list doesn't fill with ghosts from half-open connections.

### Client — `public/app.js`

The core function is `createParagraph()`:

```js
function createParagraph(message) {
  const p = document.createElement("p");
  p.className = "para";
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = message.from.name;
  who.style.color = message.from.color;
  const when = document.createElement("span");
  when.className = "when";
  when.textContent = timeOf(message.at);
  p.append(who, document.createTextNode(message.text), when);
  return p;
}
```

`appendParagraph()` builds it, appends it to `#streamInner`, updates the counters, and
scrolls down only if you were already near the bottom.

> Note: `textContent` is used throughout instead of `innerHTML`, so a message can never
> inject markup into the page.

### Reconnection

`ws.onclose` triggers exponential backoff (500ms → 8s max). Messages typed while offline
are queued in an `outbox` and flushed automatically once the socket reopens.

---

## Features

- **Native WebSocket** — the standard browser API, no Socket.IO
- **Appended paragraphs** — each message is its own `<p>` element
- **Exactly-once rendering** — no duplicate echoes
- **Live presence** — see who's online, join/leave notices
- **Typing indicators** — with a 3-second auto-expiry
- **Message history** — replayed on connect, survives refreshes
- **Auto-reconnect** — exponential backoff plus an offline message queue
- **Heartbeat** — dead connections pruned every 30 seconds
- **Your own messages** are highlighted with an accent bar
- **Day dividers** ("Today", "Yesterday", dates)
- **Dark & light themes** — follows your system preference, toggleable, remembered
- **Responsive** — sidebar collapses into a drawer on mobile
- **Auto-growing composer** — Enter sends, Shift+Enter adds a newline
- **Character counter** and disabled send button on empty input

---

## Project structure

```
socket-chat/
├── package.json
├── server.js              # Express + ws WebSocket server
└── public/
    ├── index.html         # Semantic markup
    ├── style.css          # Theme variables, layout, animations
    └── app.js             # WebSocket client + paragraph rendering
```

Dependencies: `express` (static files) and `ws` (WebSocket server). That's it.

---

## Customising

**Change the room name** — edit `#general` in `public/index.html`.

**Change the port** — `PORT=8080 npm start`

**Change user colours** — edit the `PALETTE` array in `server.js`.

**Change message length** — edit `maxlength="1000"` in `index.html` and `MAX_TEXT` in
`server.js` (they should match).

---

## Tech stack

- **Backend:** Node.js, Express 5, `ws` 8
- **Frontend:** Vanilla HTML / CSS / JavaScript, native `WebSocket`
