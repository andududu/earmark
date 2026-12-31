export interface Point {
    x: number;
    y: number;
}
export function networkLayout(handles: string[], links: {
    source: string;
    target: string;
}[]): Map<string, Point> {
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const points = [...handles].sort().map((handle, i, all) => {
        const angle = i * goldenAngle - Math.PI / 2, radius = Math.sqrt((i + .5) / all.length);
        return { handle, x: 500 + Math.cos(angle) * radius * 310, y: 350 + Math.sin(angle) * radius * 240, vx: 0, vy: 0 };
    });
    if (points.length === 1)
        return new Map([[points[0].handle, { x: 500, y: 350 }]]);
    const byHandle = new Map(points.map(p => [p.handle, p]));
    const edges = links.map(l => [byHandle.get(l.source), byHandle.get(l.target)] as const).filter(([a, b]) => a && b);
    for (let step = 0; step < 300; step++) {
        for (let i = 0; i < points.length; i++)
            for (let j = i + 1; j < points.length; j++) {
                const a = points[i], b = points[j];
                const dx = b.x - a.x || 0.1, dy = b.y - a.y || 0.1;
                const d = Math.max(10, Math.hypot(dx / 1.45, dy));
                const force = Math.min(3, 1500 / (d * d)) + Math.max(0, 100 - d) * 0.025;
                a.vx -= dx / d * force;
                a.vy -= dy / d * force;
                b.vx += dx / d * force;
                b.vy += dy / d * force;
            }
        for (const [a, b] of edges) {
            const dx = b!.x - a!.x, dy = b!.y - a!.y, d = Math.max(1, Math.hypot(dx, dy));
            const force = (d - 185) * 0.009;
            a!.vx += dx / d * force;
            a!.vy += dy / d * force;
            b!.vx -= dx / d * force;
            b!.vy -= dy / d * force;
        }
        for (const p of points) {
            p.vx = (p.vx + (500 - p.x) * 0.0015) * 0.72;
            p.vy = (p.vy + (350 - p.y) * 0.0015) * 0.72;
            p.x += p.vx;
            p.y += p.vy;
        }
    }
    const center = {
        x: points.reduce((sum, p) => sum + p.x, 0) / (points.length || 1),
        y: points.reduce((sum, p) => sum + p.y, 0) / (points.length || 1),
    };
    const extent = Math.max(1, ...points.map(p => Math.hypot((p.x - center.x) / 410, (p.y - center.y) / 250)));
    return new Map(points.map(p => [p.handle, { x: 500 + (p.x - center.x) / extent, y: 330 + (p.y - center.y) / extent }]));
}
