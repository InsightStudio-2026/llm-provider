/** Stable common IDs with a reserved, escaped component for arbitrary raw IDs. */
function component(raw: string): string {
	return raw.startsWith("~") || raw.includes("/") ? `~${encodeURIComponent(raw)}` : raw;
}
function decode(value: string): string | undefined {
	try {
		const raw = value.startsWith("~") ? decodeURIComponent(value.slice(1)) : value;
		return component(raw) === value ? raw : undefined;
	} catch {
		return undefined;
	}
}
export function publicQwenModelId(connectionId: string, primaryCustom: boolean, raw: string): string {
	if (connectionId !== "default") {
		return `qwen/${connectionId}/${component(raw)}`;
	}
	if (primaryCustom) {
		return `qwen-custom/${component(raw)}`;
	}
	if (/^qwen[^/]*$/i.test(raw)) {
		return raw;
	}
	return `qwen/default/${component(raw)}`;
}
export function parseQwenModelId(
	id: string
): { connectionId: string; primaryCustom: boolean; raw: string } | undefined {
	if (/^qwen[^/]*$/i.test(id)) {
		return { connectionId: "default", primaryCustom: false, raw: id };
	}
	if (id.startsWith("qwen-custom/")) {
		const raw = decode(id.slice(12));
		return raw === undefined ? undefined : { connectionId: "default", primaryCustom: true, raw };
	}
	const matched = /^qwen\/([a-zA-Z0-9_-]+)\/(.+)$/.exec(id);
	if (!matched) {
		return undefined;
	}
	const raw = decode(matched[2]);
	if (raw === undefined) {
		return undefined;
	}
	const result = { connectionId: matched[1], primaryCustom: false, raw };
	return publicQwenModelId(result.connectionId, false, raw) === id ? result : undefined;
}
