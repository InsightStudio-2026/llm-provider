// Copied from the VS Code repository (src/vscode-dts/vscode.proposed.languageModelThinkingPart.d.ts)
// via the upstream adapter's proven approach. Defines the proposed
// `languageModelThinkingPart` API not yet in @types/vscode.
// To update: npx @vscode/dts dev
// Can be removed once the API graduates to stable.
//
// Payoff: emitReasoningPart's reflective `(vscode as any)[...]` lookup can
// become a typed property access; the phase-2 reasoning-item passthrough
// (id + encrypted_content metadata) gets full compile-time safety.

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// version: 1

declare module 'vscode' {

	/**
	 * A language model response part containing thinking/reasoning content.
	 * Thinking tokens represent the model's internal reasoning process that
	 * typically streams before the final response.
	 */
	export class LanguageModelThinkingPart {
		/**
		 * The thinking/reasoning text content.
	 *
	 * Narrowed from the upstream `string | string[]` union: this extension
	 * only ever emits plain-string chunks, and a string-only `value` keeps
	 * the part structurally compatible with the host's
	 * `LanguageModelResponsePart` union under @types/vscode (which doesn't
	 * know about this proposed part yet).
	 */
		value: string;

		/**
		 * Optional unique identifier for this thinking sequence.
		 */
		id?: string;

		/**
		 * Optional metadata associated with this thinking sequence.
		 */
		metadata?: { readonly [key: string]: any };

		/**
		 * Construct a thinking part with the given content.
		 * @param value The thinking text content.
		 * @param id Optional unique identifier for this thinking sequence.
		 * @param metadata Optional metadata associated with this thinking sequence.
		 */
		constructor(value: string, id?: string, metadata?: { readonly [key: string]: any });
	}
}
