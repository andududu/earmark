const SPECS: Record<string, {
    bg: string;
    fg: string;
    title: string;
    glyph: JSX.Element;
}> = {
    "claude-code": {
        bg: "#D97757",
        fg: "#fff",
        title: "Claude Code",
        glyph: (<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
        <g stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M8 1.6v3.2M8 11.2v3.2M1.6 8h3.2M11.2 8h3.2M3.5 3.5l2.2 2.2M10.3 10.3l2.2 2.2M12.5 3.5l-2.2 2.2M5.7 10.3l-2.2 2.2"/>
        </g>
      </svg>),
    },
    codex: {
        bg: "#000000",
        fg: "#ffffff",
        title: "Codex CLI",
        glyph: (<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
        <g stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinejoin="round">
          {[0, 60, 120, 180, 240, 300].map((r) => (<path key={r} transform={`rotate(${r} 8 8)`} d="M8 2.2 L10.6 3.7 L10.6 6.7 L8 8 L5.4 6.7 L5.4 3.7 Z"/>))}
        </g>
      </svg>),
    },
    opencode: {
        bg: "#5b616e",
        fg: "#fff",
        title: "OpenCode",
        glyph: (<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
        <path d="M6 2.5C4.5 2.5 4.5 4 4.5 5.2c0 1.1-.2 2-1.7 2.3v1c1.5.3 1.7 1.2 1.7 2.3 0 1.2 0 2.7 1.5 2.7M10 2.5c1.5 0 1.5 1.5 1.5 2.7 0 1.1.2 2 1.7 2.3v1c-1.5.3-1.7 1.2-1.7 2.3 0 1.2 0 2.7-1.5 2.7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
      </svg>),
    },
    openclaw: {
        bg: "rgba(217, 72, 47, 0.14)",
        fg: "#d9482f",
        title: "OpenClaw",
        glyph: <span style={{ fontSize: 12, lineHeight: 1 }}>🦞</span>,
    },
    api: {
        bg: "#2a78d6",
        fg: "#fff",
        title: "Direct API",
        glyph: (<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
        <path d="M9 1.5L3.5 9H7.5L7 14.5L12.5 7H8.5z" fill="currentColor"/>
      </svg>),
    },
};
export const HARNESS_LABEL: Record<string, string> = {
    "claude-code": "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    openclaw: "OpenClaw",
    api: "API",
};
export default function HarnessIcon({ harness }: {
    harness: string;
}) {
    const s = SPECS[harness] ?? {
        bg: "var(--baseline)",
        fg: "var(--text-primary)",
        title: harness,
        glyph: <span style={{ fontSize: 10, fontWeight: 700 }}>{harness.slice(0, 1).toUpperCase()}</span>,
    };
    return (<span className="hicon" style={{ background: s.bg, color: s.fg }} title={s.title} aria-label={s.title}>
      {s.glyph}
    </span>);
}
