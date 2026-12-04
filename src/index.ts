import axios from "axios";
import { io, Socket } from "socket.io-client";
import { AEADCrypto } from "./crypto";
import { RelayUrlUtils } from "./url-utils";

/** Role of a participant in a relay session. */
export type SessionRole = 'initiator' | 'joiner';

/**
 * Connection state of a client:
 * - `idle`: not connected yet;
 * - `connecting`: handshake (`init`/`join`/`resume`) in progress;
 * - `connected`: registered in the session, messages can be sent;
 * - `reconnecting`: connection lost, automatically trying to resume the session;
 * - `disconnected`: disconnected on purpose with `disconnect()`, the session is kept
 *   by the relay during its grace period and can be resumed with `resume()`;
 * - `closed`: the session is over.
 */
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'closed';

/** Why the session was closed, as reported by the relay. */
export interface SessionClosedEvent {
	/**
	 * `closed`: closed by this client; `peer-closed`: closed by the other peer;
	 * `timeout`: a peer did not come back within the grace period.
	 */
	reason: 'closed' | 'peer-closed' | 'timeout';
	/** Reason passed to `close()` by the peer who closed the session. */
	detail?: string;
}

/** Information received when the session has been resumed. */
export interface ResumedInfo {
	/** True if the other peer has already joined the session. */
	peerJoined: boolean;
	/** True if the other peer is currently connected. */
	peerConnected: boolean;
}

/**
 * Everything needed to resume a session later, e.g. after an application restart.
 * Serializable as JSON. Contains secrets (`aeadKey`, `resumeToken`): store it safely.
 */
export interface RelaySessionState {
	relayUrl: string;
	sessionId: string;
	aeadKey: string;
	role: SessionRole;
	resumeToken: string;
	/** Highest sequence number processed so far. */
	lastSeq: number;
}

export interface RelayClientOptions {
	/** Automatically reconnect and resume the session when the connection drops (default: true). */
	reconnection?: boolean;
	/** Time (ms) to wait for the relay to confirm a request (default: 10000). */
	ackTimeoutMs?: number;
}

export interface CreateSessionOptions extends RelayClientOptions {
	/**
	 * Grace period (seconds) a disconnected peer has to come back. Capped by the relay.
	 * The relay default applies when omitted.
	 */
	timeoutSeconds?: number;
}

/** Error reported by the relay (`code` is the relay error code) or by the client. */
export class RelayError extends Error {
	constructor(public readonly code: string, message: string) {
		super(message);
		this.name = 'RelayError';
	}
}

export type MessageHandler<T = any> = (message: T) => void | Promise<void>;
export type ErrorHandler = (error: Error) => void;
export type CloseHandler = () => void;
export type PeerDisconnectedHandler = () => void;
export type PeerReconnectedHandler = () => void;
export type SessionReadyHandler = () => void;
export type SessionClosedHandler = (event: SessionClosedEvent) => void;
export type DisconnectedHandler = (reason: string) => void;
export type ReconnectedHandler = (info: ResumedInfo) => void;
export type SessionStateChangeHandler = (state: RelaySessionState) => void;

type AckResponse =
	| { ok: true; seq?: number }
	| { ok: false; error: string; message: string };

/** Relay errors after which the connection is closed by the relay. */
const FATAL_ERROR_CODES = new Set([
	'session-not-found',
	'already-initialized',
	'not-initialized',
	'already-joined',
	'already-registered',
	'invalid-token',
	'invalid-payload',
	'replaced',
]);

const DEFAULT_ACK_TIMEOUT_MS = 10000;

interface Deferred {
	resolve: () => void;
	reject: (error: Error) => void;
}

function toError(error: unknown, fallback: string): Error {
	if (error instanceof Error) return error;
	if (error && typeof error === 'object') {
		const { code, message } = error as { code?: unknown; message?: unknown };
		const text = typeof message === 'string' && message ? message : fallback;
		return typeof code === 'string' ? new RelayError(code, text) : new Error(text);
	}
	return new Error(fallback);
}

function notConnectedError(): Error {
	return new Error('Socket is not connected');
}

