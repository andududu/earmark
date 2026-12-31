import type { Point } from "./networkLayout";
import type { HierarchyTie } from "./MapHierarchy";
export interface MapTree {
    parentOf: Map<string, string>;
    childrenOf: Map<string, string[]>;
    hiddenBy: Map<string, string>;
    hiddenCount: Map<string, number>;
    tieOf: Map<string, HierarchyTie>;
}
export function mapTree(shown: readonly string[], ties: readonly HierarchyTie[], collapsed: ReadonlySet<string> = new Set()): MapTree {
    const full = new Map<string, HierarchyTie>();
    const ordered = [...ties].sort((a, b) => Number(a.source === "launch") - Number(b.source === "launch"));
    const reaches = (from: string, target: string) => {
        for (let at: string | undefined = from, steps = 0; at && steps < 200; at = full.get(at)?.parent, steps++)
            if (at === target)
                return true;
        return false;
    };
    for (const t of ordered)
        if (!full.has(t.child) && t.parent !== t.child && !reaches(t.parent, t.child))
            full.set(t.child, t);
    const visible = new Set(shown), parentOf = new Map<string, string>(), tieOf = new Map<string, HierarchyTie>();
    for (const handle of shown) {
        const own = full.get(handle);
        let up = own?.parent;
        for (let steps = 0; up && !visible.has(up) && steps < 200; steps++)
            up = full.get(up)?.parent;
        if (up && own) {
            parentOf.set(handle, up);
            tieOf.set(handle, own.parent === up ? own : { ...own, parent: up });
        }
    }
    const childrenOf = new Map<string, string[]>();
    for (const [child, parent] of parentOf)
        childrenOf.set(parent, [...(childrenOf.get(parent) || []), child]);
    for (const list of childrenOf.values())
        list.sort();
    const hiddenBy = new Map<string, string>(), hiddenCount = new Map<string, number>();
    const fold = (owner: string, node: string) => { for (const c of childrenOf.get(node) || []) {
        hiddenBy.set(c, owner);
        hiddenCount.set(owner, (hiddenCount.get(owner) || 0) + 1);
        fold(owner, c);
    } };
    const walk = (node: string) => { if (collapsed.has(node) && childrenOf.has(node))
        fold(node, node);
    else
        for (const c of childrenOf.get(node) || [])
            walk(c); };
    for (const handle of shown)
        if (!parentOf.has(handle))
            walk(handle);
    for (const handle of hiddenBy.keys())
        childrenOf.delete(handle);
    for (const owner of hiddenCount.keys())
        childrenOf.delete(owner);
    for (const handle of hiddenBy.keys()) {
        parentOf.delete(handle);
        tieOf.delete(handle);
    }
    return { parentOf, childrenOf, hiddenBy, hiddenCount, tieOf };
}
export function lineage(handle: string, tree: Pick<MapTree, "parentOf" | "childrenOf">): Set<string> {
    const seen = new Set([handle]);
    for (let up = tree.parentOf.get(handle), steps = 0; up && !seen.has(up) && steps < 200; up = tree.parentOf.get(up), steps++)
        seen.add(up);
    const down = (node: string) => { for (const c of tree.childrenOf.get(node) || [])
        if (!seen.has(c)) {
            seen.add(c);
            down(c);
        } };
    down(handle);
    return seen;
}
export const BIG_NODE = 1.25;
export function treeLayout(visible: readonly string[], tree: Pick<MapTree, "parentOf" | "childrenOf">, centre: string | null, big: string | null = null, apart: readonly string[] = []): Map<string, Point> | null {
    const kept = new Set(apart), shown = new Set(visible.filter(h => !kept.has(h)));
    if (![...tree.parentOf].some(([child, parent]) => shown.has(child) && shown.has(parent)))
        return null;
    const kids = (h: string) => (tree.childrenOf.get(h) || []).filter(c => shown.has(c));
    const leaves = new Map<string, number>();
    const count = (h: string): number => { const n = kids(h).reduce((sum, c) => sum + count(c), 0) || 1; leaves.set(h, n); return n; };
    const roots = [...shown].filter(h => !tree.parentOf.has(h) || !shown.has(tree.parentOf.get(h)!)).sort();
    for (const r of roots)
        count(r);
    const size = (h: string) => leaves.get(h) || 1;
    const hub = centre && roots.includes(centre) && kids(centre).length ? centre : [...roots].sort((a, b) => size(b) - size(a) || a.localeCompare(b))[0];
    const polar = new Map<string, {
        r: number;
        a: number;
    }>();
    const first = Math.max(1, kids(hub).length), stagger = first > 10;
    const place = (h: string, r: number, a0: number, a1: number) => {
        polar.set(h, { r, a: (a0 + a1) / 2 });
        let at = a0;
        const total = kids(h).reduce((sum, c) => sum + size(c), 0) || 1;
        kids(h).forEach((c, i) => {
            const span = (a1 - a0) * size(c) / total;
            place(c, r === 0 ? (stagger && i % 2 && !kids(c).length ? 1.3 : 1) : r + .6, at, at + span);
            at += span;
        });
    };
    const start = -Math.PI / 2;
    place(hub, 0, start, start + Math.PI * 2);
    let deepest = 1;
    for (const { r } of polar.values())
        deepest = Math.max(deepest, r);
    let ry = Math.max(120, (stagger ? first / 2 : first) * 120 / (Math.PI * 2 * 1.15)), rx = ry * 1.35;
    const fit = Math.min(1, 262 / (deepest * ry), 425 / (deepest * rx));
    rx *= fit;
    ry *= fit;
    const points = new Map([...polar].map(([h, { r, a }]) => [h, { x: 500 + Math.cos(a) * r * rx, y: 340 + Math.sin(a) * r * ry }]));
    const others = roots.filter(r => r !== hub).sort((a, b) => size(b) - size(a) || a.localeCompare(b));
    const spot = (a: number, k = 1) => ({ x: 500 + Math.cos(a) * 430 * k, y: 340 + Math.sin(a) * 275 * k });
    const crowd = others.length > 12;
    const slots: number[][] = [];
    if (crowd)
        for (let left = others.length, ring = 0; left > 0; ring++) {
            const k = 1 + ring * .24, cap = Math.max(8, Math.floor(Math.PI * 2 * Math.sqrt(((430 * k) ** 2 + (275 * k) ** 2) / 2) / 100));
            const n = Math.min(cap, left);
            for (let i = 0; i < n; i++)
                slots.push([-Math.PI / 2 + Math.PI * 2 * (i + (ring % 2) * .5) / n, k]);
            left -= n;
        }
    const edge = Array.from({ length: 32 }, (_, i) => -Math.PI * .75 + Math.PI * 2 * i / 32);
    others.forEach((root, index) => {
        const room = (a: number) => Math.min(Infinity, ...[...points.values()].map(q => Math.hypot(spot(a).x - q.x, (spot(a).y - q.y) * 1.2)));
        const [a, k] = crowd ? slots[index] : [edge.reduce((best, c) => room(c) > room(best) + .5 ? c : best, edge[0]), 1];
        const at = spot(a, k);
        const local = new Map<string, {
            r: number;
            a: number;
        }>();
        const sub = (h: string, r: number, a0: number, a1: number) => {
            local.set(h, { r, a: (a0 + a1) / 2 });
            let s0 = a0;
            const total = kids(h).reduce((sum, c) => sum + size(c), 0) || 1;
            for (const c of kids(h)) {
                const span = (a1 - a0) * size(c) / total;
                sub(c, r + 1, s0, s0 + span);
                s0 += span;
            }
        };
        const inward = a + Math.PI;
        sub(root, 0, inward - .7, inward + .7);
        for (const [h, { r, a: b }] of local)
            points.set(h, { x: at.x + Math.cos(b) * r * 110, y: at.y + Math.sin(b) * r * 95 });
    });
    const cluster = apart.filter(h => visible.includes(h));
    if (cluster.length) {
        const room = (a: number) => Math.min(Infinity, ...[...points.values()].map(q => Math.hypot(spot(a).x - q.x, (spot(a).y - q.y) * 1.2)));
        const a = edge.reduce((best, c) => room(c) > room(best) + .5 ? c : best, edge[0]), at = spot(a), along = { x: -Math.sin(a), y: Math.cos(a) * .6 };
        cluster.forEach((h, i) => { const o = (i - (cluster.length - 1) / 2) * 100; points.set(h, { x: at.x + along.x * o, y: at.y + along.y * o }); });
    }
    return recentre(separate(points, hub, big), big);
}
const BOX = { left: 46, right: 46, top: 50, bottom: 76 };
function bounds(points: Map<string, Point>, big: string | null = null) {
    const k = (h: string) => h === big ? BIG_NODE : 1, all = [...points];
    return { x0: Math.min(...all.map(([h, p]) => p.x - BOX.left * k(h))), x1: Math.max(...all.map(([h, p]) => p.x + BOX.right * k(h))),
        y0: Math.min(...all.map(([h, p]) => p.y - BOX.top * k(h))), y1: Math.max(...all.map(([h, p]) => p.y + BOX.bottom * k(h))) };
}
const fits = (b: ReturnType<typeof bounds>) => b.x0 >= 0 && b.x1 <= 1000 && b.y0 >= 0 && b.y1 <= 700;
function recentre(points: Map<string, Point>, big: string | null = null): Map<string, Point> {
    if (!points.size)
        return points;
    const b = bounds(points, big);
    if (fits(b))
        return points;
    const dx = 500 - (b.x0 + b.x1) / 2, dy = 350 - (b.y0 + b.y1) / 2;
    return new Map([...points].map(([h, p]) => [h, { x: p.x + dx, y: p.y + dy }]));
}
export function stageFit(points: Map<string, Point>, big: string | null = null): number {
    if (!points.size)
        return 1;
    const b = bounds(points, big);
    if (fits(b))
        return 1;
    return Math.min(1, 1000 / (b.x1 - b.x0), 700 / (b.y1 - b.y0));
}
function separate(points: Map<string, Point>, fixed: string, big: string | null = null, w0 = 92, h0 = 104): Map<string, Point> {
    const k = (h: string) => h === big ? BIG_NODE : 1;
    const order = [...points.keys()].sort(), at = new Map([...points].map(([k, p]) => [k, { ...p }]));
    for (let pass = 0; pass < 300; pass++) {
        let moved = false;
        for (let i = 0; i < order.length; i++)
            for (let j = i + 1; j < order.length; j++) {
                const a = at.get(order[i])!, b = at.get(order[j])!, dx = b.x - a.x, dy = b.y - a.y;
                const pair = (k(order[i]) + k(order[j])) / 2, w = w0 * pair, h = h0 * pair;
                const ox = w - Math.abs(dx), oy = h - Math.abs(dy);
                if (ox <= 0 || oy <= 0)
                    continue;
                moved = true;
                const along = ox / w < oy / h ? { x: (dx >= 0 ? 1 : -1) * ox / 2, y: 0 } : { x: 0, y: (dy >= 0 ? 1 : -1) * oy / 2 };
                const shareA = order[i] === fixed ? 0 : order[j] === fixed ? 1 : .5, shareB = 1 - shareA;
                a.x -= along.x * shareA * 2;
                a.y -= along.y * shareA * 2;
                b.x += along.x * shareB * 2;
                b.y += along.y * shareB * 2;
            }
        if (!moved)
            break;
    }
    return at;
}
export function lineageColor(handle: string): string {
    let hash = 0;
    for (let i = 0; i < handle.length; i++)
        hash = (hash * 31 + handle.charCodeAt(i)) >>> 0;
    return `var(--series-${1 + hash % 8})`;
}
export function tieGeometry(from: Point, to: Point, fromScale = 1, toScale = 1) {
    const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2, dx = to.x - from.x, dy = to.y - from.y;
    const control = { x: mx + dy * .14, y: my - dx * .14 };
    const unit = (x: number, y: number) => { const d = Math.hypot(x, y) || 1; return { x: x / d, y: y / d }; };
    const s = unit(control.x - from.x, control.y - from.y), e = unit(to.x - control.x, to.y - control.y);
    const a = { x: from.x + s.x * 30 * fromScale, y: from.y + s.y * 30 * fromScale }, b = { x: to.x - e.x * 37 * toScale, y: to.y - e.y * 37 * toScale };
    const tip = { x: b.x + e.x * 7, y: b.y + e.y * 7 }, wing = { x: -e.y * 4.5, y: e.x * 4.5 };
    return {
        path: `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${control.x.toFixed(1)},${control.y.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
        head: `M${tip.x.toFixed(1)},${tip.y.toFixed(1)} L${(b.x + wing.x).toFixed(1)},${(b.y + wing.y).toFixed(1)} L${(b.x - wing.x).toFixed(1)},${(b.y - wing.y).toFixed(1)} Z`,
    };
}
