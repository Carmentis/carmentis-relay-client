import { Initiator, RelayError, Responder, SessionClosedEvent } from '../index';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';

interface TestMessage {
    type: string;
    content: string;
    timestamp?: number;
}

/**
 * The relay under test is, in order of precedence:
 * - an already running relay at `RELAY_URL`;
 * - a container started from `RELAY_IMAGE` (default: `ghcr.io/carmentis/relay:latest`).
 */
const RELAY_IMAGE = process.env.RELAY_IMAGE ?? 'ghcr.io/carmentis/relay:latest';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('Timed out waiting for condition');
        }
        await sleep(20);
    }
}

/** Simulates a network failure: drops the transport without telling the relay. */
function dropTransport(client: Initiator<any> | Responder<any>): void {
    (client as any).socket.io.engine.close();
}

const msg = (content: string): TestMessage => ({ type: 'data', content });

describe('Carmentis Relay Client', () => {
    let container: StartedTestContainer | undefined;
    let relayUrl: string;
    let initiator: Initiator<TestMessage> | undefined;
    let responder: Responder<TestMessage> | undefined;

    beforeAll(async () => {
        if (process.env.RELAY_URL) {
            relayUrl = process.env.RELAY_URL;
            return;
        }
        container = await new GenericContainer(RELAY_IMAGE)
            .withExposedPorts(3000)
            .withWaitStrategy(Wait.forListeningPorts())
            .start();
        relayUrl = `http://${container.getHost()}:${container.getMappedPort(3000)}`;
    });

    afterAll(async () => {
        if (container) {
            await container.stop();
        }
    });

    afterEach(async () => {
        await initiator?.close();
        await responder?.close();
        initiator = undefined;
        responder = undefined;
        await sleep(50);
    });

    /** Creates a session with both peers connected. */
    async function connectedPair(options: { timeoutSeconds?: number } = {}) {
        const i = await Initiator.createSession<TestMessage>(relayUrl, options);
        initiator = i;
        await i.init();
        const r = Responder.create<TestMessage>(relayUrl, i.getSessionId(), i.getKey());
        responder = r;
        return { i, r };
    }

    test('should create session and generate AEAD key', async () => {
        initiator = await Initiator.createSession<TestMessage>(relayUrl, { timeoutSeconds: 120 });

        expect(initiator.getSessionId()).toBeTruthy();
        expect(initiator.getKey()).toBeTruthy();
        expect(initiator.getTimeoutSeconds()).toBe(120);
        expect(initiator.getRole()).toBe('initiator');
        expect(initiator.getState()).toBe('idle');
    });

    test('should connect initiator and responder', async () => {
        const { i, r } = await connectedPair();
        expect(i.isConnected()).toBe(true);

        await r.join();
        expect(r.isConnected()).toBe(true);
        expect(r.getRole()).toBe('joiner');
        expect(r.getSessionState().resumeToken).toBeTruthy();
    });

    test('should exchange encrypted messages', async () => {
        const { i, r } = await connectedPair();
        const initiatorMessages: TestMessage[] = [];
        const responderMessages: TestMessage[] = [];
        i.onMessage(m => { initiatorMessages.push(m); });
        r.onMessage(m => { responderMessages.push(m); });
        await r.join();

        await i.send(msg('Hello from Initiator!'));
        await r.send(msg('Hello from Responder!'));
        await i.send(msg('Message 2 from Initiator'));
        await r.send(msg('Message 2 from Responder'));

        await waitFor(() => initiatorMessages.length === 2 && responderMessages.length === 2);
        expect(responderMessages.map(m => m.content)).toEqual(['Hello from Initiator!', 'Message 2 from Initiator']);
        expect(initiatorMessages.map(m => m.content)).toEqual(['Hello from Responder!', 'Message 2 from Responder']);
        await waitFor(() => r.getSessionState().lastSeq === 2 && i.getSessionState().lastSeq === 2);
    });

    test('should reject send after close', async () => {
        const { i } = await connectedPair();
        await i.close();
        expect(i.isConnected()).toBe(false);

        await expect(i.send(msg('This should fail'))).rejects.toThrow('Socket is not connected');
    });

    test('should handle close event', async () => {
        const closeHandler = jest.fn();
        const sessionClosed = jest.fn();
        const { i } = await connectedPair();
        i.onClose(closeHandler).onSessionClosed(sessionClosed);

        await i.close();
        await waitFor(() => closeHandler.mock.calls.length > 0);
        expect(i.isConnected()).toBe(false);
        expect(i.getState()).toBe('closed');
        expect(sessionClosed).toHaveBeenCalledWith({ reason: 'closed' });
    });

    test('should handle session ready event', async () => {
        const initiatorReady = jest.fn();
        const responderReady = jest.fn();
        const { i, r } = await connectedPair();
        i.onSessionReady(initiatorReady);
        r.onSessionReady(responderReady);

        await r.join();
        await waitFor(() => initiatorReady.mock.calls.length > 0 && responderReady.mock.calls.length > 0);
    });

    test('should deliver messages sent before the responder joined', async () => {
        const { i, r } = await connectedPair();
        await i.send(msg('early 1'));
        await i.send(msg('early 2'));

        const received: string[] = [];
        r.onMessage(m => { received.push(m.content); });
        await r.join();

        await waitFor(() => received.length === 2);
        expect(received).toEqual(['early 1', 'early 2']);
    });

    test('should buffer messages until a message handler is set', async () => {
        const { i, r } = await connectedPair();
        await i.send(msg('before handler'));
        await r.join();
        await sleep(200);

        const received: string[] = [];
        r.onMessage(m => { received.push(m.content); });
        await waitFor(() => received.length === 1);
        expect(received).toEqual(['before handler']);
    });

    test('should handle peer disconnection and reconnection', async () => {
        const peerDisconnected = jest.fn();
        const peerReconnected = jest.fn();
        const { i, r } = await connectedPair();
        i.onPeerDisconnected(peerDisconnected).onPeerReconnected(peerReconnected);
        await r.join();

        r.disconnect();
        expect(r.getState()).toBe('disconnected');
        await waitFor(() => peerDisconnected.mock.calls.length > 0);

        await r.resume();
        expect(r.isConnected()).toBe(true);
        await waitFor(() => peerReconnected.mock.calls.length > 0);
    });

    test('should resume automatically after a connection loss without losing messages', async () => {
        const disconnected = jest.fn();
        const reconnected = jest.fn();
        const closeHandler = jest.fn();
        const { i, r } = await connectedPair();
        const received: string[] = [];
        r.onMessage(m => { received.push(m.content); })
            .onDisconnected(disconnected)
            .onReconnected(reconnected)
            .onClose(closeHandler);
        await r.join();

        await i.send(msg('1'));
        await waitFor(() => received.length === 1);

        dropTransport(r);
        await waitFor(() => disconnected.mock.calls.length > 0);
        expect(r.getState()).toBe('reconnecting');

        // Sent while the responder is away: queued by the relay.
        await i.send(msg('2'));
        await i.send(msg('3'));

        await waitFor(() => reconnected.mock.calls.length > 0);
        await waitFor(() => received.length === 3);
        await sleep(200);
        expect(received).toEqual(['1', '2', '3']);
        expect(closeHandler).not.toHaveBeenCalled();
        expect(r.isConnected()).toBe(true);
    });

    test('should wait for the session to be resumed before sending', async () => {
        const { i, r } = await connectedPair();
        const received: string[] = [];
        i.onMessage(m => { received.push(m.content); });
        await r.join();

        dropTransport(r);
        await waitFor(() => r.getState() === 'reconnecting');
        await r.send(msg('sent while reconnecting'));

        await waitFor(() => received.length === 1);
        expect(received).toEqual(['sent while reconnecting']);
    });

    test('should restore a session from a saved state', async () => {
        const { i, r } = await connectedPair();
        const firstRun: string[] = [];
        r.onMessage(m => { firstRun.push(m.content); });
        await r.join();

        await i.send(msg('1'));
        await waitFor(() => firstRun.length === 1);
        await waitFor(() => r.getSessionState().lastSeq === 1);
        const saved = JSON.parse(JSON.stringify(r.getSessionState()));
        r.disconnect();

        await i.send(msg('2'));
        await i.send(msg('3'));

        // Simulates an application restart.
        const restored = Responder.restore<TestMessage>(saved);
        responder = restored;
        const secondRun: string[] = [];
        const reconnected = jest.fn();
        restored.onMessage(m => { secondRun.push(m.content); }).onReconnected(reconnected);
        await restored.resume();

        await waitFor(() => secondRun.length === 2);
        expect(secondRun).toEqual(['2', '3']);
        expect(reconnected).toHaveBeenCalledWith({ peerJoined: true, peerConnected: true });

        await restored.send(msg('back'));
    });

    test('should notify the peer with the close reason', async () => {
        const initiatorClosed = jest.fn();
        const responderClosed = jest.fn();
        const responderClose = jest.fn();
        const { i, r } = await connectedPair();
        i.onSessionClosed(initiatorClosed);
        r.onSessionClosed(responderClosed).onClose(responderClose);
        await r.join();

        await i.close('done');
        await waitFor(() => responderClose.mock.calls.length > 0);
        expect(responderClosed).toHaveBeenCalledWith({ reason: 'peer-closed', detail: 'done' });
        expect(r.getState()).toBe('closed');
        await waitFor(() => initiatorClosed.mock.calls.length > 0);
        expect(initiatorClosed).toHaveBeenCalledWith({ reason: 'closed' });
    });

    test('should tell a returning peer about a closure that happened while it was away', async () => {
        const { i, r } = await connectedPair();
        await r.join();
        r.disconnect();

        await i.send(msg('last words'));
        await i.close('bye');

        const events: string[] = [];
        r.onMessage(m => { events.push(`message:${m.content}`); })
            .onSessionClosed((e: SessionClosedEvent) => { events.push(`closed:${e.reason}:${e.detail}`); })
            .onClose(() => { events.push('close'); });
        await r.resume();

        await waitFor(() => events.length === 3);
        expect(events).toEqual(['message:last words', 'closed:peer-closed:bye', 'close']);
        expect(r.getState()).toBe('closed');
    });

    test('should deliver pending messages to a responder joining a closed session', async () => {
        const i = await Initiator.createSession<TestMessage>(relayUrl);
        initiator = i;
        await i.init();
        await i.send(msg('before closing'));
        await i.close();

        const r = Responder.create<TestMessage>(relayUrl, i.getSessionId(), i.getKey());
        responder = r;
        const events: string[] = [];
        r.onMessage(m => { events.push(`message:${m.content}`); })
            .onSessionClosed(e => { events.push(`closed:${e.reason}`); });
        await r.join();

        await waitFor(() => events.length === 2);
        expect(events).toEqual(['message:before closing', 'closed:peer-closed']);
        expect(r.isConnected()).toBe(false);
    });

    test('should close the session when the peer does not come back in time', async () => {
        const { i, r } = await connectedPair({ timeoutSeconds: 1 });
        const closed = jest.fn();
        i.onSessionClosed(closed);
        await r.join();

        r.disconnect();
        await waitFor(() => closed.mock.calls.length > 0, 5000);
        expect(closed).toHaveBeenCalledWith({ reason: 'timeout' });

        const error = await r.resume().catch(e => e);
        expect(error).toBeInstanceOf(RelayError);
        expect((error as RelayError).code).toBe('session-not-found');
    });

    test('should reject joining an unknown session', async () => {
        const i = await Initiator.createSession<TestMessage>(relayUrl);
        const r = Responder.create<TestMessage>(relayUrl, i.getSessionId(), i.getKey());

        // The initiator has not called init() yet.
        const error = await r.join().catch(e => e);
        expect(error).toBeInstanceOf(RelayError);
        expect((error as RelayError).code).toBe('not-initialized');
    });
});