export abstract class RelayClient<TMessage = any> {
	protected socket: Socket | null = null;
	protected aeadKey: string;
	protected normalizedUrl: string;
	protected state: ConnectionState = 'idle';
	protected resumeToken?: string;
	protected lastSeq = 0;
	protected readonly reconnection: boolean;
	protected readonly ackTimeoutMs: number;

	private messageHandler?: MessageHandler<TMessage>;
	private errorHandler?: ErrorHandler;
	private closeHandler?: CloseHandler;
	private peerDisconnectedHandler?: PeerDisconnectedHandler;
	private peerReconnectedHandler?: PeerReconnectedHandler;
	private sessionReadyHandler?: SessionReadyHandler;
	private sessionClosedHandler?: SessionClosedHandler;
	private disconnectedHandler?: DisconnectedHandler;
	private reconnectedHandler?: ReconnectedHandler;
	private sessionStateChangeHandler?: SessionStateChangeHandler;

	/** Incoming messages and closure notifications, processed one at a time, in order. */
	private incoming: Promise<void> = Promise.resolve();
	private messageHandlerWaiters: Array<(handler: MessageHandler<TMessage>) => void> = [];
	/** Pending `init`/`join`/`resume` handshake. */
	private handshake?: Deferred;
	/** `send()` calls waiting for the session to be resumed. */
	private resumeWaiters: Deferred[] = [];

	protected constructor(
		relayUrl: string,
		protected readonly sessionId: string,
		aeadKey: string,
		protected readonly role: SessionRole,
		options: RelayClientOptions = {}
	) {
		this.aeadKey = aeadKey;
		this.normalizedUrl = RelayUrlUtils.normalizeHttpUrl(relayUrl);
		this.reconnection = options.reconnection ?? true;
		this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
	}

	/**
	 * Set handler for incoming messages. Messages received before a handler is set are
	 * buffered. The message is acknowledged to the relay once the handler returns (or,
	 * if it returns a promise, once the promise settles).
	 */
	onMessage(handler: MessageHandler<TMessage>): this {
		this.messageHandler = handler;
		const waiters = this.messageHandlerWaiters;
		this.messageHandlerWaiters = [];
		waiters.forEach(resolve => resolve(handler));
		return this;
	}

	/**
	 * Set handler for errors
	 */
	onError(handler: ErrorHandler): this {
		this.errorHandler = handler;
		return this;
	}

	/**
	 * Set handler called once the client is definitively closed (session closed,
	 * expired, rejected by the relay, or `close()` called). Temporary connection
	 * losses are reported through `onDisconnected`/`onReconnected` instead.
	 */
	onClose(handler: CloseHandler): this {
		this.closeHandler = handler;
		return this;
	}

	/**
	 * Set handler for peer disconnection. The session stays open during the peer's
	 * grace period; `onPeerReconnected` is called if it comes back.
	 */
	onPeerDisconnected(handler: PeerDisconnectedHandler): this {
		this.peerDisconnectedHandler = handler;
		return this;
	}

	/**
	 * Set handler for peer reconnection (after `onPeerDisconnected`)
	 */
	onPeerReconnected(handler: PeerReconnectedHandler): this {
		this.peerReconnectedHandler = handler;
		return this;
	}

	/**
	 * Set handler for session ready (both clients connected)
	 */
	onSessionReady(handler: SessionReadyHandler): this {
		this.sessionReadyHandler = handler;
		return this;
	}

	/**
	 * Set handler for the end of the session as reported by the relay. Called after
	 * every message that was sent before the closure has been delivered.
	 */
	onSessionClosed(handler: SessionClosedHandler): this {
		this.sessionClosedHandler = handler;
		return this;
	}

	/**
	 * Set handler for a loss of connection to the relay. When reconnection is enabled,
	 * the client then tries to resume the session automatically.
	 */
	onDisconnected(handler: DisconnectedHandler): this {
		this.disconnectedHandler = handler;
		return this;
	}

	/**
	 * Set handler for a successful resumption of the session
	 */
	onReconnected(handler: ReconnectedHandler): this {
		this.reconnectedHandler = handler;
		return this;
	}

	/**
	 * Set handler called whenever the resumable state (see `getSessionState()`) changes:
	 * once registered in the session, then after each processed message. Use it to
	 * persist the state if the session must survive an application restart.
	 */
	onSessionStateChange(handler: SessionStateChangeHandler): this {
		this.sessionStateChangeHandler = handler;
		return this;
	}

