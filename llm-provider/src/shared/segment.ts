import { randomUUID } from "crypto";
import vscode from "vscode";
import { findFirstReplayMarker, type ReplayMarkerSource } from "./replay";

export type SegmentResolveReason = "markerFound" | "markerMissing" | "markerUnbound" | "markerInvalid";

export interface ConversationSegment {
	segmentId: string;
	reason: SegmentResolveReason;
	markerMessageIndex?: number;
	markerPartIndex?: number;
	markerError?: string;
	markerSource?: ReplayMarkerSource;
}

export function resolveConversationSegment(
	messages: readonly vscode.LanguageModelChatRequestMessage[]
): ConversationSegment {
	for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
		const message = messages[messageIndex];
		if (message.role !== vscode.LanguageModelChatMessageRole.Assistant) {
			continue;
		}

		const foundMarker = findFirstReplayMarker(message);
		if (!foundMarker) {
			continue;
		}

		const { marker, partIndex } = foundMarker;

		// Structurally invalid markers cannot be reused.
		if (!marker.valid) {
			return {
				segmentId: randomUUID(),
				reason: "markerInvalid",
				markerMessageIndex: messageIndex,
				markerPartIndex: partIndex,
				markerError: marker.error,
			};
		}

		// A valid marker with a reusable segment id.
		if (marker.segmentId) {
			return {
				segmentId: marker.segmentId,
				reason: "markerFound",
				markerMessageIndex: messageIndex,
				markerPartIndex: partIndex,
				markerSource: marker.markerSource,
			};
		}

		// Defensive path for a future current marker that carries replay content
		// without a reusable segment id.
		return {
			segmentId: randomUUID(),
			reason: "markerUnbound",
			markerMessageIndex: messageIndex,
			markerPartIndex: partIndex,
			markerSource: marker.markerSource,
		};
	}

	return {
		segmentId: randomUUID(),
		reason: "markerMissing",
	};
}
