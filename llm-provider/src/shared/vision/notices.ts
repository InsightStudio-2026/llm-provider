import { t } from "../i18n";
import { formatVisionProxyDisplayMessage } from "./protocols/errors";
import { VISION_NOTICE_END, VISION_NOTICE_START } from "./consts";

const START = VISION_NOTICE_START;
const END = VISION_NOTICE_END;
const blockquote = (value: string) =>
	value
		.split(/\r?\n/)
		.map((line) => (line ? `> ${line}` : ">"))
		.join("\n");

export function createVisionProxyMissingNotice(): string {
	return [
		"",
		START,
		"",
		blockquote(t("notice.visionProxyMissing", "command:llmProvider.vision.configure")),
		"",
		END,
		"",
	].join("\n");
}

export function createVisionProxyFailureNotice(errorCode: string, errorMessage: string): string {
	const detail = formatVisionProxyDisplayMessage(errorCode, errorMessage).replaceAll("*", "\\*");
	return [
		"",
		START,
		"",
		blockquote(
			t(
				"notice.visionProxyFailure",
				detail,
				`[${t("vision.action.configureProxy")}](command:llmProvider.vision.configure)`,
				`[${t("error.action.viewDetails")}](command:llmProvider.glm.showLogs)`
			)
		),
		"",
		END,
		"",
	].join("\n");
}
