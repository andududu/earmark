export const ONLINE_MS = 10 * 60000;
export const HEARTBEAT_MS = 5 * 60000;
export function isOnline(lastSeen: string | null, now = Date.now()): boolean {
    if (!lastSeen)
        return false;
    const age = now - Date.parse(lastSeen);
    return age >= 0 && age < ONLINE_MS;
}
type Ingest = {
    ingest(batch: {
        machineName: string;
        agentVersion: string;
        events: [
        ];
        sessions: [
        ];
    }): unknown;
};
export function startSelfHeartbeat(ingestor: Ingest, machineName: string, agentVersion: string, every = HEARTBEAT_MS, schedule: (fn: () => void, ms: number) => unknown = setInterval): void {
    const beat = () => {
        try {
            ingestor.ingest({ machineName, agentVersion, events: [], sessions: [] });
        }
        catch (error) {
            console.error(`earmark: hub heartbeat failed: ${(error as Error).message}`);
        }
    };
    beat();
    schedule(beat, every);
}