	/**
	 * Send an encrypted message to the other peer. Resolves once the relay has queued
	 * the message: it is then delivered even if the peer is not connected yet.
	 * While the client is reconnecting, waits for the session to be resumed.
	 */
	async send(message: TMessage): Promise<void> {
		if (this.state !== 'connected' && this.state !== 'reconnecting') {
			throw notConnectedError();
		}

		const encrypted = await AEADCrypto.encryptObject(message, this.aeadKey);
		const socket = await this.connectedSocket();

		let response: AckResponse;
		try {
			response = await socket.timeout(this.ackTimeoutMs).emitWithAck('message', encrypted);
		} catch {
			throw new RelayError(
				'ack-timeout',
				'The relay did not confirm the message; it may or may not have been delivered'
			);
		}
		if (!response.ok) {
			throw new RelayError(response.error, response.message);
		}
	}

	/**
	 * Close the session for both peers. The other peer is notified (immediately, or
	 * when it comes back if it is currently disconnected). If the client is not
	 * connected to the relay at that moment, the connection is only dropped locally
	 * and the session expires on the relay at the end of the grace period.
	 */
	async close(reason?: string): Promise<void> {
		if (this.state === 'closed') return;

		const socket = this.socket;
		if (this.state === 'connected' && socket) {
			try {
				await socket
					.timeout(this.ackTimeoutMs)
					.emitWithAck('close', reason === undefined ? {} : { reason });
			} catch {
				// No confirmation (timeout or connection lost): close locally anyway.
			}
		}
		// Usually already done by the `session-closed` notice sent before the confirmation.
		this.terminate({});
	}

	/**
	 * Disconnect from the relay without closing the session. The relay keeps the
	 * session during the grace period; call `resume()` to reconnect.
	 */
	disconnect(): void {
		if (this.state === 'closed' || this.state === 'idle' || this.state === 'disconnected') return;

		const socket = this.socket;
		this.socket = null;
		const canResume = this.resumeToken !== undefined;
		this.state = canResume ? 'disconnected' : 'idle';
		socket?.disconnect();

		this.rejectHandshake(notConnectedError());
		this.rejectResumeWaiters(notConnectedError());
		if (canResume) this.disconnectedHandler?.('io client disconnect');
	}

	/**
	 * Reconnect to the session after `disconnect()`, or for a client restored from a
	 * saved state (`Initiator.restore` / `Responder.restore`). Messages received while
	 * away are delivered after the promise resolves.
	 */
	async resume(): Promise<void> {
		if (this.resumeToken === undefined) {
			throw new Error('No session to resume');
		}
		if (this.state !== 'idle' && this.state !== 'disconnected') {
			throw new Error(`Cannot resume while ${this.state}`);
		}
		return this.openSocket();
	}

	/**
	 * Get the session ID
	 */
	getSessionId(): string {
		return this.sessionId;
	}

	/**
	 * Get the role of this client in the session
	 */
	getRole(): SessionRole {
		return this.role;
	}

	/**
	 * Get the connection state
	 */
	getState(): ConnectionState {
		return this.state;
	}

	/**
	 * Check if the socket is connected and registered in the session
	 */
	isConnected(): boolean {
		return this.state === 'connected' && this.socket !== null && this.socket.connected;
	}

	/**
	 * Get the state needed to resume this session later (see `Initiator.restore` /
	 * `Responder.restore`). Contains secrets: store it safely.
	 */
	getSessionState(): RelaySessionState {
		if (this.resumeToken === undefined) {
			throw new Error('Session not established yet');
		}
		return {
			relayUrl: this.normalizedUrl,
			sessionId: this.sessionId,
			aeadKey: this.aeadKey,
			role: this.role,
			resumeToken: this.resumeToken,
			lastSeq: this.lastSeq,
		};
	}

	protected restoreState(state: RelaySessionState): void {
		if (state.sessionId !== this.sessionId || state.role !== this.role) {
			throw new Error('Session state does not match this client');
		}
		if (typeof state.resumeToken !== 'string' || !Number.isInteger(state.lastSeq) || state.lastSeq < 0) {
			throw new Error('Invalid session state');
		}
		this.resumeToken = state.resumeToken;
		this.lastSeq = state.lastSeq;
	}

