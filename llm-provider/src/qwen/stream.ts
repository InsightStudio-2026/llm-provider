/** Request-local decoder. Tags are recognized only at the start, so examples in an answer remain literal. */
export class QwenStreamNormalizer {
	private state: "start" | "thinking" | "text" = "start";
	private pending = "";
	private sawReasoningField = false;
	private split(content: string, finish = false): { content: string; reasoning_content: string } {
		this.pending += content;
		let text = "";
		let reasoning = "";
		if (this.state === "start") {
			const trimmed = this.pending.trimStart();
			if (trimmed.startsWith("<think>")) {
				this.pending = trimmed.slice(7);
				this.state = "thinking";
			} else if (finish || (trimmed && !"<think>".startsWith(trimmed)) || this.pending.length > 64) {
				this.state = "text";
			}
		}
		if (this.state === "thinking") {
			const end = this.pending.indexOf("</think>");
			if (end >= 0) {
				reasoning = this.pending.slice(0, end);
				this.pending = this.pending.slice(end + 8);
				this.state = "text";
			} else {
				let retained = 0;
				if (!finish) {
					for (let n = 1; n < 8; n++) {
						if (this.pending.endsWith("</think>".slice(0, n))) {
							retained = n;
						}
					}
				}
				reasoning = this.pending.slice(0, this.pending.length - retained);
				this.pending = this.pending.slice(this.pending.length - retained);
			}
		}
		if (this.state === "text") {
			text = this.pending;
			this.pending = "";
		}
		return { content: text, reasoning_content: this.sawReasoningField ? "" : reasoning };
	}
	normalize(chunk: Record<string, unknown>): Record<string, unknown> {
		const choices = chunk.choices as Array<{ delta?: Record<string, unknown>; finish_reason?: unknown }> | undefined;
		if (!choices?.length) {
			return chunk;
		}
		const choice = choices[0];
		const delta = choice.delta ?? {};
		const field = [delta.reasoning_content, delta.reasoning, delta.thinking].find(
			(value) => typeof value === "string" && value.length
		) as string | undefined;
		if (field) {
			this.sawReasoningField = true;
		}
		const filtered = this.split(
			typeof delta.content === "string" ? delta.content : "",
			choice.finish_reason != null || !!delta.tool_calls
		);
		return {
			...chunk,
			choices: [
				{ ...choice, delta: { ...delta, ...filtered, reasoning_content: field ?? filtered.reasoning_content } },
				...choices.slice(1),
			],
		};
	}
	finish(): Record<string, unknown> {
		return { choices: [{ delta: this.split("", true) }] };
	}
}
