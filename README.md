<p align="center">
  <img src="./assets/carmentis.svg" alt="Carmentis" width="220" />
</p>

<h1 align="center">Carmentis Relay Client</h1>

<p align="center">
  A TypeScript client for the Carmentis Relay service with end-to-end AEAD encryption.
</p>

---

## Why?

The Carmentis Relay lets two peers exchange messages through a relay server **without
trusting that server with their data**. One peer (the **Initiator**) creates a session
and generates a symmetric key; the other peer (the **Responder**) joins using the same
session id and key. Every message is encrypted with **AES-256-GCM** before it leaves the
client, so the relay only ever sees ciphertext.

- 🔒 **End-to-end encrypted** — AES-256-GCM (AEAD) authenticated encryption. The relay never sees plaintext.
- 🔁 **Real-time** — bidirectional messaging over Socket.IO (WebSocket).
- 📬 **Reliable** — messages are queued by the relay until the recipient acknowledges them: nothing is lost if a peer is not connected yet or temporarily offline, and duplicates are filtered out.
- ♻️ **Resumable** — the client reconnects and resumes the session automatically after a network failure, and a session can be saved and resumed after an application restart.
- 🌐 **Universal** — runs in Node.js (via the built-in `crypto` module) and in the browser (via the Web Crypto API), with no code changes.
- 📦 **Drop-in browser build** — a single self-contained `<script>` file with all dependencies bundled.
- 🧩 **Typed** — generic message types so `send`/`onMessage` are type-safe.

## How it works

```
  Initiator                         Relay server                       Responder
     │                                   │                                  │
     │  POST /session/create             │                                  │
     ├──────────────────────────────────▶                                  │
     │  { sessionId }                    │                                  │
     ◀──────────────────────────────────┤                                  │
     │  generate AEAD key (local)        │                                  │
     │                                   │   share sessionId + key          │
     │ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─▶│ (out of band)
     │  init (socket)                    │   join (socket)                  │
     ├──────────────────────────────────▶◀─────────────────────────────────┤
     │      encrypted message  ───────▶  relay  ───────▶  encrypted message │
     ◀──────────────────────────────────────────────────────────────────────▶
```

The session id is created by the relay; the AEAD key is generated **locally** by the
Initiator and shared with the Responder over a channel of your choosing (QR code, link,
etc.). The key never touches the relay.

> This client requires a relay supporting session resumption and message
> acknowledgements (resume tokens, `ack`, `resume`). Both peers must use this version.

## Installation

```bash
npm install @cmts-dev/carmentis-relay-client
# or
pnpm add @cmts-dev/carmentis-relay-client
# or
yarn add @cmts-dev/carmentis-relay-client
```

### Claude Code skill

