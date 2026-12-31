import type { CSSProperties } from "react";
import { SHELL_HEADER_CLASS, SKELETON_ARIA, shellBrand, skeletonParts, type PageSkeletonKind } from "../bootSkeleton";
import "./skeleton.css";
type Shape = "line" | "row" | "bubble" | "card" | "tile" | "block";
export function Skeleton({ shape = "line", width, height, className = "", style }: {
    shape?: Shape;
    width?: number | string;
    height?: number | string;
    className?: string;
    style?: CSSProperties;
}) {
    if (shape === "row")
        return <span className={`skel-row ${className}`} aria-hidden="true">
    <span className="skeleton skel-avatar"/>
    <span className="skel-row-text"><span className="skeleton skel-line" style={{ width: width ?? "45%" }}/><span className="skeleton skel-line skel-line-sm" style={{ width: "70%" }}/></span>
  </span>;
    return <span className={`skeleton skel-${shape} ${className}`} aria-hidden="true" style={{ width, height, ...style }}/>;
}
export function SkeletonList({ shape = "row", count = 6, className = "", label = "Loading" }: {
    shape?: Shape;
    count?: number;
    className?: string;
    label?: string;
}) {
    const widths = ["52%", "38%", "61%", "44%", "57%", "35%", "48%", "66%"];
    return <div className={`skel-list skel-list-${shape} ${className}`} role="status" aria-busy="true" aria-label={label}>
    {Array.from({ length: count }, (_, i) => <Skeleton key={i} shape={shape} width={shape === "bubble" ? undefined : widths[i % widths.length]} className={shape === "bubble" && i % 3 === 1 ? "skel-bubble-own" : ""}/>)}
  </div>;
}
export type { PageSkeletonKind };
export function PageSkeleton({ kind }: {
    kind: PageSkeletonKind;
}) {
    const { className, inner } = skeletonParts(kind);
    return <div className={className} {...SKELETON_ARIA} dangerouslySetInnerHTML={{ __html: inner }}/>;
}
export function ShellSkeleton({ kind }: {
    kind: PageSkeletonKind;
}) {
    return <>
    <header className={SHELL_HEADER_CLASS} aria-busy="true" dangerouslySetInnerHTML={{ __html: shellBrand }}/>
    <PageSkeleton kind={kind}/>
  </>;
}
export function Reveal({ children, className = "", as: Tag = "div" }: {
    children: React.ReactNode;
    className?: string;
    as?: "div" | "section" | "span";
}) {
    return <Tag className={`reveal ${className}`}>{children}</Tag>;
}
