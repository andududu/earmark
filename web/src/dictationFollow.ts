export interface FollowField {
    value: string;
    selectionStart: number | null;
    selectionEnd: number | null;
    scrollTop: number;
    readonly scrollHeight: number;
    readonly clientHeight: number;
}
export const FOLLOW_SLACK_PX = 4;
export function isFollowField(node: unknown): node is FollowField {
    return !!node && typeof node === "object" && typeof (node as FollowField).value === "string"
        && typeof (node as FollowField).scrollHeight === "number" && "selectionStart" in node;
}
export function followsEnd(field: FollowField): boolean {
    const end = field.value.length;
    if (field.selectionStart !== end || field.selectionEnd !== end)
        return false;
    return field.scrollHeight - field.clientHeight - field.scrollTop <= FOLLOW_SLACK_PX;
}
export function scrollToEnd(field: FollowField): void {
    if (field.scrollHeight > field.clientHeight)
        field.scrollTop = field.scrollHeight;
}
