export const DEFAULT_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
    "email-digest": "Email digest",
    ops: "Ops",
    finance: "Finance",
    other: "Other",
});
export function categoryLabel(category: string, labels = DEFAULT_CATEGORY_LABELS): string {
    return labels[category] ?? category.replace(/-/g, " ").replace(/^./, first => first.toUpperCase());
}