The package ships a [Claude Code skill](https://docs.claude.com/en/docs/claude-code/skills)
that teaches Claude how to integrate the client correctly (handler order, acknowledgements,
`close()` vs `disconnect()`, resuming after a restart…). To enable it in your project:

```bash
mkdir -p .claude/skills
cp -r node_modules/@cmts-dev/carmentis-relay-client/skills/carmentis-relay-client .claude/skills/
```

## Usage

### Node.js / bundlers (ESM & CommonJS)

```ts
import { Initiator, Responder } from "@cmts-dev/carmentis-relay-client";

const relayUrl = "https://relay.example.com";

// ── Initiator: create a session and obtain the key ──────────────────────────
const initiator = await Initiator.createSession(relayUrl);

console.log("Session id:", initiator.getSessionId());
console.log("AEAD key:  ", initiator.getKey()); // share these with the responder

initiator
  .onMessage((msg) => console.log("[initiator] received:", msg))
  .onError((err) => console.error("[initiator] error:", err))
  .onClose(() => console.log("[initiator] closed"));

await initiator.init();
// Can be sent before the responder joins: the relay queues it.
await initiator.send("Hello from the initiator!");

// ── Responder: join the same session with the shared id + key ───────────────
const responder = Responder.create(
  relayUrl,
  initiator.getSessionId(),
  initiator.getKey(),
);

responder
  .onMessage((msg) => console.log("[responder] received:", msg))
  .onError((err) => console.error("[responder] error:", err));

await responder.join();
await responder.send("Hello back from the responder!");

// ── End the session for both peers ──────────────────────────────────────────
await initiator.close("done"); // the responder gets onSessionClosed({ reason: "peer-closed", detail: "done" })
```

### Browser (single-file build)

A pre-bundled, self-contained build is published with the package and exposes everything
under the global `CarmentisRelay`. No bundler or module loader required.

```html
<script src="https://unpkg.com/@cmts-dev/carmentis-relay-client/dist/carmentis-relay-client.browser.js"></script>
<script>
  (async () => {
    const relayUrl = "https://relay.example.com";

    const initiator = await CarmentisRelay.Initiator.createSession(relayUrl);
    console.log("Share these:", initiator.getSessionId(), initiator.getKey());

    initiator.onMessage((msg) => console.log("received:", msg));
    await initiator.init();
    await initiator.send({ hello: "world" });
  })();
</script>
```

> You can also self-host the file by copying
> `node_modules/@cmts-dev/carmentis-relay-client/dist/carmentis-relay-client.browser.js`
> into your project.

### Typed messages

Both clients are generic, so you can pin the message shape:

```ts
interface ChatMessage {
  from: string;
  text: string;
}

const initiator = await Initiator.createSession<ChatMessage>(relayUrl);

initiator.onMessage((msg) => {
  // msg is typed as ChatMessage
  console.log(`${msg.from}: ${msg.text}`);
});

await initiator.send({ from: "alice", text: "hi" }); // type-checked
```

### Delivery guarantees

- `send()` resolves once the relay has **queued** the message. It is then delivered to
  the other peer as soon as it is connected, including messages sent by the initiator
  before the responder joined. `send()` rejects with a `RelayError` if the relay refuses
  the message (`queue-full`) or does not confirm it in time (`ack-timeout`: the message
  may or may not have been delivered).
- Incoming messages are processed **one at a time, in order**. A message is acknowledged
  to the relay once `onMessage`'s handler has returned (or, if it returns a promise, once
  the promise has settled). Messages received before a handler is set are buffered.
- Messages delivered twice by the relay (for example after a reconnection) are
  filtered out using their sequence number.

### Connection loss and automatic resumption

When the connection drops, the client calls `onDisconnected`, then reconnects and
resumes the session on its own (`onReconnected`). Messages sent by the other peer in the
meantime are delivered after the resumption; `send()` calls made while reconnecting wait
for it. The other peer is told with `onPeerDisconnected` / `onPeerReconnected`.

The relay keeps the session for a grace period (`timeoutSeconds`, set at session
creation). If a peer does not come back in time, the session is closed and the other
peer receives `onSessionClosed({ reason: "timeout" })`.

```ts
const initiator = await Initiator.createSession(relayUrl, { timeoutSeconds: 600 });

initiator
  .onDisconnected((reason) => console.log("connection lost:", reason))
  .onReconnected(({ peerConnected }) => console.log("resumed, peer online:", peerConnected))
  .onPeerDisconnected(() => console.log("peer offline"))
  .onPeerReconnected(() => console.log("peer back"))
  .onSessionClosed(({ reason, detail }) => console.log("session over:", reason, detail));
```

Use `disconnect()` to leave temporarily without ending the session, and `resume()` to
come back.

### Resuming after an application restart

`getSessionState()` returns everything needed to resume the session (it contains the
AEAD key and the resume token: store it safely). `onSessionStateChange` is called each
time it changes, so you can persist it.

```ts
responder.onSessionStateChange((state) => storage.set("relay-session", JSON.stringify(state)));

// … later, in a new process:
const state = JSON.parse(storage.get("relay-session"));
const restored = Responder.restore(state); // or Initiator.restore(state)
restored.onMessage((msg) => console.log("received:", msg)); // set handlers first
await restored.resume(); // messages received while away are then delivered
```

### Closing

`close(reason?)` ends the session **for both peers**. If the other peer is connected,
it immediately receives `onSessionClosed({ reason: "peer-closed", detail: reason })`; if
it is away, it is told (after its pending messages) when it comes back. If the client is
itself disconnected from the relay when `close()` is called, it only stops locally and
the session expires at the end of the grace period.

## API

### `Initiator`

| Member | Description |
| --- | --- |
| `static createSession<T>(relayUrl, options?)` | Creates a new relay session and generates a fresh AEAD key. Returns an `Initiator`. `options`: `timeoutSeconds`, plus the client options below. |
| `static restore<T>(state, options?)` | Rebuilds an `Initiator` from a saved `RelaySessionState` (call `resume()` next). |
| `init()` | Connects to the relay over the socket and waits until the session is initialized. |
| `getSessionId()` | The session id to share with the responder. |
| `getKey()` | The hex-encoded AEAD key to share with the responder. |
| `getTimeoutSeconds()` | Grace period granted by the relay (undefined for a restored client). |

