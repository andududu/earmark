import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Point } from "./networkLayout";
export type MapPacket = {
    id: string;
    from: Point;
    to: Point;
    reverse: boolean;
    duration: number;
    phase: number;
};
export function edgeCurve(from: Point, to: Point) {
    const control = { x: (from.x + to.x) / 2 - (to.y - from.y) * .12, y: (from.y + to.y) / 2 + (to.x - from.x) * .12 };
    return { control, path: `M${from.x},${from.y} Q${control.x},${control.y} ${to.x},${to.y}` };
}
const Packet = memo(function Packet({ from, to, reverse, duration, phase }: MapPacket) {
    const dot = useRef<HTMLSpanElement>(null);
    const elapsed = useRef<number | null>(null);
    useLayoutEffect(() => {
        const { control } = edgeCurve(from, to);
        const points = Array.from({ length: 49 }, (_, i) => {
            const t = reverse ? 1 - i / 48 : i / 48, u = 1 - t;
            return { x: u * u * from.x + 2 * u * t * control.x + t * t * to.x, y: u * u * from.y + 2 * u * t * control.y + t * t * to.y };
        });
        let distance = 0;
        const frames = points.map((p, i) => {
            if (i)
                distance += Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
            const endpointDistance = Math.min(Math.hypot(p.x - from.x, p.y - from.y), Math.hypot(p.x - to.x, p.y - to.y));
            return { transform: `translate3d(${p.x - 8}px, ${p.y - 8}px, 0)`, opacity: Math.max(0, Math.min(1, (endpointDistance - 24) / 5)), offset: distance };
        });
        frames.forEach((frame, i) => { frame.offset = distance ? frame.offset / distance : i / 48; });
        const animation = dot.current!.animate(frames, { duration, iterations: Infinity, easing: "linear" });
        animation.currentTime = elapsed.current ?? phase;
        return () => { elapsed.current = Number(animation.currentTime); animation.cancel(); };
    }, [from.x, from.y, to.x, to.y, reverse, duration, phase]);
    return <span ref={dot} className="map-packet"/>;
});
export default function MapPackets({ packets, camera, scale }: {
    packets: MapPacket[];
    camera: Point;
    scale: number;
}) {
    const layer = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });
    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => {
            const { width, height } = entry.contentRect;
            setSize(old => old.width === width && old.height === height ? old : { width, height });
        });
        observer.observe(layer.current!);
        return () => observer.disconnect();
    }, []);
    const fit = Math.min(size.width / 1000, size.height / 700);
    const transform = `translate(${(size.width - 1000 * fit) / 2}px, ${(size.height - 700 * fit) / 2}px) scale(${fit}) translate(${500 + camera.x}px, ${350 + camera.y}px) scale(${scale}) translate(-500px, -350px)`;
    return <div className="map-packets" ref={layer} aria-hidden="true">
    <div className="map-packet-space" style={{ transform }}>{packets.map(packet => <Packet key={packet.id} {...packet}/>)}</div>
  </div>;
}
