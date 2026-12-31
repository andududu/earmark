const KEY = 'earmark.resident.name';
const nameFrom = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
export function cachedResidentName(): string {
    try {
        return nameFrom(localStorage.getItem(KEY)) ?? 'Assistant';
    }
    catch {
        return 'Assistant';
    }
}
export function rememberResidentName(value: unknown): string {
    const name = nameFrom(value);
    if (!name)
        return cachedResidentName();
    try {
        localStorage.setItem(KEY, name);
    }
    catch { }
    return name;
}