	/**
	 * Open the socket and perform the handshake: `resume` if a resume token is known,
	 * `init`/`join` otherwise. Resolves once registered in the session, or if the
	 * session turns out to be already closed (pending messages are then delivered,
	 * followed by `onSessionClosed`).
	 */
	protected openSocket(): Promise<void> {
		if (this.state !== 'idle' && this.state !== 'disconnected') {
			return Promise.reject(new Error(`Cannot connect while ${this.state}`));
		}
		this.state = 'connecting';

		return new Promise<void>((resolve, reject) => {
			this.handshake = { resolve, reject };
			const socket = io(this.normalizedUrl, {
				transports: ['websocket'],
				autoConnect: false,
				reconnection: this.reconnection,
				forceNew: true,
			});
			this.socket = socket;
			this.setupSocket(socket);
			socket.connect();
		});
	}

	protected setupSocket(socket: Socket): void {
		const isCurrent = () => this.socket === socket;

		socket.on('connect', () => {
			if (!isCurrent()) return;
			if (this.resumeToken !== undefined) {
				socket.emit('resume', {
					sessionId: this.sessionId,
					resumeToken: this.resumeToken,
					lastSeq: this.lastSeq,
				});
			} else {
				socket.emit(this.role === 'initiator' ? 'init' : 'join', { sessionId: this.sessionId });
			}
		});

		const onRegistered = (payload: { resumeToken?: unknown } | undefined) => {
			if (!isCurrent()) return;
			if (typeof payload?.resumeToken !== 'string') {
				this.terminate({ error: new RelayError('invalid-response', 'Relay did not provide a resume token') });
				return;
			}
			this.resumeToken = payload.resumeToken;
			this.state = 'connected';
			this.resolveHandshake();
			this.notifySessionStateChange();
		};
		socket.on('initialized', onRegistered);
		socket.on('joined', onRegistered);

		socket.on('resumed', (payload: Partial<ResumedInfo> | undefined) => {
			if (!isCurrent()) return;
			this.state = 'connected';
			this.resolveHandshake();
			const waiters = this.resumeWaiters;
			this.resumeWaiters = [];
			waiters.forEach(w => w.resolve());
			this.reconnectedHandler?.({
				peerJoined: payload?.peerJoined === true,
				peerConnected: payload?.peerConnected === true,
			});
		});

		socket.on('message', (packet: { seq?: unknown; payload?: unknown } | undefined) => {
			if (!isCurrent()) return;
			const seq = packet?.seq;
			if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
				this.emitError(new RelayError('invalid-message', 'Received a message without a valid sequence number'));
				return;
			}
			this.enqueueIncoming(() => this.processMessage(seq, packet?.payload));
		});

		socket.on('session-ready', () => {
			if (isCurrent()) this.sessionReadyHandler?.();
		});

		socket.on('peer-disconnected', () => {
			if (isCurrent()) this.peerDisconnectedHandler?.();
		});

		socket.on('peer-reconnected', () => {
			if (isCurrent()) this.peerReconnectedHandler?.();
		});

		socket.on('session-closed', (payload: Partial<SessionClosedEvent> | undefined) => {
			if (!isCurrent()) return;
			const reason = payload?.reason;
			this.terminate({
				closedEvent: {
					reason: reason === 'closed' || reason === 'peer-closed' || reason === 'timeout' ? reason : 'closed',
					...(typeof payload?.detail === 'string' ? { detail: payload.detail } : {}),
				},
			});
		});

		socket.on('error', (payload: unknown) => {
			if (!isCurrent()) return;
			const error = toError(payload, 'Relay error');
			// Errors on `message`/`ack`/`close` are reported through their acknowledgement.
			if (this.handshake || (error instanceof RelayError && FATAL_ERROR_CODES.has(error.code))) {
				this.terminate({ error });
			}
		});

		socket.on('connect_error', (error: Error) => {
			if (!isCurrent()) return;
			// While reconnecting, Socket.IO keeps retrying on its own.
			if (this.state === 'connecting' && this.handshake) {
				this.socket = null;
				socket.disconnect();
				this.state = this.resumeToken !== undefined ? 'disconnected' : 'idle';
				this.rejectHandshake(error);
			}
		});

