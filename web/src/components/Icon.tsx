import type { JSX } from "react";
const PATHS: Record<string, JSX.Element> = {
    speaker: <><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></>,
    stop: <rect x="6" y="6" width="12" height="12" rx="2"/>,
    phone: <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>,
    pin: <><path d="M12 17v5"/><path d="M9 10.8V4h6v6.8l2.6 2.6c.4.4.4.9.4 1.4V16H6v-1.2c0-.5 0-1 .4-1.4z"/><path d="M8 4h8"/></>,
    chat: <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5z"/>,
    network: <><circle cx="12" cy="5" r="3"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/><path d="m10.5 7.5-4 8m7-8 4 8M8 18h8"/></>,
    expand: <path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/>,
    collapse: <path d="M3 8h5V3M21 8h-5V3M8 21v-5H3M16 21v-5h5"/>,
    at: <><circle cx="12" cy="12" r="4"/><path d="M16 8v7a3 3 0 0 0 6 0v-3A10 10 0 1 0 6 20"/></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 6.1a8 8 0 0 1 13.6 4M4.3 13.9a8 8 0 0 0 13.6 4"/></>,
    user: <><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></>,
    key: <><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/></>,
    users: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/><circle cx="9" cy="7" r="4"/></>,
    home: (<>
      <path d="M3 11 12 3l9 8"/>
      <path d="M5 10v11h14V10"/>
    </>),
    tag: (<>
      <path d="M12 2H2v10l9.3 9.3a1.4 1.4 0 0 0 2 0l8.6-8.6a1.4 1.4 0 0 0 0-2L12 2z"/>
      <circle cx="7" cy="7" r="1.2"/>
    </>),
    list: (<>
      <path d="M8 6h13M8 12h13M8 18h13"/>
      <path d="M3 6h.01M3 12h.01M3 18h.01"/>
    </>),
    bot: (<>
      <rect x="5" y="8" width="14" height="12" rx="2"/>
      <path d="M12 8V4M9 13h.01M15 13h.01M2 15h3M19 15h3M9 17h6"/>
    </>),
    chart: <path d="M3 21h18M7 21V9M12 21V4M17 21v-8"/>,
    swap: <path d="M3 7h17l-4-4M21 17H4l4 4"/>,
    sliders: (<>
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3"/>
      <path d="M1 14h6M9 8h6M17 16h6"/>
    </>),
    folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>,
    laptop: (<>
      <rect x="4" y="4" width="16" height="11" rx="1.5"/>
      <path d="M2 19h20"/>
    </>),
    terminal: (<>
      <rect x="3" y="4" width="18" height="16" rx="2"/>
      <path d="M7 9l3 3-3 3M13 15h4"/>
    </>),
    enter: (<>
      <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/>
      <path d="M10 17l5-5-5-5M15 12H3"/>
    </>),
    eye: (<>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/>
      <circle cx="12" cy="12" r="3"/>
    </>),
    eyeOff: <><path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.2M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M2 2l20 20"/></>,
    doc: (<>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <path d="M14 2v6h6M8 13h8M8 17h5"/>
    </>),
    send: <path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>,
    reply: <path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>,
    alert: (<>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>
      <path d="M12 9v4M12 17h.01"/>
    </>),
    pulse: <path d="M22 12h-4l-3 9L9 3l-3 9H2"/>,
    clock: (<>
      <circle cx="12" cy="12" r="9"/>
      <path d="M12 7v5l3 2"/>
    </>),
    branch: (<>
      <path d="M6 3v12"/>
      <circle cx="6" cy="18" r="3"/>
      <circle cx="18" cy="6" r="3"/>
      <path d="M18 9a9 9 0 0 1-9 9"/>
    </>),
    copy: (<>
      <rect x="9" y="9" width="11" height="11" rx="2"/>
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
    </>),
    x: <path d="M18 6 6 18M6 6l12 12"/>,
    nudge: <><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></>,
    menu: <path d="M4 7h16M4 12h16M4 17h16"/>,
    "panel-right": <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></>,
    "panel-left": <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
    external: <><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></>,
    inbox: <><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></>,
    chevron: <path d="M6 9l6 6 6-6"/>,
    check: <path d="M20 6 9 17l-5-5"/>,
    image: <><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></>,
    wand: <><path d="m21.6 3.6-1.2-1.2a1.2 1.2 0 0 0-1.7 0L2.4 18.6a1.2 1.2 0 0 0 0 1.7l1.2 1.2a1.2 1.2 0 0 0 1.7 0L21.6 5.4a1.2 1.2 0 0 0 0-1.8z"/><path d="m14 7 3 3M5 6v4M19 14v4M10 2v2M7 8H3M21 16h-4M11 3H9"/></>,
    plus: <path d="M12 5v14M5 12h14"/>,
    download: <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>,
    clip: <path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/>,
    mic: <><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></>,
    grid: (<>
      <rect x="3" y="3" width="7" height="7" rx="1"/>
      <rect x="14" y="3" width="7" height="7" rx="1"/>
      <rect x="3" y="14" width="7" height="7" rx="1"/>
      <rect x="14" y="14" width="7" height="7" rx="1"/>
    </>),
    rows: <path d="M3 5h18M3 10h18M3 15h18M3 20h18"/>,
    box: (<>
      <path d="M3 7h18v4H3z"/>
      <path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8M10 15h4"/>
    </>),
};
export type IconName = keyof typeof PATHS;
export default function Icon({ name, size = 14, className }: {
    name: IconName;
    size?: number;
    className?: string;
}) {
    return (<svg className={`ic ${className ?? ""}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {PATHS[name]}
    </svg>);
}
