export function diagnosticText(value, secrets = [], limit = 240) {
    if (typeof value !== 'string')
        return '';
    let text = value;
    for (const secret of secrets)
        if (typeof secret === 'string' && secret)
            text = text.split(secret).join('[redacted]');
    text = text
        .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[redacted]')
        .replace(/\b(?:https?|ssh):\/\/[^\s"'<>]+/gi, '[URL withheld]')
        .replace(/(--(?:api-key|secret|password|passphrase|token|credential)(?:=|\s+))\S+/gi, '$1[redacted]')
        .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[redacted]')
        .replace(/(["'](?:api[_-]?key|secret|password|passphrase|token|credential)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, '$1"[redacted]"')
        .replace(/(\b(?:api[_-]?key|secret|password|passphrase|token|credential)\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[redacted]')
        .replace(/\b(?:sk|pk|rk|ghp|gho|github_pat|xox[baprs]|em_[a-z]+)[-_][A-Za-z0-9_-]{16,}\b/g, '[redacted]')
        .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted]')
        .replace(/\b(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}\b/g, '[redacted]')
        .replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text.slice(0, limit);
}
export function diagnosticStatus(error) {
    const status = error?.status ?? error?.statusCode;
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