		socket.on('disconnect', (reason: string) => {
			if (!isCurrent()) return;
			if (reason === 'io server disconnect' || reason === 'io client disconnect' || !this.reconnection) {
				// The relay does not disconnect a client unless the session is over or the
				// request was rejected (reported by `session-closed`/`error` beforehand).
				this.terminate({
					error: new RelayError('disconnected', `Disconnected from the relay (${reason})`),
					reportError: false,
				});
				return;
			}
			if (this.state === 'connected') {
				this.state = 'reconnecting';
				this.disconnectedHandler?.(reason);
			}
			// When still `connecting`, Socket.IO reconnects and the handshake is retried.
		});

		socket.io.on('reconnect_failed', () => {
			if (isCurrent()) {
				this.terminate({ error: new RelayError('reconnect-failed', 'Could not reconnect to the relay') });
			}
		});
	}

	private async processMessage(seq: number, payload: unknown): Promise<void> {
		if (seq <= this.lastSeq) {
			// Already processed (at-least-once delivery): confirm it again.
			this.sendAck(this.lastSeq);
			return;
		}

		const handler = await this.waitForMessageHandler();
		try {
			if (typeof payload !== 'string') {
				throw new RelayError('invalid-message', 'Received a message with an invalid payload');
			}
			const message = await AEADCrypto.decryptObject<TMessage>(payload, this.aeadKey);
			await handler(message);
		} catch (error) {
			this.emitError(toError(error, 'Failed to process message'));
		}

		this.lastSeq = seq;
		this.sendAck(seq);
		this.notifySessionStateChange();
	}

	private sendAck(seq: number): void {
		const socket = this.socket;
		// When not connected, `lastSeq` is sent with `resume` instead.
		if (this.state !== 'connected' || !socket || seq === 0) return;
		socket
			.timeout(this.ackTimeoutMs)
			.emitWithAck('ack', { seq })
			.then((response: AckResponse) => {
				if (!response.ok) this.emitError(new RelayError(response.error, response.message));
			})
			.catch(() => {
				// Connection lost or no answer: the next ack or `resume` covers it.
			});
	}

	private enqueueIncoming(task: () => Promise<void> | void): void {
		this.incoming = this.incoming
			.then(task)
			.catch(error => this.emitError(toError(error, 'Failed to process message')));
	}

	private waitForMessageHandler(): Promise<MessageHandler<TMessage>> {
		if (this.messageHandler) return Promise.resolve(this.messageHandler);
		return new Promise(resolve => this.messageHandlerWaiters.push(resolve));
	}

	/** Resolves with a socket registered in the session, waiting for a resume if needed. */
	private connectedSocket(): Promise<Socket> {
		if (this.state === 'connected' && this.socket) {
			return Promise.resolve(this.socket);
		}
		if (this.state !== 'reconnecting') {
			return Promise.reject(notConnectedError());
		}
		return new Promise<void>((resolve, reject) => {
			this.resumeWaiters.push({ resolve, reject });
		}).then(() => this.connectedSocket());
	}

	/**
	 * Ends the client for good. The handshake promise is settled right away, while the
	 * closure handlers run after every message received before the closure.
	 */
	private terminate({ closedEvent, error, reportError = true }: {
		closedEvent?: SessionClosedEvent;
		/** Cause of the termination; rejects a pending handshake. */
		error?: Error;
		/** Whether `error` is also passed to `onError` (default: true). */
		reportError?: boolean;
	}): void {
		if (this.state === 'closed') return;
		this.state = 'closed';

		const socket = this.socket;
		this.socket = null;
		socket?.disconnect();

		const failure = error ?? new RelayError('session-closed', 'Session is closed');
		this.rejectResumeWaiters(failure);

		if (this.handshake && !closedEvent) {
			// The connection could not be established: report it through the promise only.
			this.rejectHandshake(failure);
			return;
		}
		this.resolveHandshake();

		this.enqueueIncoming(() => {
			if (closedEvent) this.sessionClosedHandler?.(closedEvent);
			if (error && reportError) this.emitError(error);
			this.closeHandler?.();
		});
	}

	private resolveHandshake(): void {
		const handshake = this.handshake;
		this.handshake = undefined;
		handshake?.resolve();
	}

	private rejectHandshake(error: Error): void {
		const handshake = this.handshake;
		this.handshake = undefined;
		handshake?.reject(error);
	}

	private rejectResumeWaiters(error: Error): void {
		const waiters = this.resumeWaiters;
		this.resumeWaiters = [];
		waiters.forEach(w => w.reject(error));
	}

	private emitError(error: Error): void {
		this.errorHandler?.(error);
	}

	private notifySessionStateChange(): void {
		if (this.resumeToken === undefined || !this.sessionStateChangeHandler) return;
		this.sessionStateChangeHandler(this.getSessionState());
	}
}

