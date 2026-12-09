import * as vscode from 'vscode';
import { logLine } from './provider';

/**
 * Chat participant @qwen — routes all requests through our registered
 * LanguageModelChatProvider (qwen-copilot vendor), so VS Code handles the
 * streaming protocol correctly and the mgt.clearMarks error cannot occur.
 */
export function registerChatParticipant(context: vscode.ExtensionContext): vscode.Disposable {
  const participant = vscode.chat.createChatParticipant(
    'qwen-copilot.qwen',
    async (
      request: vscode.ChatRequest,
      chatContext: vscode.ChatContext,
      stream: vscode.ChatResponseStream,
      token: vscode.CancellationToken
    ) => {
      // Get models registered by our provider
      const models = await vscode.lm.selectChatModels({ vendor: 'qwen-copilot' });

      if (!models || models.length === 0) {
        stream.markdown(
          vscode.l10n.t('⚠️ **No models available.**\n\nConfigure your endpoint first:\n`Ctrl+Shift+P` → **Qwen Copilot: Add provider**')
        );
        return;
      }

      // Pick the model: if the first word of the prompt matches a known model id, use it.
      // Otherwise fall back to the first available model. The picker id may be
      // namespaced (`providerId/modelId`) when two providers share a model id,
      // so the bare suffix is matched as well.
      let model = models[0];
      const firstWord = request.prompt.trim().split(/\s+/)[0];
      const byId = models.find(m => m.id === firstWord)
        ?? models.find(m => m.id.endsWith(`/${firstWord}`));
      if (byId) {
        model = byId;
      }

      const userPrompt = byId
        ? request.prompt.trim().slice(firstWord.length).trim()
        : request.prompt;

      // Collect referenced content (files, strings) so `@qwen` sees what the
      // user pointed at — plain prompt text alone loses it. Each file is
      // capped so a giant referenced document cannot blow the context.
      const MAX_REF_CHARS = 20_000;
      const referenceTexts: string[] = [];
      for (const ref of request.references ?? []) {
        if (ref.value instanceof vscode.Uri) {
          try {
            const doc = await vscode.workspace.openTextDocument(ref.value);
            const text = doc.getText();
            referenceTexts.push(
              `<reference path="${doc.fileName}">\n` +
              text.slice(0, MAX_REF_CHARS) +
              (text.length > MAX_REF_CHARS ? '\n…(truncated)' : '') +
              `\n</reference>`
            );
          } catch {
            logLine(`[participant] could not read reference: ${ref.value.toString()}`);
          }
        } else if (typeof ref.value === 'string') {
          referenceTexts.push(ref.value);
        }
      }

      // Bail out on empty prompts — happens in agent mode when actual content
      // is in references / tool results rather than `request.prompt`. Without
      // this guard we would send `User('')` to the model, which replies
      // "what do you need?" and Copilot retries → infinite loop, context
      // climbs to 95%. See FIXES.md for prior incident.
      const refText = referenceTexts.length > 0
        ? `\n\nReferenced content:\n${referenceTexts.join('\n')}\n`
        : '';
      const finalUserText = ((userPrompt || request.prompt) + refText).trim();
      if (!finalUserText) {
        stream.markdown(
          '⚠️ **Empty prompt.** Type a message before sending — ' +
          '`@qwen` only sees plain text, not attached files or tool results from the picker.'
        );
        return;
      }

      // Build message history
      const messages: vscode.LanguageModelChatMessage[] = [];

      for (const turn of chatContext.history) {
        if (turn instanceof vscode.ChatRequestTurn) {
          if (turn.prompt && turn.prompt.trim()) {
            messages.push(vscode.LanguageModelChatMessage.User(turn.prompt));
          }
        } else if (turn instanceof vscode.ChatResponseTurn) {
          const text = turn.response
            .filter((p): p is vscode.ChatResponseMarkdownPart => p instanceof vscode.ChatResponseMarkdownPart)
            .map(p => p.value.value)
            .join('');
          if (text) {
            messages.push(vscode.LanguageModelChatMessage.Assistant(text));
          }
        }
      }

      messages.push(vscode.LanguageModelChatMessage.User(finalUserText));

      // Diagnostic: log entry into participant so we can see if Copilot Chat
      // ever reached @qwen vs. silently routing to gpt-4o-mini.
      logLine(`[participant] @qwen request: prompt="${request.prompt.slice(0, 80).replace(/\n/g, ' ')}" selectedModel=${model.id} availableModels=${models.length}`);

      // Show which model is responding
      stream.markdown(`*[${model.name}]*\n\n`);

      try {
        // Use vscode.lm API — goes through CustomLlmProvider.provideLanguageModelChatResponse()
        // This is the correct path; direct HTTP calls caused the mgt.clearMarks error.
        const response = await model.sendRequest(messages, {}, token);

        for await (const chunk of response.stream) {
          if (chunk instanceof vscode.LanguageModelTextPart) {
            stream.markdown(chunk.value);
          }
        }
      } catch (err) {
        if (err instanceof vscode.LanguageModelError) {
          stream.markdown(`\n\n❌ **${err.code}:** ${err.message}`);
        } else if (err instanceof Error && err.name !== 'AbortError') {
          stream.markdown(`\n\n❌ ${err.message}`);
        }
      }
    }
  );

  participant.iconPath = new vscode.ThemeIcon('sparkle');

  context.subscriptions.push(participant);
  return participant;
}
