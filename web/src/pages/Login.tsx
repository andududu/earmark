import { useState } from "react";
import { api } from "../api";
export default function Login({ usersExist, setupManaged = false, onDone, }: {
    usersExist: boolean;
    setupManaged?: boolean;
    onDone: () => void;
}) {
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [setupCode, setSetupCode] = useState("");
    const [err, setErr] = useState<string | null>(null);
    const registering = !usersExist;
    async function submit() {
        setErr(null);
        try {
            if (registering)
                await api.register(username.trim(), password, setupCode);
            else
                await api.login(username.trim(), password);
            onDone();
        }
        catch (e) {
            setErr(String(e).replace(/^Error:\s*/, ""));
        }
    }
    return (<div style={{ maxWidth: 360, margin: "12vh auto 0" }}>
      <div className="card">
        <h3>{registering ? "Secure this hub" : "Sign in"}</h3>
        <p className="cap">
          {registering
            ? setupManaged
                ? "Enter the code printed by setup, then create the admin account. The code expires after 30 minutes; run setup again for a new one. Keep this page open. The setup command will finish connecting this computer."
                : "Enter the setup code from the hub terminal or service log, then create the admin account. The code expires after 30 minutes; restart the hub for a new one. Registration closes after this. Restart after registration to apply the saved network settings."
            : "earmark dashboard"}
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {registering && <input type="password" placeholder="setup code" aria-label="Setup code" value={setupCode} onChange={e => setSetupCode(e.target.value)} autoComplete="off"/>}
          <input type="text" placeholder="username" value={username} autoFocus onChange={(e) => setUsername(e.target.value)}/>
          <input type="password" placeholder={registering ? "password (min 8 chars)" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()}/>
          {err && (<div className="small" style={{ color: "var(--critical)" }}>
              {err}
            </div>)}
          <button className="btn" onClick={submit} disabled={!username.trim() || !password || (registering && (!setupCode.trim() || password.length < 8))}>
            {registering ? "Create account" : "Sign in"}
          </button>
        </div>
      </div>
    </div>);
}
