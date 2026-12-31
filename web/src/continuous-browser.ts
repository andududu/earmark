import type { CallEnvironment, CallAvailability, CallBackend, AudioProof } from './continuous-call';
import { openCallAudio } from './speech-audio';
import { ElevenCallRecognition, type CallSttAnyTicket, type CallSttSocket, type CallSttTicket } from './call-stt';
import { LocalCallRecognition, localSocketUrl, type LocalSttSocket } from './call-stt-local';
import { CallRecordClient } from './call-record';
import { audioPathEnded, audioPathGeneration, audioPathOpening, noteAudioRecord } from './call-audio-path';
const BASE = '/api/v1/ledger/resident/voice';
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;
const failure = (status: number) => Object.assign(Error('Call request refused'), { status });
export function browserCallBackend(): CallBackend {
    const json = async (path: string, body?: unknown, csrf?: string, signal?: AbortSignal, keepalive = false) => {
        const controller = new AbortController(), abort = () => controller.abort();
        if (signal?.aborted)
            abort();
        else
            signal?.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 8000);
        try {
            const response = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', keepalive, signal: controller.signal,
                ...(body === undefined ? {} : { headers: { 'content-type': 'application/json', 'x-earmark-csrf': csrf || '' }, body: JSON.stringify(body) }) });
            if (!response.ok)
                throw failure(response.status);
            return await response.json();
        }
        finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
        }
    };
    const query = (p: Omit<AudioProof, 'ledgerId'>) => new URLSearchParams({ clientInstanceId: p.clientInstanceId, generation: String(p.generation) });
    return {
        async status(signal) {
            const s = await json('/speech', undefined, undefined, signal);
            if (!s || typeof s.available !== 'boolean' || !/^[a-f0-9]{64}$/i.test(s.csrfToken) || !(s.binding === null || (uuid(s.binding?.sessionUuid) && positive(s.binding?.launchId))))
                throw Error('Invalid call identity');
            const a = s.audio;
            const configured = a?.configured === true;
            return { binding: s.binding, available: s.available, csrfToken: s.csrfToken, unavailableReason: typeof s.unavailableReason === 'string' ? s.unavailableReason : null,
                voice: { available: configured, provider: 'elevenlabs', reason: configured ? null : typeof a?.reason === 'string' ? a.reason : 'ElevenLabs is not configured; replies remain in text.' } } satisfies CallAvailability;
        },
        lease: (clientInstanceId, csrf, signal) => json('/speech/lease', { clientInstanceId }, csrf, signal),
        async sttTicket(clientInstanceId, generation, csrf, signal) {
            const controller = new AbortController(), abort = () => controller.abort();
            if (signal.aborted)
                abort();
            else
                signal.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(abort, 12000);
            try {
                const response = await fetch(BASE + '/speech/stt-token', { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
                    headers: { 'content-type': 'application/json', 'x-earmark-csrf': csrf }, body: JSON.stringify({ clientInstanceId, generation, accept: ['local'] }) });
                const body = await response.json().catch(() => null);
                if (!response.ok)
                    throw Object.assign(failure(response.status), { reason: typeof body?.reason === 'string' ? body.reason : null });
                if (body?.kind === 'local') {
                    if (typeof body.url !== 'string' || !body.url.startsWith(BASE + '/speech/stt-local?ticket='))
                        throw Error('Invalid transcription ticket');
                    return { kind: 'local', url: localSocketUrl(body.url, location), ...(typeof body.model === 'string' ? { model: body.model } : {}) } satisfies CallSttAnyTicket;
                }
                if (typeof body?.token !== 'string' || body.url !== 'wss://api.elevenlabs.io/v1/speech-to-text/realtime' || typeof body.model_id !== 'string')
                    throw Error('Invalid transcription ticket');
                return { token: body.token, url: body.url, model_id: body.model_id } satisfies CallSttTicket;
            }
            finally {
                clearTimeout(timeout);
                signal.removeEventListener('abort', abort);
            }
        },
        async release(clientInstanceId, generation, csrf) { const result = await json('/speech/release', { clientInstanceId, generation }, csrf, undefined, true); return result?.released === true; },
        submit: (payload, csrf, signal) => json('/speech/utterances', payload, csrf, signal),
        draft: (payload, csrf, signal) => json('/speech/drafts', payload, csrf, signal),
        read: (proof, signal, afterLedgerId) => { const q = query(proof); if (afterLedgerId !== undefined) {
            q.set('afterLedgerId', String(afterLedgerId));
            q.set('waitMs', '5000');
        } return json(`/speech/utterances/${encodeURIComponent(proof.utteranceId)}?${q}`, undefined, undefined, signal); },
        async audioFailure(proof, signal) {
            const q = query(proof);
            q.set('ledgerId', String(proof.ledgerId));
            const result = await json(`/speech/utterances/${encodeURIComponent(proof.utteranceId)}/latency?${q}`, undefined, undefined, signal);
            const reason = result?.audio?.reason;
            const safe = typeof reason === 'string' && /^(?:eleven_(?:unexpected_payload|unexpected_format|unauthorized|quota|voice_not_found|rate_limited|timeout|unreachable|http_[1-5][0-9]{2})|first_byte_timeout|total_timeout|frame_misaligned|no_audio|provider_error|proof_revoked)$/.test(reason);
            return { reason: result?.audio?.outcome === 'failed' && safe ? reason : null };
        },
        async audio(proof, csrf, signal) {
            const controller = new AbortController(), abort = () => controller.abort();
            if (signal.aborted)
                abort();
            else
                signal.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(abort, 8000);
            let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
            const cleanup = () => { clearTimeout(timeout); signal.removeEventListener('abort', abort); };
            try {
                const response = await fetch(`${BASE}/speech/utterances/${encodeURIComponent(proof.utteranceId)}/audio`, { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
                    headers: { 'content-type': 'application/json', 'x-earmark-csrf': csrf }, body: JSON.stringify({ clientInstanceId: proof.clientInstanceId, generation: proof.generation, ledgerId: proof.ledgerId }) });
                clearTimeout(timeout);
                if (!response.ok) {
                    const body = await response.json().catch(() => null);
                    const reason = body?.reason === 'local_not_configured' || body?.reason === 'voice_unavailable' ? body.reason : null;
                    throw Object.assign(failure(response.status), { reason });
                }
                const parts = (response.headers.get('content-type') || '').toLowerCase().split(';').map(v => v.trim()), params = Object.fromEntries(parts.slice(1).map(v => v.split('=')));
                if (parts[0] !== 'audio/pcm' || params.rate !== '24000' || params.channels !== '1' || params.format !== 's16le' || response.headers.get('x-earmark-audio-rate') !== '24000' || response.headers.get('x-earmark-audio-channels') !== '1' || response.headers.get('x-earmark-audio-format') !== 's16le' || !response.body) {
                    void response.body?.cancel().catch(() => { });
                    throw Error('Unsupported or unverified ElevenLabs audio format');
                }
                reader = response.body.getReader();
                return new Response(new ReadableStream<Uint8Array>({
                    async pull(output) {
                        try {
                            const part = await reader!.read();
                            if (part.done) {
                                cleanup();
                                output.close();
                            }
                            else
                                output.enqueue(part.value);
                        }
                        catch (error) {
                            cleanup();
                            output.error(error);
                        }
                    },
                    async cancel() { abort(); cleanup(); await reader?.cancel().catch(() => { }); },
                }), { headers: response.headers });
            }
            catch (error) {
                abort();
                cleanup();
                await reader?.cancel().catch(() => { });
                throw error;
            }
        },
    };
}
export function recordingBackend(backend: CallBackend, rec: CallRecordClient): CallBackend {
    const safe = (fn: () => void) => { try {
        fn();
    }
    catch { } };
    return {
        ...backend,
        async status(signal) { const s = await backend.status(signal); safe(() => { rec.csrf = s.csrfToken; }); return s; },
        async lease(clientInstanceId, csrf, signal) {
            const lease = await backend.lease(clientInstanceId, csrf, signal);
            safe(() => { rec.csrf = csrf; if (Number.isSafeInteger(lease?.generation))
                rec.start({ clientInstanceId, generation: lease.generation }, lease.recording?.enabled); });
            return lease;
        },
        async release(clientInstanceId, generation, csrf) {
            try {
                await rec.stop();
            }
            catch { }
            return backend.release(clientInstanceId, generation, csrf);
        },
        async submit(payload, csrf, signal) {
            safe(() => rec.event({ kind: 'submit', utteranceId: payload.utteranceId }));
            return backend.submit(payload, csrf, signal);
        },
        async audio(proof, csrf, signal) {
            const ids = { utteranceId: proof.utteranceId, ledgerId: proof.ledgerId };
            safe(() => rec.event({ kind: 'piece-request', ...ids }));
            let response: Response;
            try {
                response = await backend.audio(proof, csrf, signal);
            }
            catch (error) {
                safe(() => rec.event({ kind: 'piece-error', ...ids, status: (error as {
                        status?: number;
                    })?.status ?? null }));
                throw error;
            }
            if (!response.body)
                return response;
            const reader = response.body.getReader();
            let bytes = 0, first = true;
            return new Response(new ReadableStream<Uint8Array>({
                async pull(output) {
                    try {
                        const part = await reader.read();
                        if (part.done) {
                            safe(() => rec.event({ kind: 'piece-received', ...ids, bytes }));
                            output.close();
                            return;
                        }
                        if (first) {
                            first = false;
                            safe(() => rec.event({ kind: 'piece-first-bytes', ...ids }));
                        }
                        bytes += part.value.byteLength;
                        output.enqueue(part.value);
                    }
                    catch (error) {
                        safe(() => rec.event({ kind: 'piece-stream-error', ...ids, bytes }));
                        output.error(error);
                    }
                },
                async cancel(reason) { safe(() => rec.event({ kind: 'piece-cancel', ...ids, bytes })); await reader.cancel(reason).catch(() => { }); },
            }), { headers: response.headers });
        },
    };
}
const log = (evidence: unknown) => { noteAudioRecord(evidence); try {
    console.info('[call-turn]', JSON.stringify(evidence));
}
catch { } };
export const audioPathFromLocation = (): 'web' | 'element' => { try {
    return new URLSearchParams(globalThis.location?.search ?? '').get('audioPath') === 'element' ? 'element' : 'web';
}
catch {
    return 'web';
} };
export function browserContinuousEnvironment(): CallEnvironment {
    const rec = new CallRecordClient({ fetch: (input, init) => fetch(input, init), now: Date.now, timer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id) });
    const record = (e: Record<string, unknown>) => { try {
        rec.event(e);
    }
    catch { } };
    const logAndRecord = (evidence: unknown) => { log(evidence); record({ kind: 'turn', ...(evidence as Record<string, unknown>) }); };
    return {
        backend: recordingBackend(browserCallBackend(), rec),
        log: logAndRecord,
        features: () => {
            try {
                if (!window.isSecureContext || window.top !== window.self)
                    return { supported: false, reason: 'Open the dashboard directly over HTTPS or localhost to call.' };
                if (typeof WebSocket !== 'function')
                    return { supported: false, reason: 'This browser cannot open the transcription connection. Use text.' };
                if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext !== 'function' || typeof AudioWorkletNode !== 'function')
                    return { supported: false, reason: 'This device cannot provide the local audio controls needed for continuous calling.' };
                return { supported: true, reason: null };
            }
            catch {
                return { supported: false, reason: 'Audio access is unavailable in this browser.' };
            }
        },
        recognition: ({ audio, ticket }) => new ElevenCallRecognition(audio, {
            ticket, socket: url => new WebSocket(url) as unknown as CallSttSocket,
            divert: (t, a) => new LocalCallRecognition(a, { socket: url => { const ws = new WebSocket(url); ws.binaryType = 'arraybuffer'; return ws as unknown as LocalSttSocket; },
                timer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id) }, t),
            timer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id), clock: () => performance.now()
        }),
        openAudio: async (sample, fault, signal, devicePause) => {
            const audioPath = audioPathOpening(), generation = audioPathGeneration();
            signal.addEventListener('abort', () => audioPathEnded(generation), { once: true });
            const audio = await openCallAudio(s => { try {
                rec.sample(s);
            }
            catch { } sample(s); }, fault, signal, devicePause && (paused => { record({ kind: paused ? 'device-pause' : 'device-resume' }); devicePause(paused); }), { audioPath, log: logAndRecord });
            const tap = audio.microphonePcm;
            if (!tap)
                return audio;
            return { ...audio, microphonePcm(sink) {
                    let rate = 0;
                    const pcm = tap(frame => { sink(frame); if (rate && rec.active) {
                        try {
                            rec.micFrame(frame, rate);
                        }
                        catch { }
                    } });
                    rate = pcm.sampleRate;
                    return pcm;
                } };
        },
        uuid: () => {
            if (typeof globalThis.crypto?.randomUUID === 'function')
                return globalThis.crypto.randomUUID();
            const bytes = new Uint8Array(16);
            if (globalThis.crypto?.getRandomValues)
                globalThis.crypto.getRandomValues(bytes);
            else
                for (let i = 0; i < 16; i++)
                    bytes[i] = Math.floor(Math.random() * 256);
            bytes[6] = (bytes[6] & 15) | 64;
            bytes[8] = (bytes[8] & 63) | 128;
            const h = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        }, language: () => navigator.language || 'en-GB', now: Date.now, clock: () => performance.now(), timer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id),
    };
}
