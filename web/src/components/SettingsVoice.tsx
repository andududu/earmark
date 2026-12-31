import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type SpeechSettings } from "../api";
import Dropdown, { type DropdownOption } from "./Dropdown";
import Icon from "./Icon";
import { localVoiceName, speechPlayer, useMessageSpeech } from "../messageSpeech";
const DEFAULT = "__default__";
const SAMPLE_ID = "settings-voice-sample";
const SAMPLE = "Hi Owner, this is how I'll sound when you play one of my messages.";
const CATEGORY: Record<string, string> = { premade: "ElevenLabs voices", cloned: "Your voices", generated: "Your voices", professional: "Your voices" };
export default function SettingsVoice() {
    const [settings, setSettings] = useState<SpeechSettings | null>(null);
    const [voices, setVoices] = useState<{
        id: string;
        name: string;
        category: string | null;
    }[] | null>(null);
    const [error, setError] = useState(""), [voicesError, setVoicesError] = useState(""), [busy, setBusy] = useState(false);
    const sample = useMessageSpeech(SAMPLE_ID);
    const load = useCallback(async () => {
        let s: SpeechSettings;
        try {
            s = await api.speechSettings();
            setSettings(s);
        }
        catch (e) {
            setError((e as {
                status?: number;
            }).status === 404 ? "Not available on this hub." : (e as Error).message);
            return;
        }
        if (s.provider && s.provider !== "elevenlabs" && s.fallback_available === false)
            return;
        try {
            setVoices((await api.speechVoices()).voices);
        }
        catch (e) {
            setVoicesError((e as Error).message);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);
    const options = useMemo<DropdownOption[]>(() => {
        if (!settings)
            return [];
        const named = new Map((voices ?? []).map(v => [v.id, v.name]));
        const list: DropdownOption[] = [{ value: DEFAULT, label: `Default · ${named.get(settings.default_voice_id) ?? settings.default_voice_id}` }];
        for (const v of voices ?? [])
            list.push({ value: v.id, label: v.name || v.id, group: CATEGORY[v.category ?? ""] ?? "Other voices" });
        if (settings.source === "setting" && !named.has(settings.voice_id))
            list.push({ value: settings.voice_id, label: settings.voice_id, hint: "not in the list" });
        return list;
    }, [settings, voices]);
    if (!settings)
        return <section className="settings-section"><h2>Voice</h2>{error && <p role="alert" className="settings-error">{error}</p>}</section>;
    const choose = async (value: string) => {
        if (busy)
            return;
        speechPlayer.stop();
        setBusy(true);
        setError("");
        try {
            setSettings(await api.setSpeechVoice(value === DEFAULT ? null : value, settings.csrf_token));
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    };
    const playing = sample.phase !== "idle";
    const local = settings.provider && settings.provider !== "elevenlabs" ? localVoiceName(settings.provider) : null;
    const noBackup = !!local && settings.fallback_available === false;
    return <section className="settings-section"><h2>Voice</h2>
    <div className="settings-row"><div><b>{local ? "Backup voice" : "Resident's voice"}</b>
      <p>{!settings.available ? settings.reason : noBackup ? `Messages use ${local}, like calls. No ElevenLabs key, so no backup.` : local ? `Messages use ${local}, like calls. This voice stands in if it fails.` : "Used when you play a message."}</p></div>
      <span className="settings-actions">
        {!noBackup && <Dropdown ariaLabel={local ? "Backup voice" : "Resident's voice"} value={settings.source === "setting" ? settings.voice_id : DEFAULT} onChange={value => void choose(value)} options={options} groupOrder={["ElevenLabs voices", "Your voices", "Other voices"]} triggerClassName="dropdown-input"/>}
        {settings.available && <button className="btn secondary" aria-pressed={playing} onClick={() => speechPlayer.toggle(SAMPLE_ID, SAMPLE, settings.csrf_token)}>
          <Icon name={playing ? "stop" : "speaker"}/> {playing ? "Stop" : "Play sample"}</button>}
      </span>
    </div>
    {(error || sample.error || voicesError) && <p role="alert" className="settings-error">{error || sample.error || `Voices: ${voicesError}`}</p>}
  </section>;
}
