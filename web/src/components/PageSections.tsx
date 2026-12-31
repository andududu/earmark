import { scrollPageTop } from "../navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Icon, { type IconName } from "./Icon";
type Sections = readonly (readonly [
    key: string,
    label: string,
    description: string,
    icon: IconName
])[];
export function usePageSection(page: string, sections: Sections) {
    const read = () => {
        const [route, query] = window.location.hash.slice(1).split("?");
        const key = route.toLowerCase() === page ? new URLSearchParams(query).get("section") : null;
        return sections.find(([candidate]) => candidate === key)?.[0] || sections[0][0];
    };
    const [active, setActive] = useState(read);
    useEffect(() => {
        const onHash = () => setActive(read());
        window.addEventListener("hashchange", onHash);
        return () => window.removeEventListener("hashchange", onHash);
    }, [page, sections]);
    const select = (key: string) => {
        if (!sections.some(([candidate]) => candidate === key))
            return;
        setActive(key);
        window.location.hash = `${page}?section=${encodeURIComponent(key)}`;
    };
    return [active, select] as const;
}
type Group = {
    label: string;
    items: readonly {
        key: string;
        title: string;
        icon: IconName;
        href: string;
    }[];
};
export default function PageSections({ label, sections, active, onChange, children, groups, groupActive }: {
    label: string;
    sections: Sections;
    active: string;
    onChange: (key: string) => void;
    children: ReactNode;
    groups?: readonly Group[];
    groupActive?: string;
}) {
    const nav = useRef<HTMLElement>(null);
    useEffect(() => {
        const strip = nav.current, current = strip?.querySelector<HTMLElement>("[aria-current=page]");
        if (!strip || !current || strip.scrollWidth <= strip.clientWidth)
            return;
        const left = current.offsetLeft - strip.offsetLeft, right = left + current.offsetWidth;
        if (left < strip.scrollLeft || right > strip.scrollLeft + strip.clientWidth)
            strip.scrollLeft = Math.max(0, left - 16);
    }, [active, groupActive]);
    const sectionButtons = () => sections.map(([key, title, description, icon]) => <button type="button" key={key} className={active === key ? "selected" : ""} aria-current={active === key ? "page" : undefined} onClick={() => { onChange(key); scrollPageTop(); }}>
    <Icon name={icon} size={17}/><span><b>{title}</b>{description && <small>{description}</small>}</span>
  </button>);
    return <div className="section-layout">
    <div className="section-strip"><nav ref={nav} className="section-nav" aria-label={`${label} sections`}>
      {groups?.map(group => <div className="section-nav-group" key={group.label} role="group" aria-label={group.label}>
        <span className="section-nav-heading">{group.label}</span>
        {group.items.map(item => {
                const current = item.key === groupActive;
                return <button type="button" key={item.key} className={current ? "selected" : ""} aria-current={current && !sections.length ? "page" : undefined} onClick={() => { window.location.hash = item.href; scrollPageTop(); }}>
            <Icon name={item.icon} size={17}/><span><b>{item.title}</b></span>
          </button>;
            })}
      </div>)}
      {groups && sections.length > 0 ? <div className="section-nav-group" role="group" aria-label={label}>
        <span className="section-nav-heading">{label}</span>
        {sectionButtons()}
      </div> : sectionButtons()}
    </nav></div>
    <div className="section-content">{children}</div>
  </div>;
}
