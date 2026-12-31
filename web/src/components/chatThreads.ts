import type { LedgerMessage } from "../api";
export function groupThreads(messages: LedgerMessage[], context: LedgerMessage[]) {
    const all = new Map([...context, ...messages].map((m) => [m.id, m]));
    const groups = new Map<number, {
        root: LedgerMessage;
        replies: LedgerMessage[];
        latest: number;
    }>();
    for (const message of all.values()) {
        let root = message;
        const visited = new Set([root.id]);
        while (root.reply_to && all.has(root.reply_to) && !visited.has(root.reply_to)) {
            root = all.get(root.reply_to)!;
            visited.add(root.id);
        }
        const group = groups.get(root.id) ?? { root, replies: [], latest: root.id };
        if (message.id !== root.id)
            group.replies.push(message);
        group.latest = Math.max(group.latest, message.id);
        groups.set(root.id, group);
    }
    for (const group of groups.values())
        group.replies.sort((a, b) => a.id - b.id);
    return [...groups.values()].sort((a, b) => a.root.id - b.root.id);
}
export function threadFeed(messages: LedgerMessage[], context: LedgerMessage[], distance = 8) {
    const groups = groupThreads(messages, context);
    type Item = {
        kind: "thread";
        root: LedgerMessage;
        replies: LedgerMessage[];
        order: number;
    } | {
        kind: "activity";
        root: LedgerMessage;
        message: LedgerMessage;
        order: number;
    };
    const items: Item[] = groups.map((group) => ({ kind: "thread", ...group, order: group.root.id }));
    const ids = new Set(messages.map((m) => m.id));
    for (const group of groups) {
        const latest = group.replies.filter((m) => ids.has(m.id)).at(-1);
        if (!latest)
            continue;
        const own = new Set([group.root.id, ...group.replies.map((m) => m.id)]);
        const between = messages.filter((m) => m.id > group.root.id && m.id < latest.id && !own.has(m.id)).length;
        if (between >= distance || !ids.has(group.root.id))
            items.push({ kind: "activity", root: group.root, message: latest, order: latest.id });
    }
    return items.sort((a, b) => a.order - b.order);
}
