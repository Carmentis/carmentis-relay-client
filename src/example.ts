import { Initiator, Responder } from './index';

async function runExample() {
    const relayUrl = process.env.RELAY_URL ?? 'http://localhost:3000';

    try {
        console.log('Creating session...');
        const initiator = await Initiator.createSession<string>(relayUrl, { timeoutSeconds: 120 });
        console.log(`Session created: ${initiator.getSessionId()}`);
        console.log(`AEAD Key: ${initiator.getKey()}`);

        // Set up initiator message handlers
        initiator
            .onMessage((message) => {
                console.log(`[Initiator] Received: ${message}`);
            })
            .onError((error) => {
                console.error(`[Initiator] Error:`, error);
            })
            .onSessionClosed(({ reason, detail }) => {
                console.log(`[Initiator] Session closed (${reason}${detail ? `: ${detail}` : ''})`);
            });

        console.log('Initiator connecting...');
        await initiator.init();
        console.log('Initiator connected!');

        // Sent before the responder joins: the relay queues it until then.
        await initiator.send('Hello from Initiator, sent before you joined!');

        // Create responder with the session ID and key from initiator
        const responder = Responder.create<string>(
            relayUrl,
            initiator.getSessionId(),
            initiator.getKey()
        );

        // Set up responder message handlers
        responder
            .onMessage((message) => {
                console.log(`[Responder] Received: ${message}`);
            })
            .onError((error) => {
                console.error(`[Responder] Error:`, error);
            })
            .onPeerDisconnected(() => console.log('[Responder] Initiator went offline'))
            .onPeerReconnected(() => console.log('[Responder] Initiator is back'))
            .onSessionClosed(({ reason, detail }) => {
                console.log(`[Responder] Session closed (${reason}${detail ? `: ${detail}` : ''})`);
            });

        console.log('Responder joining...');
        await responder.join();
        console.log('Responder connected!');

        console.log('\n--- Testing message exchange ---');
        await responder.send('Hello from Responder!');
        await initiator.send('Message 2 from Initiator');

        // The initiator leaves temporarily: messages sent meanwhile are kept by the relay.
        console.log('\n--- Testing resumption ---');
        initiator.disconnect();
        await responder.send('Sent while the initiator was offline');
        await new Promise(resolve => setTimeout(resolve, 200));
        await initiator.resume();

        await new Promise(resolve => setTimeout(resolve, 500));

        // Ends the session for both peers
        console.log('\nClosing session...');
        await initiator.close('example finished');
        await new Promise(resolve => setTimeout(resolve, 200));

        console.log('Example completed successfully!');
        process.exit(0);
    } catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}

runExample();
