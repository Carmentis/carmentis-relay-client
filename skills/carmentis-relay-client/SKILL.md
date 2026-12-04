---
name: carmentis-relay-client
description: Integrate @cmts-dev/carmentis-relay-client into a project to exchange end-to-end encrypted messages between two peers (an Initiator and a Responder) through a Carmentis relay. Use when adding, debugging or reviewing code that imports @cmts-dev/carmentis-relay-client or the CarmentisRelay browser global, or when the user wants to pair two devices/apps through a relay (QR code or link pairing, wallet connection, cross-device handoff).
---

# Integrating the Carmentis Relay Client

The client pairs two peers through a Carmentis relay server. The **Initiator** creates a
session and generates an AES-256-GCM key locally. The **Responder** joins with the session
id and the key, which the app shares out of band (QR code, deep link…). Every message is
encrypted on the client, so the relay only sees ciphertext. The relay queues messages until
the recipient acknowledges them. It also keeps a session open for a grace period when a peer
disconnects, so peers can go offline and come back without losing anything.

Requirements: a relay that supports resume tokens and acks (current `ghcr.io/carmentis/relay`),
and the same major version of this client on both peers.

## Install

```bash
npm install @cmts-dev/carmentis-relay-client   # or pnpm add / yarn add
```

The package works in Node.js and in bundled browser apps. For a page without a bundler, use
`dist/carmentis-relay-client.browser.js`: it exposes `window.CarmentisRelay` with the same
exports.

## Core recipe

```ts
import { Initiator, Responder, RelayError } from "@cmts-dev/carmentis-relay-client";

type Msg = { type: "hello"; name: string } | { type: "data"; value: number };

// Initiator side
const initiator = await Initiator.createSession<Msg>(RELAY_URL, { timeoutSeconds: 300 });
initiator
  .onMessage(async (msg) => { /* handle, may be async */ })
  .onSessionReady(() => { /* responder joined */ })
  .onSessionClosed(({ reason, detail }) => { /* "closed" | "peer-closed" | "timeout" */ })
  .onError((err) => console.error(err));
await initiator.init();
const pairing = { sessionId: initiator.getSessionId(), key: initiator.getKey() }; // share out of band
await initiator.send({ type: "hello", name: "alice" }); // OK even before the responder joins

// Responder side (another device/app)
const responder = Responder.create<Msg>(RELAY_URL, pairing.sessionId, pairing.key);
responder.onMessage((msg) => { /* … */ });
await responder.join(); // messages sent before joining are delivered now

// End the session for BOTH peers
await initiator.close("done");
```

## Rules to follow

1. **Register handlers before `init()` / `join()` / `resume()`.** Messages queued by the
   relay arrive right after the handshake. Messages that arrive before `onMessage` is set
   are buffered, but `onSessionReady`, `onReconnected` and similar events are not.
2. **`onMessage` drives the acknowledgement.** A message is acked once the handler returns,
   or once its promise settles. Return or await the promise when the message must be
   persisted before it is acked. Messages are processed one at a time, in order, and
   duplicates are already filtered, so the app does not need its own deduplication.
   Handlers that throw are reported to `onError` and the message is still acked: catch and
   retry inside the handler if needed.
3. **`close()` vs `disconnect()`.**
   - `close(reason?)` ends the session for both peers. The other peer gets
     `onSessionClosed({ reason: "peer-closed", detail })`.
   - `disconnect()` only leaves temporarily: the session survives for `timeoutSeconds` and
     `resume()` reconnects.
   - Do not call `close()` on page unload or app backgrounding unless the session is
     really over.
4. **Connection losses are handled for you.** The client reconnects and resumes on its own,
   reported through `onDisconnected` and `onReconnected`. `send()` called while
   reconnecting waits for the resumption. `onClose` fires only once, when the client is
   definitively closed, so do not treat it as "network lost".
5. **`send()` resolves when the relay has queued the message**, not when the peer has read
   it. Handle these rejections:
   - `RelayError` with `code: "queue-full"`: the peer is not acking fast enough; back off
     and retry.
   - `"ack-timeout"`: the message may or may not have been delivered. Make the payload
     idempotent, or resend with an app-level id.
   - `Error("Socket is not connected")`: the client is not connected (`idle`, `connecting`,
     `disconnected` or `closed`).
6. **Keep secrets secret.** The AEAD key and `getSessionState()` (key + resume token) grant
   full access to the session. Never log them or send them to analytics. Only share the
   pairing data over the channel meant for it.

## Surviving an app restart

Persist the state on every change, then restore it at startup:

```ts
client.onSessionStateChange((state) => secureStorage.set("relay", JSON.stringify(state)));

// at startup
const saved = secureStorage.get("relay");
if (saved) {
  const state = JSON.parse(saved);
  const client = state.role === "initiator" ? Initiator.restore<Msg>(state) : Responder.restore<Msg>(state);
  client.onMessage(handle).onSessionClosed(() => secureStorage.delete("relay")); // handlers first
  try {
    await client.resume();
  } catch (e) {
    if (e instanceof RelayError && (e.code === "session-not-found" || e.code === "invalid-token")) {
      secureStorage.delete("relay"); // expired: pair again
    } else throw e;
  }
}
```

Delete the stored state on `onSessionClosed`, and also on `onClose` when the closure was not
reported by the relay.

## Pairing data

Share `{ relayUrl, sessionId, key }`. The key is 64 hex characters. Typical encodings:
- a QR code containing JSON or a URL;
- a deep link such as `myapp://pair#sid=…&k=…`. Put the key in the URL fragment, which is
  not sent to servers, never in the query string.

The session expires if the initiator does not call `init()` within the timeout, so create
the session right before showing the QR code.

## API cheat sheet

| Member | Notes |
| --- | --- |
| `Initiator.createSession<T>(url, { timeoutSeconds?, reconnection?, ackTimeoutMs? })` | HTTP call creating the session. |
| `Responder.create<T>(url, sessionId, key, options?)` | No network call until `join()`. |
| `Initiator.restore(state)` / `Responder.restore(state)` then `resume()` | Resume from a saved state. |
| `init()` / `join()` / `resume()` | Resolve once registered. `join()` also resolves when the session was already closed by the initiator (pending messages, then `onSessionClosed`). |
| `send(msg)` | Encrypts, waits for the relay's confirmation. |
| `close(reason?)`, `disconnect()` | End for both peers / leave temporarily. |
| `getState()` | `idle`, `connecting`, `connected`, `reconnecting`, `disconnected`, `closed`. |
| `isConnected()`, `getRole()`, `getSessionId()`, `getKey()` (initiator), `getSessionState()` | Accessors. |
| `onMessage`, `onError`, `onClose`, `onSessionReady`, `onSessionClosed`, `onDisconnected`, `onReconnected`, `onPeerDisconnected`, `onPeerReconnected`, `onSessionStateChange` | Chainable; one handler per event (setting it again replaces it). |

Relay error codes (`RelayError.code`): `session-not-found`, `not-initialized` (the responder
joined before `init()`), `already-initialized`, `already-joined`, `invalid-token`,
`replaced` (another instance resumed the same participant), `queue-full`, plus the
client-side codes `ack-timeout`, `disconnected`, `reconnect-failed`.

## Testing an integration

Run a relay locally with `docker run -p 3000:3000 ghcr.io/carmentis/relay:latest`. In tests,
create both peers in the same process. To simulate a network failure, call
`disconnect()` then `resume()`. Use `createSession(url, { timeoutSeconds: 1 })` to test
expiry.
