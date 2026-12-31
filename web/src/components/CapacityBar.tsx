import { useState } from "react";
import { useVitals, type DeviceCapacity } from "../live";
import Modal from "./Modal";
import Icon from "./Icon";
import "./capacity.css";
type Space = DeviceCapacity["ram"];
function used(space: Space) { return Math.round(100 * (1 - space.available / space.total)); }
function size(bytes: number, memory = false) {
    const large = !memory && bytes >= 1e12;
    const value = bytes / (memory ? 2 ** 30 : large ? 1e12 : 1e9);
    return Number(value.toFixed(large ? 2 : 1)) + (memory ? " GiB" : large ? " TB" : " GB");
}
function metrics(d: DeviceCapacity) {
    return [
        { label: "CPU", value: d.cpu, note: d.cores + " logical cores" },
        { label: "RAM", value: used(d.ram), note: size(d.ram.available, true) + " of " + size(d.ram.total, true) + " available" },
        ...d.gpu !== null || d.gpuCores !== null ? [{ label: "GPU", value: d.gpu, note: d.gpuCores ? d.gpuCores + " cores" : "" }] : [],
        ...d.disks.map((disk, i) => ({ label: i ? "Vol " + (i + 1) : "Disk", value: used(disk),
            note: size(disk.available) + " of " + size(disk.total) + " free" })),
    ];
}
function deviceLabel(name: string) { return name === "hub" ? "Resident" : name; }
function reading(value: number | null) { return value === null ? "—" : value + "%"; }
function Meter({ value }: {
    value: number | null;
}) {
    return <span className="capacity-meter" aria-hidden><span style={{ width: (value ?? 0) + "%", background: (value ?? 0) >= 90 ? "var(--warn)" : "var(--accent)" }}/></span>;
}
export default function CapacityBar() {
    const devices = useVitals()?.capacity ?? [];
    const [open, setOpen] = useState(false);
    if (!devices.length && !open)
        return null;
    return <>
    {!!devices.length && <div className="capacity-slot">
      <button type="button" className="capacity-toggle" aria-label="Device capacity" aria-haspopup="dialog" title="Device capacity" onClick={() => setOpen(true)}>
        <span className="capacity-summary"><Icon name="chart"/><span>Device capacity</span></span>
        {devices.length <= 5 && <span className="capacity-strip">
          {devices.map(d => <span className="capacity-cell" key={d.name}>
            <span className="capacity-readings">
              <strong><span>{deviceLabel(d.name)}</span></strong>
              {metrics(d).filter(m => !m.label.startsWith("Vol")).map(m => <span key={m.label} className={m.value !== null && m.value >= 90 ? "busy" : undefined} title={deviceLabel(d.name) + " · " + m.label + " " + reading(m.value)}>
                <small>{m.label}</small><b>{reading(m.value)}</b>
              </span>)}
            </span>
          </span>)}
        </span>}
      </button>
    </div>}
    {open && <Modal title="Device capacity" onClose={() => setOpen(false)}>
      <div className="capacity-list">
        {!devices.length && <p>Waiting for fresh device readings…</p>}
        {devices.map(d => <section key={d.name}>
          <h4>{deviceLabel(d.name)}{d.temperature !== null && <span>CPU {d.temperature} °C</span>}</h4>
          {metrics(d).map(m => <div className="capacity-row" key={m.label}>
            <span>{m.label}</span><Meter value={m.value}/><b>{reading(m.value)}</b><small>{m.note}</small>
          </div>)}
        </section>)}
        {!!devices.length && <p>Percentages show usage. Available RAM is estimated. Disk is the home volume. GPU and CPU temperature appear when reported.</p>}
      </div>
    </Modal>}
  </>;
}
