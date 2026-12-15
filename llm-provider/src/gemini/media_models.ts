import { t } from '../shared/i18n';

export function onlyMediaOutput(outputs: unknown): boolean {
	return Array.isArray(outputs) && outputs.length > 0 &&
		outputs.every((value) => typeof value === 'string' && /^(image|video|audio)$/i.test(value));
}

/** Match dedicated output families, not vision inputs or a chat model's description. */
export function isMediaGenerationModel(id: string, displayName?: string): boolean {
	return [id, displayName].some((value) => {
		if (!value) {
			return false;
		}
		const name = value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
		return /(?:^|-)(?:nano-?banana|imagen|veo|lyria|tts|text-to-speech|(?:image|video)-(?:gen(?:eration|erate)?|output))(?:\d|$|-)/.test(name) ||
			/(?:^|-)gemini-.*-(?:image|video)(?:$|-(?:preview|experimental|exp|latest|\d|low|medium|high|xhigh|tiered|trial))/.test(name);
	});
}

/** A closed picker entry can still be addressed by an existing session. */
export function assertChatModel(model: { id: string; name?: string }, mediaOnly = false): void {
	if (mediaOnly || isMediaGenerationModel(model.id, model.name)) {
		throw new Error(t('gemini.error.mediaOnly'));
	}
}