### `Responder`

| Member | Description |
| --- | --- |
| `static create<T>(relayUrl, sessionId, aeadKey, options?)` | Builds a `Responder` for an existing session. |
| `static restore<T>(state, options?)` | Rebuilds a `Responder` from a saved `RelaySessionState` (call `resume()` next). |
| `join()` | Connects to the relay and joins the session. If the initiator already closed it, pending messages are delivered, then `onSessionClosed` is called. |

### Shared (`RelayClient`)

Both `Initiator` and `Responder` extend `RelayClient` and expose:

| Member | Description |
| --- | --- |
| `send(message)` | Encrypts and sends a message; resolves once the relay queued it. Waits while reconnecting, rejects if not connected. |
| `close(reason?)` | Closes the session for both peers. |
| `disconnect()` | Disconnects without closing the session (see `resume()`). |
| `resume()` | Reconnects to the session after `disconnect()` or `restore()`. |
| `isConnected()` | Whether the client is connected and registered in the session. |
| `getState()` | `idle`, `connecting`, `connected`, `reconnecting`, `disconnected` or `closed`. |
| `getSessionId()` | The current session id. |
| `getRole()` | `initiator` or `joiner`. |
| `getSessionState()` | The `RelaySessionState` needed to resume the session later. |
| `onMessage(handler)` | Called with each decrypted incoming message, in order. May return a promise. |
| `onError(handler)` | Called on relay, decryption or handler errors. |
| `onClose(handler)` | Called once the client is definitively closed. |
| `onSessionClosed(handler)` | Called with `{ reason: "closed" \| "peer-closed" \| "timeout", detail? }` when the relay ends the session. |
| `onDisconnected(handler)` | Called when the connection to the relay is lost. |
| `onReconnected(handler)` | Called with `{ peerJoined, peerConnected }` when the session is resumed. |
| `onPeerDisconnected(handler)` | Called when the other peer loses its connection. |
| `onPeerReconnected(handler)` | Called when the other peer comes back. |
| `onSessionReady(handler)` | Called when both peers have joined. |
| `onSessionStateChange(handler)` | Called with the new `RelaySessionState` whenever it changes. |

All `on*` handlers return `this`, so they can be chained.

**Client options** (`RelayClientOptions`): `reconnection` (default `true`) enables
automatic resumption; `ackTimeoutMs` (default `10000`) is how long to wait for the relay
to confirm a request.

Errors coming from the relay are `RelayError` instances with a `code` (for example
`session-not-found`, `invalid-token`, `queue-full`, `replaced`).

## Migrating from the previous version

The method signatures are unchanged (new parameters are optional), but some behaviors
changed:

- `close()` now **ends the session for both peers** (the other peer gets
  `onSessionClosed` with `reason: "peer-closed"` instead of `onPeerDisconnected`). Use
  `disconnect()` for the former behavior. `close()` now returns a promise.
- `onClose` is no longer called on every connection loss (the client reconnects on its
  own) but only when the client is definitively closed. Use `onDisconnected` /
  `onReconnected` to follow the connection.
- `send()` resolves only once the relay has confirmed the message, and can reject with a
  `RelayError` (`queue-full`, `ack-timeout`).
- The wire protocol changed: this client requires the new relay, and both peers must be
  upgraded.

## Building from source

```bash
pnpm install
pnpm run build         # tsc (CommonJS + .d.ts) + single-file browser bundle
pnpm run build:browser # only the browser bundle
pnpm test              # run the test suite
```

The tests start the relay from the `ghcr.io/carmentis/relay:latest` image with
testcontainers. Set `RELAY_IMAGE` to use another image (for instance one built locally
with `docker build -t carmentis-relay <relay repo>`), or `RELAY_URL` to test against a
relay that is already running:

```bash
RELAY_URL=http://localhost:3000 pnpm test
```

Build outputs land in `dist/`:

- `dist/index.js` + `dist/index.d.ts` — CommonJS entry point with type declarations.
- `dist/carmentis-relay-client.browser.js` — minified, self-contained IIFE bundle for the browser.

## License

MIT