export class Initiator<TMessage = any> extends RelayClient<TMessage> {
	private constructor(
		relayUrl: string,
		sessionId: string,
		aeadKey: string,
		options?: RelayClientOptions,
		private readonly timeoutSeconds?: number
	) {
		super(relayUrl, sessionId, aeadKey, 'initiator', options);
	}

	/**
	 * Create a new session and return an Initiator instance
	 */
	static async createSession<TMessage = any>(relayUrl: string, options: CreateSessionOptions = {}): Promise<Initiator<TMessage>> {
		const { timeoutSeconds, ...clientOptions } = options;
		const normalizedUrl = RelayUrlUtils.normalizeHttpUrl(relayUrl);
		const response = await axios.post<{ sessionId: string; timeoutSeconds?: number }>(
			`${normalizedUrl}/session/create`,
			timeoutSeconds === undefined ? {} : { timeoutSeconds }
		);
		const aeadKey = AEADCrypto.generateKey();

		return new Initiator<TMessage>(
			relayUrl,
			response.data.sessionId,
			aeadKey,
			clientOptions,
			response.data.timeoutSeconds
		);
	}

	/**
	 * Recreate an Initiator from a state saved with `getSessionState()`. The returned
	 * client is not connected: set the handlers, then call `resume()`.
	 */
	static restore<TMessage = any>(state: RelaySessionState, options?: RelayClientOptions): Initiator<TMessage> {
		if (state.role !== 'initiator') {
			throw new Error('Session state does not belong to an initiator');
		}
		const client = new Initiator<TMessage>(state.relayUrl, state.sessionId, state.aeadKey, options);
		client.restoreState(state);
		return client;
	}

	/**
	 * Initialize the session by connecting to the socket. Messages can be sent right
	 * away: they are queued by the relay until the responder joins.
	 */
	async init(): Promise<void> {
		return this.openSocket();
	}

	/**
	 * Get the AEAD key (hex encoded)
	 */
	getKey(): string {
		return this.aeadKey;
	}

	/**
	 * Get the grace period (seconds) granted by the relay to a disconnected peer.
	 * Undefined for a restored client.
	 */
	getTimeoutSeconds(): number | undefined {
		return this.timeoutSeconds;
	}
}

export class Responder<TMessage = any> extends RelayClient<TMessage> {
	private constructor(relayUrl: string, sessionId: string, aeadKey: string, options?: RelayClientOptions) {
		super(relayUrl, sessionId, aeadKey, 'joiner', options);
	}

	/**
	 * Create a Responder instance with an existing session ID and AEAD key
	 */
	static create<TMessage = any>(
		relayUrl: string,
		sessionId: string,
		aeadKey: string,
		options?: RelayClientOptions
	): Responder<TMessage> {
		return new Responder<TMessage>(relayUrl, sessionId, aeadKey, options);
	}

	/**
	 * Recreate a Responder from a state saved with `getSessionState()`. The returned
	 * client is not connected: set the handlers, then call `resume()`.
	 */
	static restore<TMessage = any>(state: RelaySessionState, options?: RelayClientOptions): Responder<TMessage> {
		if (state.role !== 'joiner') {
			throw new Error('Session state does not belong to a responder');
		}
		const client = new Responder<TMessage>(state.relayUrl, state.sessionId, state.aeadKey, options);
		client.restoreState(state);
		return client;
	}

	/**
	 * Join an existing session by connecting to the socket. Messages sent by the
	 * initiator before the responder joined are delivered right after.
	 *
	 * If the initiator already closed the session, its pending messages are still
	 * delivered, then `onSessionClosed` is called; the promise resolves and the client
	 * ends up `closed`.
	 */
	async join(): Promise<void> {
		return this.openSocket();
	}
}
