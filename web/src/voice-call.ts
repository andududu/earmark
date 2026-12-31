export interface VoiceStatus {
    supported: boolean;
    unavailableReason?: string | null;
    phase: 'idle' | 'preparing' | 'active' | 'ending' | 'needs_reconcile';
    revision: number;
    callId?: string | null;
    generation?: number;
    clientInstanceId?: string | null;
    ownerDeviceLabel?: string | null;
    leaseExpiresAt?: number | string | null;
    muted?: boolean;
    csrfToken: string;
}
interface Reservation {
    callId: string;
    generation: number;
    leaseExpiresAt: number | string;
    heartbeatMs: number;
}
export interface VoiceView {
    status: VoiceStatus | null;
    phase: 'idle' | 'connecting' | 'active';
    muted: boolean;
    busy: boolean;
    error: string | null;
    startedAt: number | null;
}
export interface VoiceEnvironment {
    request: (path: string, body?: unknown, csrf?: string, keepalive?: boolean) => Promise<any>;
    getUserMedia: () => Promise<MediaStream>;
    createPeer: () => RTCPeerConnection;
    play: (stream: MediaStream) => Promise<void>;
    stopPlayback: () => void;
    uuid: () => string;
    now: () => number;
    secure: () => boolean;
}
const expiry = (value: number | string | null | undefined) => typeof value === 'number' ? value : Date.parse(value || '');
const stop = (stream: MediaStream | null) => stream?.getTracks().forEach(track => track.stop());
export class VoiceCallController {
    readonly clientInstanceId: string;
    view: VoiceView = { status: null, phase: 'idle', muted: false, busy: false, error: null, startedAt: null };
    private listeners = new Set<() => void>();
    private lease: Reservation | null = null;
    private stream: MediaStream | null = null;
    private peer: RTCPeerConnection | null = null;
    private events: RTCDataChannel | null = null;
    private epoch = 0;
    private sequence = 0;
    private disposed = false;
    private heartbeatBusy = false;
    private pollBusy = false;
    private nextHeartbeat = 0;
    private connectingDeadline = 0;
    private readyEpoch: number | null = null;
    constructor(private env: VoiceEnvironment) { this.clientInstanceId = env.uuid(); }
    subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
    snapshot = () => this.view;
    private update(patch: Partial<VoiceView>) { this.view = { ...this.view, ...patch }; this.listeners.forEach(fn => fn()); }
    private operation(operation: string, body: object, lease = this.lease, keepalive = false) {
        if (!lease)
            return Promise.resolve(null);
        return this.env.request(`/calls/${encodeURIComponent(lease.callId)}/${operation}`, { generation: lease.generation, clientInstanceId: this.clientInstanceId, ...body }, this.view.status?.csrfToken, keepalive);
    }
    private localStop() {
        ++this.epoch;
        stop(this.stream);
        this.stream = null;
        if (this.events) {
            this.events.onopen = this.events.onclose = this.events.onerror = this.events.onmessage = null;
            this.events.close();
            this.events = null;
        }
        this.peer?.close();
        this.peer = null;
        this.env.stopPlayback();
        this.update({ phase: 'idle', muted: false, busy: false, startedAt: null });
    }
    async refresh() {
        if (this.disposed || this.pollBusy)
            return;
        this.pollBusy = true;
        const epoch = this.epoch, leaseAtRequest = this.lease;
        try {
            const status: VoiceStatus = await this.env.request('/status');
            if (this.disposed || epoch !== this.epoch || leaseAtRequest !== this.lease || status.revision < (this.view.status?.revision ?? -1))
                return;
            this.update({ status });
            const lease = this.lease;
            if (lease && (status.callId !== lease.callId || status.generation !== lease.generation || status.clientInstanceId !== this.clientInstanceId || !['preparing', 'active'].includes(status.phase) || !status.supported)) {
                this.lease = null;
                this.localStop();
                this.update({ error: 'The call ended or moved to another device.' });
            }
            else if (lease && status.leaseExpiresAt) {
                lease.leaseExpiresAt = status.leaseExpiresAt;
            }
            this.checkExpiry();
        }
        catch {
            if (epoch !== this.epoch || leaseAtRequest !== this.lease)
                return;
            if (this.lease || this.view.busy)
                await this.end('status_unavailable');
            this.update({ status: null, error: 'Call status is unavailable. Refresh status before calling.' });
        }
        finally {
            this.pollBusy = false;
        }
    }
    checkExpiry() {
        if (this.lease && (!Number.isFinite(expiry(this.lease.leaseExpiresAt)) || expiry(this.lease.leaseExpiresAt) <= this.env.now()))
            void this.end('lease_expired');
    }
    private async confirmReady() {
        const epoch = this.epoch, lease = this.lease;
        if (!lease || this.view.phase !== 'connecting' || this.peer?.connectionState !== 'connected' || this.events?.readyState !== 'open' || this.readyEpoch === epoch)
            return;
        this.readyEpoch = epoch;
        try {
            const result = await this.operation('ready', {}, lease);
            if (epoch !== this.epoch || lease !== this.lease)
                return;
            if (this.env.now() >= this.connectingDeadline) {
                await this.end('connecting_timeout');
                return;
            }
            this.checkExpiry();
            if (epoch === this.epoch && this.peer?.connectionState === 'connected' && this.events?.readyState === 'open' && result?.ready === true) {
                this.update({ phase: 'active', busy: false, startedAt: this.env.now() });
            }
        }
        catch {
            if (epoch === this.epoch) {
                this.update({ error: 'Call readiness could not be confirmed.' });
                await this.end('readiness_failed');
            }
        }
        finally {
            if (this.readyEpoch === epoch)
                this.readyEpoch = null;
        }
    }
    async tick() {
        if (this.view.phase === 'connecting' && this.env.now() >= this.connectingDeadline)
            await this.end('connecting_timeout');
        this.checkExpiry();
        await this.confirmReady();
        if (!this.lease || this.heartbeatBusy || this.env.now() < this.nextHeartbeat)
            return;
        this.heartbeatBusy = true;
        const lease = this.lease;
        this.nextHeartbeat = this.env.now() + lease.heartbeatMs;
        try {
            const result = await this.operation('heartbeat', { sequence: ++this.sequence }, lease);
            if (this.lease === lease && result?.leaseExpiresAt)
                lease.leaseExpiresAt = result.leaseExpiresAt;
        }
        catch {
            if (this.lease === lease)
                await this.end('heartbeat_failed');
        }
        finally {
            this.heartbeatBusy = false;
        }
    }
    async start(switchHere = false) {
        const status = this.view.status;
        if (this.disposed || this.view.busy || this.lease)
            return;
        if (!this.env.secure()) {
            this.update({ error: 'Microphone calls need a trusted HTTPS origin or localhost.' });
            return;
        }
        if (!status?.supported || !status.csrfToken || ['ending', 'needs_reconcile'].includes(status.phase))
            return;
        if (status.phase !== 'idle' && !switchHere)
            return;
        const epoch = ++this.epoch;
        this.connectingDeadline = this.env.now() + 30000;
        this.update({ phase: 'connecting', busy: true, error: null });
        let lease: Reservation | null = null;
        try {
            const body = { requestId: this.env.uuid(), clientInstanceId: this.clientInstanceId, requestedDeviceLabel: 'This browser' };
            lease = await this.env.request(switchHere ? `/calls/${encodeURIComponent(status.callId!)}/switch` : '/calls', switchHere ? { ...body, generation: status.generation } : body, status.csrfToken);
            if (this.disposed || epoch !== this.epoch) {
                await this.operation('end', { requestId: this.env.uuid(), reason: 'cancelled' }, lease, true);
                return;
            }
            this.lease = lease;
            if (!lease)
                throw new Error('reservation');
            this.sequence = 0;
            this.nextHeartbeat = this.env.now();
            this.checkExpiry();
            if (epoch !== this.epoch)
                return;
            const stream = await this.env.getUserMedia();
            if (this.disposed || epoch !== this.epoch) {
                stop(stream);
                return;
            }
            this.stream = stream;
            stream.getAudioTracks().forEach(track => { track.onended = () => { if (this.stream === stream)
                void this.end('microphone_ended'); }; });
            const peer = this.env.createPeer();
            this.peer = peer;
            stream.getAudioTracks().forEach(track => peer.addTrack(track, stream));
            const events = peer.createDataChannel('oai-events');
            this.events = events;
            events.onopen = () => { if (epoch === this.epoch)
                void this.confirmReady(); };
            const channelLost = () => {
                if (epoch !== this.epoch)
                    return;
                this.update({ error: 'The call connection closed. Start a new call to reconnect.' });
                void this.end('events_channel_lost');
            };
            events.onclose = channelLost;
            events.onerror = channelLost;
            let observations = 0;
            events.onmessage = event => {
                if (epoch !== this.epoch || observations >= 128)
                    return;
                observations++;
                if (typeof event.data !== 'string' || event.data.length > 4096)
                    return;
                try {
                    const value: unknown = JSON.parse(event.data);
                    if (!value || typeof value !== 'object' || Array.isArray(value))
                        return;
                    const type = (value as {
                        type?: unknown;
                    }).type;
                    if (typeof type !== 'string' || type.length > 128)
                        return;
                }
                catch { }
            };
            peer.ontrack = event => {
                if (epoch !== this.epoch)
                    return;
                const remote = event.streams[0] || new MediaStream([event.track]);
                void this.env.play(remote).catch(() => { if (epoch === this.epoch) {
                    this.update({ error: 'Audio playback failed. End the call and try again.' });
                    void this.end('playback_failed');
                } });
            };
            peer.onconnectionstatechange = () => {
                if (epoch !== this.epoch)
                    return;
                if (peer.connectionState === 'connected')
                    void this.confirmReady();
                if (['failed', 'disconnected', 'closed'].includes(peer.connectionState))
                    void this.end('connection_lost');
            };
            await peer.setLocalDescription(await peer.createOffer());
            if (epoch !== this.epoch)
                return;
            await waitForIce(peer);
            if (epoch !== this.epoch)
                return;
            const answer = await this.operation('offer', { sdp: peer.localDescription?.sdp }, lease);
            if (epoch !== this.epoch)
                return;
            await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
        }
        catch (error) {
            if (epoch !== this.epoch)
                return;
            this.update({ error: (error as {
                    name?: string;
                })?.name === 'NotAllowedError' ? 'Microphone permission was denied. Allow microphone access in your browser, then click Call Resident again.' : 'The call could not connect. Check call status and try again.' });
            await this.end('connection_failed');
        }
    }
    async setMuted(muted: boolean) {
        if (!this.lease || this.view.phase !== 'active' || this.view.busy)
            return;
        const epoch = this.epoch;
        const lease = this.lease;
        this.update({ busy: true });
        try {
            if (muted) {
                stop(this.stream);
                this.stream = null;
                this.update({ muted: true });
            }
            else {
                const stream = await this.env.getUserMedia();
                if (epoch !== this.epoch) {
                    stop(stream);
                    return;
                }
                this.stream = stream;
                stream.getAudioTracks().forEach(track => { track.onended = () => { if (this.stream === stream)
                    void this.end('microphone_ended'); }; });
                const sender = this.peer?.getSenders().find(s => s.track?.kind === 'audio');
                if (!sender)
                    throw new Error('No audio sender');
                await sender.replaceTrack(stream.getAudioTracks()[0]);
                if (epoch !== this.epoch)
                    return;
                this.update({ muted: false });
            }
            await this.operation('mute', { muted }, lease);
        }
        catch {
            if (epoch === this.epoch) {
                this.update({ error: 'Microphone change failed. The call has ended.' });
                await this.end('mute_failed');
            }
        }
        finally {
            if (epoch === this.epoch)
                this.update({ busy: false });
        }
    }
    async end(reason = 'hangup') {
        const lease = this.lease;
        this.lease = null;
        this.localStop();
        if (lease) {
            try {
                await this.operation('end', { requestId: this.env.uuid(), reason }, lease, true);
            }
            catch {
                this.update({ error: 'Microphone and playback stopped. Server closure is unconfirmed; wait for call status.' });
            }
        }
    }
    dispose() { this.disposed = true; void this.end('page_closed'); this.listeners.clear(); }
}
function waitForIce(peer: RTCPeerConnection): Promise<void> {
    if (peer.iceGatheringState === 'complete')
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        const finish = (error?: Error) => { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', onChange); peer.removeEventListener('connectionstatechange', onChange); error ? reject(error) : resolve(); };
        const onChange = () => { if (peer.connectionState === 'closed')
            finish(new Error('closed'));
        else if (peer.iceGatheringState === 'complete')
            finish(); };
        const timer = setTimeout(() => finish(new Error('ICE timeout')), 10000);
        peer.addEventListener('icegatheringstatechange', onChange);
        peer.addEventListener('connectionstatechange', onChange);
    });
}
export function browserVoiceEnvironment(audio: HTMLAudioElement): VoiceEnvironment {
    return {
        request: async (path, body, csrf, keepalive) => {
            const response = await fetch(`/api/v1/ledger/resident/voice${path}`, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', keepalive, headers: body === undefined ? undefined : { 'content-type': 'application/json', 'x-earmark-csrf': csrf || '' }, body: body === undefined ? undefined : JSON.stringify(body) });
            if (!response.ok)
                throw new Error('Voice request failed');
            return response.json();
        },
        getUserMedia: () => navigator.mediaDevices.getUserMedia({ video: false, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
        createPeer: () => new RTCPeerConnection(),
        play: async (stream) => { audio.srcObject = stream; await audio.play(); },
        stopPlayback: () => { audio.pause(); const stream = audio.srcObject as MediaStream | null; stop(stream); audio.srcObject = null; },
        uuid: () => globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => { const n = Math.floor(Math.random() * 16); return (char === 'x' ? n : (n & 3) | 8).toString(16); }), now: () => Date.now(),
        secure: () => window.top === window.self && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia,
    };
}
