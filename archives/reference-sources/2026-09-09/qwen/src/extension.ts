import * as vscode from 'vscode';
import { CustomLlmProvider, errorCauseDetail, logLine, showLog } from './provider';
import { registerChatParticipant } from './participant';
import { ApiKeyStore } from './secrets';
import { isNonChatModel } from './models';

export interface ProviderConfig {
  id: string;           // slug, e.g. "alibaba-dashscope" — stable identity, independent of name/URL
  name: string;
  baseUrl: string;
  apiKey?: string;      // @deprecated – never written any more; read once, then moved to SecretStorage
}

export interface ModelConfig {
  id: string;
  name: string;
  providerId: string;    // references ProviderConfig.id
  providerUrl?: string;  // @deprecated – kept only for backwards-compat migration
  maxInputTokens: number;
  maxOutputTokens: number;
  imageInput?: boolean;  // vision support; only set when known, otherwise assumed true
  hidden?: boolean;      // kept out of the model picker; set by hand or on first discovery
  pickerId?: string;     // `providerId/modelId` — only set when two providers expose the same model id
  enableThinking?: boolean; // DashScope: send `enable_thinking` with this value; omit = endpoint default
  extraBody?: Record<string, unknown>; // extra JSON body fields merged into every request
}

// ── Fallback defaults ──────────────────────────────────────────────────────────

const DEFAULT_PROVIDER: Omit<ProviderConfig, 'id' | 'apiKey'> = {
  name: 'Alibaba DashScope',
  baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
};

// Context windows follow the Alibaba Cloud Model Studio catalogue
// (https://www.alibabacloud.com/help/en/model-studio/text-generation-model/).
// Official values (verified 2026-08): the qwen3.8 family (max and flash) and
// qwen3.7-flash report max input 991,808 / max output 131,072 within a 1M
// context window; the qwen3.6 / qwen3.5 families and qwen3-coder-plus carry
// 1M contexts, while qwen3-coder-next and qwen3-max sit at 256K.
//
// `qwen3.8-max-0902` is the dated snapshot of the current flagship (alias
// qwen3.8-max-2026-09-02, vision + deep thinking, 1M context). Gateways may
// not have re-pointed the bare `qwen3.8-max` alias at it yet, so the snapshot
// id is listed explicitly and users can pin it in the picker.
const DEFAULT_MODELS: Omit<ModelConfig, 'providerId'>[] = [
  { id: 'qwen3.8-max',          name: 'Qwen3.8 Max',        maxInputTokens: 991808,  maxOutputTokens: 131072 },
  { id: 'qwen3.8-max-0902',     name: 'Qwen3.8 Max 0902',   maxInputTokens: 991808,  maxOutputTokens: 131072 },
  { id: 'qwen3.8-flash',        name: 'Qwen3.8 Flash',      maxInputTokens: 991808,  maxOutputTokens: 131072 },
  { id: 'qwen3.7-plus',         name: 'Qwen3.7 Plus',       maxInputTokens: 991808,  maxOutputTokens: 131072 },
  { id: 'qwen3.7-flash',        name: 'Qwen3.7 Flash',      maxInputTokens: 991808,  maxOutputTokens: 131072 },
  { id: 'qwen3-coder-plus',     name: 'Qwen3 Coder Plus',   maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'qwen3-coder-next',     name: 'Qwen3 Coder Next',   maxInputTokens: 262144,  maxOutputTokens: 16384 },
  { id: 'qwen3-max',            name: 'Qwen3 Max',          maxInputTokens: 262144,  maxOutputTokens: 8192  },
  { id: 'qwen3.6-plus',         name: 'Qwen3.6 Plus',       maxInputTokens: 1000000, maxOutputTokens: 65536 },
  { id: 'qwen3.5-plus',         name: 'Qwen3.5 Plus',       maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'deepseek-v4-pro',      name: 'DeepSeek V4 Pro',    maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'deepseek-v4-flash',    name: 'DeepSeek V4 Flash',  maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'glm-5.3',              name: 'GLM-5.3',            maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'glm-5.2',              name: 'GLM-5.2',            maxInputTokens: 1000000, maxOutputTokens: 16384 },
  { id: 'glm-5',                name: 'GLM-5',              maxInputTokens: 204800,  maxOutputTokens: 16384 },
  { id: 'glm-4.7',              name: 'GLM-4.7',            maxInputTokens: 204800,  maxOutputTokens: 8192  },
  { id: 'kimi-k2.6',            name: 'Kimi K2.6',          maxInputTokens: 262144,  maxOutputTokens: 32768 },
  { id: 'kimi-k2.5',            name: 'Kimi K2.5',          maxInputTokens: 262144,  maxOutputTokens: 32768 },
  { id: 'MiniMax-M2.5',         name: 'MiniMax M2.5',       maxInputTokens: 196608,  maxOutputTokens: 8192  },
];

// Known token limits per model ID prefix.
// Order matters: more specific prefixes must come before broader ones, because
// the first match wins — e.g. `qwen3-coder-plus` must beat the `qwen3-coder`
// fallback. Values follow the Model Studio catalogue (August 2026).
const KNOWN_LIMITS: Array<[string, { maxInputTokens: number; maxOutputTokens: number }]> = [
  ['qwen3.8',           { maxInputTokens: 991808,   maxOutputTokens: 131072 }], // covers dated snapshots: qwen3.8-max-0902 etc.
  ['qwen3.7',           { maxInputTokens: 991808,   maxOutputTokens: 131072 }],
  ['qwen3.6',           { maxInputTokens: 1000000,  maxOutputTokens: 65536  }],
  ['qwen3.5',           { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['qwen3-coder-plus',  { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['qwen3-coder-flash', { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['qwen3-coder-next',  { maxInputTokens: 262144,   maxOutputTokens: 16384  }],
  ['qwen3-max',         { maxInputTokens: 262144,   maxOutputTokens: 8192   }],
  ['qwen3-coder',       { maxInputTokens: 131072,   maxOutputTokens: 8192   }], // older coder snapshots
  ['deepseek-v4',       { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['kimi-k2',           { maxInputTokens: 262144,   maxOutputTokens: 32768  }],
  ['glm-5.3',           { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['glm-5.2',           { maxInputTokens: 1000000,  maxOutputTokens: 16384  }],
  ['glm-5',             { maxInputTokens: 204800,   maxOutputTokens: 16384  }],
  ['glm-4',             { maxInputTokens: 204800,   maxOutputTokens: 16384  }],
  ['MiniMax',           { maxInputTokens: 204800,   maxOutputTokens: 8192   }],
];

export const DEFAULT_LIMITS = { maxInputTokens: 131072, maxOutputTokens: 8192 };

/** Known models that are text-only — never advertise image support for them. */
const KNOWN_TEXT_ONLY_PREFIXES = ['deepseek', 'deepseek-v4'];

/**
 * Drop non-chat models already present in `customLlm.models`. Discovery only
 * ever *adds*, so entries an older version imported before these families were
 * recognised would linger in the picker forever and keep producing the 400.
 * Returns the number of entries removed (0 = nothing written).
 */
async function pruneNonChatModels(): Promise<number> {
  const models = getModels();
  const kept = models.filter(m => !isNonChatModel(m.id));
  if (kept.length === models.length) { return 0; }
  const removed = models.filter(m => isNonChatModel(m.id)).map(m => m.id);
  await saveModels(kept);
  logLine(`[cleanup] removed ${removed.length} non-chat model(s) from settings: ${removed.join(', ')}`);
  return removed.length;
}

/**
 * Proxies namespace their model IDs — LiteLLM serves `glm-5.2` as something
 * like `tensorix/z-ai/glm-5.2`. Matching the raw ID against a bare prefix
 * missed every one of those and silently handed back the 8192 default, so the
 * last path segment is tried as well.
 */
function getKnownLimits(id: string) {
  const candidates = [id, id.split('/').pop() ?? id];
  for (const [prefix, limits] of KNOWN_LIMITS) {
    const lowerPrefix = prefix.toLowerCase();
    if (candidates.some(c => c.toLowerCase().startsWith(lowerPrefix))) { return limits; }
  }
  return DEFAULT_LIMITS;
}

function toDisplayName(id: string): string {
  return id.split(/[-_.]/).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

// ── Slug helpers ───────────────────────────────────────────────────────────────

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  // "Alibaba DashScope" → "alibaba-dashscope"
  // "My Local LLM v2"  → "my-local-llm-v2"
  // "OpenRouter"       → "openrouter"
}

function uniqueSlug(name: string, existingIds: string[]): string {
  const base = toSlug(name);
  if (!existingIds.includes(base)) { return base; }
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.includes(candidate)) { return candidate; }
  }
  return `${base}-${Date.now()}`;
}

// ── Settings helpers ───────────────────────────────────────────────────────────

function getProviders(): ProviderConfig[] {
  const raw = vscode.workspace.getConfiguration('customLlm').get<Partial<ProviderConfig>[]>('providers') ?? [];
  // Auto-assign slugs for any provider missing an id (pre-migration or manually edited configs)
  const existingIds: string[] = raw.filter(p => p.id).map(p => p.id!);
  return raw.map(p => {
    if (p.id) { return p as ProviderConfig; }
    const id = uniqueSlug(p.name ?? 'provider', existingIds);
    existingIds.push(id);
    return { ...p, id } as ProviderConfig;
  });
}

async function saveProviders(providers: ProviderConfig[]): Promise<void> {
  // Strip apiKey unconditionally — keys belong in SecretStorage, never in settings.json.
  const sanitized = providers.map(({ apiKey, ...rest }) => rest);
  await vscode.workspace.getConfiguration('customLlm').update('providers', sanitized, vscode.ConfigurationTarget.Global);
}

function getModels(): ModelConfig[] {
  return vscode.workspace.getConfiguration('customLlm').get<ModelConfig[]>('models') ?? [];
}

async function saveModels(models: ModelConfig[]): Promise<void> {
  await vscode.workspace.getConfiguration('customLlm').update('models', models, vscode.ConfigurationTarget.Global);
}

// ── Main-provider settings sync ────────────────────────────────────────────────
//
// customLlm.providerName / baseUrl / apiKey / model / modelName / extraBody are
// editor-friendly "main provider" settings: edits in the Settings UI flow down
// into customLlm.providers / customLlm.models (first entry), and the first
// provider's values flow back up so the UI always shows the current state.

const MAIN_SETTING_KEYS = ['providerName', 'baseUrl', 'apiKey', 'model', 'modelName', 'extraBody'];

/**
 * Placeholder value written back into the `customLlm.apiKey` setting after a
 * real key has been moved into SecretStorage. The Settings UI renders the
 * field as a password box (the key name contains "key"), so a non-empty
 * value shows solid dots — the user sees that a key IS stored, while
 * settings.json only ever holds this harmless marker.
 */
export const API_KEY_SENTINEL = '********';

/**
 * Scalar settings → providers/models. Called on startup and whenever a scalar
 * setting changes. The API key is moved into SecretStorage and cleared from
 * settings — it never persists there.
 */
async function syncSettingsToProviders(store: ApiKeyStore): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const name = String(cfg.get('providerName') ?? '').trim();
  const baseUrl = String(cfg.get('baseUrl') ?? '').trim();
  if (!baseUrl) { return; }

  // Upsert the main provider (first entry of customLlm.providers).
  const providers = getProviders();
  let main = providers.find(p => p.baseUrl === baseUrl)
    ?? (name ? providers.find(p => p.name === name) : undefined)
    ?? providers[0];
  if (main) {
    main = { ...main, name: name || main.name, baseUrl };
    providers[providers.findIndex(p => p.id === main!.id)] = main;
  } else {
    main = {
      id: uniqueSlug(name || 'custom-provider', providers.map(p => p.id)),
      name: name || 'Custom Provider',
      baseUrl,
    };
    providers.unshift(main);
  }
  await saveProviders(providers);

  // API key: straight into SecretStorage, then a sentinel placeholder is
  // written back to the setting. The real key never persists in settings.json;
  // the sentinel keeps the Settings UI password field showing solid dots
  // ("a key is stored") instead of an empty box. Equal-value writes do not
  // re-fire the config watcher, so this cannot loop into sync again.
  const apiKey = String(cfg.get('apiKey') ?? '');
  if (apiKey && apiKey !== API_KEY_SENTINEL) {
    await store.set(main.id, apiKey);
    await cfg.update('apiKey', API_KEY_SENTINEL, vscode.ConfigurationTarget.Global);
    logLine(`moved API key for "${main.name}" from settings into secret storage`);
  }

  // Optional model entry (customLlm.model → customLlm.models).
  const modelId = String(cfg.get('model') ?? '').trim();
  if (modelId) {
    const models = getModels();
    const limits = getKnownLimits(modelId);
    const existing = models.find(m => m.id === modelId && m.providerId === main!.id);
    const entry: ModelConfig = {
      id: modelId,
      name: String(cfg.get('modelName') ?? '').trim() || existing?.name || modelId,
      providerId: main.id,
      maxInputTokens:  existing?.maxInputTokens  ?? limits.maxInputTokens,
      maxOutputTokens: existing?.maxOutputTokens ?? limits.maxOutputTokens,
      ...(existing?.imageInput === undefined ? {} : { imageInput: existing.imageInput }),
      ...(existing?.hidden === undefined ? {} : { hidden: existing.hidden }),
      ...(existing?.pickerId === undefined ? {} : { pickerId: existing.pickerId }),
      ...(existing?.enableThinking === undefined ? {} : { enableThinking: existing.enableThinking }),
    };
    // An object set in settings replaces the body; unset keeps the existing
    // entry's value (discovery never reports extraBody).
    const eb = cfg.get<Record<string, unknown> | null>('extraBody');
    if (eb !== undefined && eb !== null) { entry.extraBody = eb; }
    else if (existing?.extraBody !== undefined) { entry.extraBody = existing.extraBody; }
    if (existing) {
      models[models.findIndex(m => m.id === modelId && m.providerId === main!.id)] = entry;
    } else {
      models.push(entry);
    }
    await saveModels(models);
  }
}

/**
 * providers/models → scalar settings. Runs at startup and whenever the
 * provider list changes, so the Settings UI mirrors the actual first provider
 * (e.g. after the add-provider wizard or a manual settings.json edit).
 */
async function projectMainProviderToSettings(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const providers = getProviders();
  if (providers.length === 0) { return; }
  const main = providers[0];
  const updates: Array<[string, unknown]> = [];
  if (String(cfg.get('providerName') ?? '') !== main.name) { updates.push(['providerName', main.name]); }
  if (String(cfg.get('baseUrl') ?? '') !== main.baseUrl) { updates.push(['baseUrl', main.baseUrl]); }
  for (const [key, value] of updates) {
    // Update silently — equal values do not re-fire the config watcher, so
    // this cannot loop back into syncSettingsToProviders.
    await cfg.update(key, value, vscode.ConfigurationTarget.Global);
  }
}

/**
 * Keep the `customLlm.apiKey` setting in sync with SecretStorage so the
 * Settings UI shows the truth: a stored key displays as solid dots via the
 * `********` sentinel; a removed key clears the field. Runs at startup and
 * after every key edit through the manage-providers command.
 */
async function syncApiKeySentinel(store: ApiKeyStore): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const providers = getProviders();
  const main = providers[0];
  if (!main?.id) { return; }
  const stored = await store.get(main.id);
  const current = String(cfg.get('apiKey') ?? '');
  if (stored && current !== API_KEY_SENTINEL) {
    await cfg.update('apiKey', API_KEY_SENTINEL, vscode.ConfigurationTarget.Global);
    logLine('apiKey: wrote sentinel placeholder (key lives in secret storage)');
  } else if (!stored && current === API_KEY_SENTINEL) {
    await cfg.update('apiKey', '', vscode.ConfigurationTarget.Global);
    logLine('apiKey: cleared sentinel placeholder (no key in secret storage)');
  }
}

// ── Migration of plaintext API keys into SecretStorage ─────────────────────────

/**
 * Moves any `apiKey` still sitting in `customLlm.providers` into SecretStorage
 * and rewrites the setting without it. Runs per configuration scope, so keys in
 * workspace / folder settings are cleaned up too — and in that order, so the
 * scope that wins at read time also wins in SecretStorage.
 */
async function migrateApiKeysToSecretStorage(store: ApiKeyStore): Promise<number> {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const info = cfg.inspect<any[]>('providers');
  const scopes: Array<[any[] | undefined, vscode.ConfigurationTarget]> = [
    [info?.globalValue,          vscode.ConfigurationTarget.Global],
    [info?.workspaceValue,       vscode.ConfigurationTarget.Workspace],
    [info?.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder],
  ];

  let migrated = 0;

  for (const [raw, target] of scopes) {
    if (!Array.isArray(raw) || raw.length === 0) { continue; }

    const existingIds: string[] = raw.filter(p => p?.id).map(p => p.id);
    const pendingKeys: Array<[string, string]> = [];
    let changed = false;

    const cleaned = raw.map(p => {
      if (!p || typeof p !== 'object') { return p; }
      const hasKeyField = Object.prototype.hasOwnProperty.call(p, 'apiKey');
      if (!hasKeyField && p.id) { return p; }

      // A provider carrying a key must have a stable id to file it under
      let id: string = p.id;
      if (!id) {
        id = uniqueSlug(p.name ?? 'provider', existingIds);
        existingIds.push(id);
        changed = true;
      }

      if (!hasKeyField) { return { ...p, id }; }

      changed = true;
      const { apiKey, ...rest } = p;
      if (typeof apiKey === 'string' && apiKey && apiKey !== API_KEY_SENTINEL) {
        pendingKeys.push([id, apiKey]);
        migrated++;
      }
      return { ...rest, id };
    });

    if (!changed) { continue; }

    // Store first, strip second — a failed settings write must not lose the key.
    for (const [id, key] of pendingKeys.splice(0)) {
      await store.set(id, key);
    }
    try {
      await cfg.update('providers', cleaned, target);
    } catch (e) {
      console.error('Qwen Copilot: could not rewrite providers without API keys:', e);
    }
  }

  return migrated;
}

// ── Migration from providerUrl to providerId ───────────────────────────────────

async function migrateToSlugIds(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const rawProviders = cfg.get<any[]>('providers') ?? [];
  const rawModels    = cfg.get<any[]>('models')    ?? [];

  const needsProviderMigration = rawProviders.some(p => !p.id);
  const needsModelMigration    = rawModels.some(m => m.providerUrl && !m.providerId);

  if (!needsProviderMigration && !needsModelMigration) { return; }

  // Assign slugs to providers that are missing one
  const existingIds: string[] = rawProviders.filter(p => p.id).map(p => p.id);
  const migratedProviders = rawProviders.map(p => {
    if (p.id) { return p; }
    const id = uniqueSlug(p.name ?? 'provider', existingIds);
    existingIds.push(id);
    return { ...p, id };
  });

  if (needsProviderMigration) {
    await cfg.update('providers', migratedProviders, vscode.ConfigurationTarget.Global);
  }

  // Re-tag models: providerUrl → providerId
  if (needsModelMigration) {
    const urlToId = new Map<string, string>(migratedProviders.map((p: any) => [p.baseUrl, p.id]));
    const migratedModels = rawModels.map(m => {
      if (!m.providerUrl || m.providerId) { return m; }
      const { providerUrl, ...rest } = m;
      return { ...rest, providerId: urlToId.get(providerUrl) ?? '' };
    });
    await cfg.update('models', migratedModels, vscode.ConfigurationTarget.Global);
  }
}

// ── Model discovery ────────────────────────────────────────────────────────────

/**
 * What an endpoint actually told us about a model. Token limits are left
 * undefined when the endpoint didn't report them, so the merge step can tell a
 * real value apart from a guess and avoid overwriting a hand-tuned setting
 * with the built-in default.
 */
interface DiscoveredModel {
  id: string;
  name: string;
  providerId: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  imageInput?: boolean;
  hidden?: boolean;
}

/**
 * `model_info.mode` values that can serve a chat completion. Catalogues also
 * list text-to-speech, image, video, embedding and rerank models, and a chat
 * request to any of those can only fail — they just add noise to the picker.
 *
 * An allowlist rather than a denylist of known-bad modes, so a mode nobody has
 * seen yet (video generation, for one) is hidden instead of leaking through. A
 * model that reports *no* mode is left visible: most OpenAI-compatible
 * endpoints report nothing at all, and guessing there would hide real models.
 */
const CHAT_MODES = new Set(['chat', 'completion']);

function isHiddenByMetadata(mode: unknown, blocked: unknown): boolean {
  if (blocked === true) { return true; }
  return typeof mode === 'string' && mode.length > 0 && !CHAT_MODES.has(mode.toLowerCase());
}

/** Endpoints disagree on the field name; treat 0 / null / negative as "not reported". */
function reportedLimit(...values: Array<number | null | undefined>): number | undefined {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) { return Math.floor(v); }
  }
  return undefined;
}

async function fetchModelsForProvider(provider: ProviderConfig, apiKey: string): Promise<DiscoveredModel[] | null> {
  if (!apiKey) { return null; }

  const baseUrl = provider.baseUrl.replace(/\/$/, '');
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${apiKey}`,
  };
  const timeoutMs = vscode.workspace.getConfiguration('customLlm').get<number>('discoveryTimeoutMs', 8000);
  const fail = (stage: string, e: unknown): null => {
    logLine(`[discover] ${provider.name}: ${stage} failed — ${e instanceof Error ? e.message : String(e)}${errorCauseDetail(e)}`);
    return null;
  };

  // 1. Try /model/info first (LiteLLM endpoint -- richer metadata). Any
  // failure here (timeout, network, malformed JSON) must NOT abort discovery:
  // it used to swallow the whole function and skip the /models fallback.
  try {
    const infoRes = await fetch(`${baseUrl}/model/info`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (infoRes.ok) {
      const infoJson = await infoRes.json() as {
        data?: Array<{
          model_name?: string;
          model_info?: {
            max_tokens?: number;
            max_input_tokens?: number;
            max_output_tokens?: number;
            supports_tool_choice?: boolean;
            supports_function_calling?: boolean;
            supports_vision?: boolean;
            mode?: string;
            blocked?: boolean;
          };
        }>;
      };

      if (Array.isArray(infoJson?.data) && infoJson.data.length > 0) {
        return infoJson.data
          .filter(m => !!m.model_name)
          .map(m => {
            const id = m.model_name!;
            const info = m.model_info ?? {};
            return {
              id,
              name: toDisplayName(id),
              providerId: provider.id,
              maxInputTokens:  reportedLimit(info.max_input_tokens),
              // `max_output_tokens` is what LiteLLM configs actually set; only
              // reading `max_tokens` meant that value was ignored and every
              // namespaced model fell back to the 8192 default.
              maxOutputTokens: reportedLimit(info.max_output_tokens, info.max_tokens),
              // Only recorded when the endpoint actually reports it — an absent
              // flag means "unknown", which is treated as vision-capable.
              ...(typeof info.supports_vision === 'boolean' ? { imageInput: info.supports_vision } : {}),
              // Applied only to models we have never seen before (see the merge
              // below), so unhiding one by hand survives the next refresh.
              ...(isHiddenByMetadata(info.mode, info.blocked) ? { hidden: true } : {}),
            };
          });
      }
    }
  } catch (e) {
    logLine(`[discover] ${provider.name}: /model/info failed (${e instanceof Error ? e.message : String(e)}${errorCauseDetail(e)}) — falling back to /models`);
  }

  // 2. Fallback to /models (standard OpenAI endpoint)
  try {
    const modelsUrl = `${baseUrl}/models`;
    const res = await fetch(modelsUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { return fail(`/models (HTTP ${res.status})`, new Error((await res.text().catch(() => '')) || res.statusText)); }

    const json = await res.json() as {
      data?: Array<{
        id: string;
        context_length?: number;
        max_completion_tokens?: number;
        max_output_tokens?: number;
        top_provider?: { context_length?: number; max_completion_tokens?: number };
      }>;
    };
    if (!Array.isArray(json?.data) || json.data.length === 0) {
      return fail('/models', new Error('empty or missing data array'));
    }

    return json.data.map(m => ({
      id: m.id,
      name: toDisplayName(m.id),
      providerId: provider.id,
      maxInputTokens:  reportedLimit(m.context_length, m.top_provider?.context_length),
      maxOutputTokens: reportedLimit(
        m.max_completion_tokens,
        m.max_output_tokens,
        m.top_provider?.max_completion_tokens,
      ),
    }));
  } catch (e) {
    return fail('/models', e);
  }
}

/**
 * Built-in defaults are a floor, not a one-time bootstrap. They used to be
 * written only on a completely fresh setup (no providers AND an empty model
 * list), so any install that predates a catalogue addition — or whose
 * discovery never returned the new id — never saw the new model in the
 * picker. Append every catalogue entry still missing from settings; entries
 * that already exist are left untouched (user edits always win).
 *
 * Target provider: the first DashScope endpoint (Coding Plan or standard —
 * the catalogue is Bailian's); with no provider configured, the built-in
 * default DashScope setup. Other Alibaba-family gateways are deliberately
 * NOT seeded: Token Plan (`token-plan.*.maas.aliyuncs.com`) only routes the
 * models in its own catalogue — seeding `qwen3.8-max-0902` there produced
 * picker entries that fail with `404: Model not exist` (v0.7.5 regression,
 * reverted). Dedicated MaaS deployments (`llm-*.*.maas.aliyuncs.com`) serve
 * exactly the models they were deployed with and report them via /models, so
 * discovery alone governs them — same as OpenRouter, Ollama, LiteLLM, vLLM.
 */
async function seedMissingDefaultModels(providers: ProviderConfig[]): Promise<boolean> {
  const dashscope = providers.find(p =>
    typeof p.baseUrl === 'string' && /dashscope[^/]*\.aliyuncs\.com/i.test(p.baseUrl)
  );
  const targetProviderId = dashscope?.id
    ?? (providers.length === 0 ? toSlug(DEFAULT_PROVIDER.name) : undefined); // "alibaba-dashscope"
  if (!targetProviderId) { return false; }

  const models = getModels();
  const owned = new Set(models.filter(m => m.providerId === targetProviderId).map(m => m.id));
  const missing = DEFAULT_MODELS.filter(m => !owned.has(m.id));
  if (missing.length === 0) { return false; }

  await saveModels([...models, ...missing.map(m => ({ ...m, providerId: targetProviderId }))]);
  logLine(`[defaults] added ${missing.length} built-in model(s) missing from settings: ${missing.map(m => m.id).join(', ')}`);
  return true;
}

async function discoverAllModels(store: ApiKeyStore, silent = false): Promise<void> {
  const providers = getProviders();

  // Top the list up with any built-in catalogue entries missing from
  // settings: fresh installs get the full list, upgrades get the entries
  // added since their last run. With no provider configured this is the
  // whole model source; with a DashScope provider it also guarantees the
  // catalogue even when discovery fails or omits an id. Returns false
  // (no write) for non-DashScope setups that already have everything.
  await seedMissingDefaultModels(providers);

  if (providers.length === 0) { return; }

  // Fetch models from every provider concurrently
  const keys = await store.getMany(providers.map(p => p.id));
  const results = await Promise.all(
    providers.map(p => fetchModelsForProvider(p, keys.get(p.id) ?? ''))
  );

  // Merge: existing user models stay, newly discovered are added/updated.
  // Precedence per field is: what the endpoint reported > what is already in
  // settings > the built-in guess. Discovery used to replace entries wholesale,
  // which reset hand-tuned token limits to the 8192 default on every refresh.
  const existing = getModels();
  // Key is the picker id — bare `id` normally, `providerId/id` when two
  // providers expose the same model id, so neither overwrites the other.
  // Non-chat entries already in settings (imported by an older version, before
  // these families were recognised) are dropped here rather than carried
  // forward — discovery only ever adds, so this is where a stale wan2.7-image
  // leaves the list for good.
  const merged = new Map<string, ModelConfig>(
    existing.filter(m => !isNonChatModel(m.id)).map(m => [m.pickerId ?? m.id, m])
  );

  const makeEntry = (
    id: string,
    providerId: string,
    m: DiscoveredModel,
    previous: ModelConfig | undefined,
    pickerId?: string
  ): ModelConfig => {
    const known = getKnownLimits(id);
    // "Known" means the model id matches an entry in the OFFICIAL catalogue —
    // getKnownLimits() returns DEFAULT_LIMITS for unknown models, so compare
    // against the prefix table directly (a gateway model like wan2.7-image
    // must not be treated as a known vision-capable model).
    const knownModel = KNOWN_LIMITS.some(([prefix]) => id.startsWith(prefix));
    // Known text-only models (no vision in the official spec).
    const textOnly = knownModel && KNOWN_TEXT_ONLY_PREFIXES.some(p => id.startsWith(p));
    // Vision capability resolution:
    //   • endpoint reports `true`  → trust it
    //   • known model (non-text-only) → official spec says vision-capable.
    //     Gateways like Coding Plan report supports_vision=false for EVERY
    //     model (their compat layer doesn't mark vision), and previous
    //     entries may have captured that unreliable false — force true.
    //   • unknown model → endpoint report, else previous, else true
    const imageInput =
      m.imageInput === true ? true :
      knownModel && !textOnly ? true :
      (m.imageInput ?? previous?.imageInput);
    // `hidden` is the user's call once the model exists in settings: an entry
    // already there keeps whatever it has, so unhiding is not undone by the
    // next refresh. Metadata only decides for models seen for the first time.
    const hidden = previous ? previous.hidden : m.hidden;
    // Token-limit precedence. Input and output serve different purposes:
    //
    //   maxInputTokens  → what the UI shows as the context window. Endpoint
    //                     reports are frequently wrong on gateways (DashScope
    //                     Coding Plan reports qwen3.8-max as 144K, clobbering
    //                     the official 991,808 window), so the built-in spec
    //                     wins unless the user hand-tuned the value.
    //   maxOutputTokens → what we actually SEND as max_tokens. Gateways
    //                     ENFORCE their reported output cap (Coding Plan caps
    //                     output at 16K; sending 131,072 makes the gateway
    //                     drop the connection after ~7s), so the endpoint
    //                     value wins unless the user hand-tuned it.
    //
    // Hand-tuned detection: prev is "hand-tuned" only when it differs from
    // BOTH the endpoint report AND the built-in spec — a prev equal to the
    // spec is our own previous write, not a user edit.
    const pickLimit = (
      reported: number | undefined,
      prev: number | undefined,
      knownVal: number | undefined,
      fallback: number,
      preferKnown: boolean,
    ): number => {
      if (prev !== undefined && reported !== undefined && prev !== reported && prev !== knownVal) { return prev; }
      if (preferKnown && knownVal !== undefined) { return knownVal; }
      if (!preferKnown && reported !== undefined) { return reported; }
      if (prev !== undefined) { return prev; }
      if (reported !== undefined) { return reported; }
      if (knownVal !== undefined) { return knownVal; }
      return fallback;
    };
    const entry: ModelConfig = {
      id,
      name: previous?.name ?? m.name,
      providerId,
      maxInputTokens:  pickLimit(m.maxInputTokens,  previous?.maxInputTokens,  known.maxInputTokens, DEFAULT_LIMITS.maxInputTokens, true),
      maxOutputTokens: pickLimit(m.maxOutputTokens, previous?.maxOutputTokens, known.maxOutputTokens, DEFAULT_LIMITS.maxOutputTokens, false),
      ...(pickerId === undefined ? {} : { pickerId }),
      ...(imageInput === undefined ? {} : { imageInput }),
      ...(hidden === undefined ? {} : { hidden }),
      // Hand-tuned per-model options must survive refreshes — discovery never
      // reports them, so they are preserved from the previous entry only.
      ...(previous?.enableThinking === undefined ? {} : { enableThinking: previous.enableThinking }),
      ...(previous?.extraBody === undefined ? {} : { extraBody: previous.extraBody }),
    };
    // Log limit corrections so the output channel shows why a model's
    // numbers changed (auditable against unreliable gateway reports).
    if (
      known.maxInputTokens > 0 &&
      m.maxInputTokens !== undefined &&
      m.maxInputTokens !== entry.maxInputTokens
    ) {
      logLine(`[discover] ${id}: endpoint reported ${m.maxInputTokens} input tokens — using official ${entry.maxInputTokens}`);
    }
    if (
      m.maxOutputTokens !== undefined &&
      m.maxOutputTokens !== entry.maxOutputTokens
    ) {
      logLine(`[discover] ${id}: endpoint reports output cap ${m.maxOutputTokens} — using it (max_tokens over this gets the connection dropped)`);
    }
    if (
      previous?.imageInput === false &&
      entry.imageInput === true &&
      known.maxInputTokens > 0
    ) {
      logLine(`[discover] ${id}: vision was disabled by an unreliable endpoint report — restored to true (official spec)`);
    }
    return entry;
  };

  let discovered = 0;
  let hiddenCount = 0;
  let conflictedCount = 0;
  let skippedNonChat = 0;
  for (let i = 0; i < providers.length; i++) {
    const providerModels = results[i];
    if (!providerModels) { continue; }
    for (const m of providerModels) {
      // Image / video / speech models are dropped outright rather than merely
      // hidden: a chat request to them can only fail, and there is no way to
      // return a generated file to Copilot Chat. Gateways that expose them via
      // `/models` report no `mode`, so the model id is the only signal available.
      if (isNonChatModel(m.id)) {
        skippedNonChat++;
        continue;
      }
      // Does another provider already own this bare model id?
      const owner = [...merged.values()].find(e => e.id === m.id && e.providerId !== m.providerId);
      let entry: ModelConfig;
      if (owner) {
        // Conflict: namespace both entries so the picker can tell them apart.
        const ownerKey = owner.pickerId ?? `${owner.providerId}/${m.id}`;
        if (!owner.pickerId) {
          merged.delete(m.id);
          merged.set(ownerKey, { ...owner, pickerId: ownerKey });
        }
        const nsKey = `${m.providerId}/${m.id}`;
        entry = makeEntry(m.id, m.providerId, m, merged.get(nsKey), nsKey);
        merged.set(nsKey, entry);
        conflictedCount++;
      } else {
        entry = makeEntry(m.id, m.providerId, m, merged.get(m.id));
        merged.set(m.id, entry);
      }
      discovered++;
      if (entry.hidden) { hiddenCount++; }
    }
  }

  await saveModels([...merged.values()]);

  if (skippedNonChat > 0) {
    logLine(`[discover] skipped ${skippedNonChat} non-chat model(s) (image/video/speech — unreachable through a chat provider)`);
  }

  const notify = vscode.workspace.getConfiguration('customLlm').get<boolean>('notifyOnDiscovery', true);
  if (!silent && notify && discovered > 0) {
    const names = providers.map(p => p.name).join(', ');
    let msg = vscode.l10n.t('Qwen Copilot: {0} models loaded from {1}', discovered, names);
    if (hiddenCount > 0) {
      msg += vscode.l10n.t(' — {0} hidden from the picker (non-chat models; set "hidden": false in customLlm.models to show one)', hiddenCount);
    }
    if (conflictedCount > 0) {
      msg += vscode.l10n.t(' — {0} shared model id(s) namespaced per provider (e.g. providerId/modelId)', conflictedCount);
    }
    vscode.window.showInformationMessage(msg);
  }
}

// ── Copilot BYOK cleanup ───────────────────────────────────────────────────────

async function cleanupLegacyByokEntries(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('github.copilot.chat');
  const existing = cfg.get<Record<string, object>>('customOAIModels');
  if (!existing || Object.keys(existing).length === 0) { return; }

  const ourModelIds = new Set(getModels().map(m => m.id));
  const cleaned: Record<string, object> = {};
  let removed = 0;

  for (const [id, val] of Object.entries(existing)) {
    if (ourModelIds.has(id)) {
      removed++;
      continue;
    }
    cleaned[id] = val;
  }

  if (removed === 0) { return; }

  try {
    await cfg.update('customOAIModels', cleaned, vscode.ConfigurationTarget.Global);
  } catch { /* older VS Code or no permission */ }
}

// ── Commands ───────────────────────────────────────────────────────────────────

async function promptForApiKey(providerName: string, currentValue = ''): Promise<string | undefined> {
  return vscode.window.showInputBox({
    title: vscode.l10n.t('Qwen Copilot -- API Key for "{0}"', providerName),
    prompt: vscode.l10n.t('Paste your API key (e.g. sk-...). Required for most providers.'),
    placeHolder: 'sk-...',
    password: true,
    value: currentValue,
    ignoreFocusOut: true,
  });
}

async function cmdAddProvider(store: ApiKeyStore, provider?: CustomLlmProvider): Promise<void> {
  // VS Code 1.104+ -- when this command is invoked as a managementCommand
  // from the Copilot model-picker panel, the webview keeps focus and immediately
  // dismisses any showInputBox that opens synchronously. A short settle-time
  // lets VS Code close the picker panel before we show our native dialogs.
  await new Promise<void>(resolve => setTimeout(resolve, 200));

  const name = await vscode.window.showInputBox({
    title: vscode.l10n.t('Qwen Copilot -- Provider name'),
    prompt: vscode.l10n.t('e.g. "Alibaba DashScope" or "OpenRouter"'),
    placeHolder: vscode.l10n.t('My Provider'),
    ignoreFocusOut: true,
  });
  if (!name) { return; }

  const baseUrl = await vscode.window.showInputBox({
    title: vscode.l10n.t('Qwen Copilot -- Base URL'),
    prompt: vscode.l10n.t('OpenAI-compatible endpoint URL (must end with /v1)'),
    placeHolder: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    ignoreFocusOut: true,
  });
  if (!baseUrl) { return; }

  const apiKey = await promptForApiKey(name);
  if (apiKey === undefined) { return; }

  const providers = getProviders();
  // Replace if same URL already exists (keep existing slug)
  const idx = providers.findIndex(p => p.baseUrl === baseUrl);
  let providerId: string;
  if (idx >= 0) {
    providerId = providers[idx].id;
    providers[idx] = { ...providers[idx], name, baseUrl };
  } else {
    providerId = uniqueSlug(name, providers.map(p => p.id));
    providers.push({ id: providerId, name, baseUrl });
  }
  await saveProviders(providers);
  await store.set(providerId, apiKey);

  // Safety net -- if the API key prompt was dismissed by a VS Code UI transition,
  // offer a second chance via notification action.
  const addKeyNowAction = vscode.l10n.t('Add API key now');
  if (!apiKey) {
    vscode.window.showWarningMessage(
      vscode.l10n.t('Qwen Copilot: Provider "{0}" saved without an API key.', name),
      addKeyNowAction
    ).then(async choice => {
      if (choice !== addKeyNowAction) { return; }
      const key = await promptForApiKey(name);
      if (!key) { return; }
      await store.set(providerId, key);
      await discoverAllModels(store, false);
      await cleanupLegacyByokEntries();
      provider?.notifyModelsChanged();
    });
  } else {
    vscode.window.showInformationMessage(vscode.l10n.t('Qwen Copilot: Provider "{0}" saved. Fetching models...', name));
  }

  await discoverAllModels(store, false);
  await cleanupLegacyByokEntries();
  provider?.notifyModelsChanged();
}

async function cmdManageProviders(store: ApiKeyStore, provider: CustomLlmProvider): Promise<void> {
  // VS Code 1.104+ -- when invoked as managementCommand from the Copilot
  // model-picker (both gear icon and "Add Models" flows) the webview keeps
  // focus and can dismiss native dialogs opened synchronously. A short
  // settle-time lets VS Code close the picker before we show our UI.
  await new Promise<void>(resolve => setTimeout(resolve, 200));

  const providers = getProviders();
  if (providers.length === 0) {
    // Skip the info-message toast; jump straight to the add wizard so the
    // QuickPick / InputBox flow works correctly from the picker context.
    await cmdAddProvider(store, provider);
    return;
  }

  const keys = await store.getMany(providers.map(p => p.id));
  const items = [
    ...providers.map((p, i) => ({
      label: p.name,
      description: p.baseUrl,
      detail: keys.get(p.id) ? vscode.l10n.t('API key set (secure storage)') : vscode.l10n.t('No API key'),
      index: i,
    })),
    { label: vscode.l10n.t('$(add) Add new provider'), description: '', detail: '', index: -1 },
  ];

  const pick = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('Qwen Copilot -- Manage providers'),
    placeHolder: vscode.l10n.t('Select a provider to edit, or add a new one'),
  });
  if (!pick) { return; }

  if (pick.index === -1) {
    await cmdAddProvider(store, provider);
    return;
  }

  const actEditName = vscode.l10n.t('Edit name');
  const actEditUrl = vscode.l10n.t('Edit endpoint URL');
  const actEditKey = vscode.l10n.t('Edit API key');
  const actRemove = vscode.l10n.t('Remove');
  const action = await vscode.window.showQuickPick(
    [actEditName, actEditUrl, actEditKey, actRemove],
    { title: vscode.l10n.t('Provider: {0}', pick.label) }
  );
  if (!action) { return; }

  if (action === actRemove) {
    const removedId = providers[pick.index].id;
    providers.splice(pick.index, 1);
    await saveProviders(providers);
    await store.delete(removedId);
    // Remove all models belonging to this provider
    const remaining = getModels().filter(m => m.providerId !== removedId);
    await saveModels(remaining);
    vscode.window.showInformationMessage(vscode.l10n.t('Qwen Copilot: Provider "{0}" removed.', pick.label));

  } else if (action === actEditName) {
    const p = providers[pick.index];
    const newName = await vscode.window.showInputBox({
      title: vscode.l10n.t('Edit provider name'),
      value: p.name,
      ignoreFocusOut: true,
    });
    if (newName === undefined) { return; }
    providers[pick.index].name = newName;
    // Note: slug (id) intentionally not changed — models remain linked
    await saveProviders(providers);
    vscode.window.showInformationMessage(vscode.l10n.t('Qwen Copilot: Provider renamed to "{0}".', newName));

  } else if (action === actEditUrl) {
    const p = providers[pick.index];
    const newUrl = await vscode.window.showInputBox({
      title: vscode.l10n.t('Edit endpoint URL for "{0}"', p.name),
      prompt: vscode.l10n.t('OpenAI-compatible endpoint URL (must end with /v1)'),
      value: p.baseUrl,
      placeHolder: 'https://coding-intl.dashscope.aliyuncs.com/v1',
      ignoreFocusOut: true,
    });
    if (newUrl === undefined) { return; }
    providers[pick.index].baseUrl = newUrl;
    await saveProviders(providers);
    // No model re-tagging needed — models link by providerId (slug), not by URL
    vscode.window.showInformationMessage(vscode.l10n.t('Qwen Copilot: "{0}" endpoint updated. Refreshing models...', p.name));
    await discoverAllModels(store, true);

  } else {
    // Edit API key
    const p = providers[pick.index];
    const apiKey = await promptForApiKey(p.name, await store.get(p.id));
    if (apiKey === undefined) { return; }
    await store.set(p.id, apiKey);
    vscode.window.showInformationMessage(
      apiKey
        ? vscode.l10n.t('Qwen Copilot: "{0}" API key updated in secure storage. Refreshing models...', p.name)
        : vscode.l10n.t('Qwen Copilot: "{0}" API key removed from secure storage.', p.name)
    );
    await syncApiKeySentinel(store);
    await discoverAllModels(store, true);
  }

  await cleanupLegacyByokEntries();
  provider.notifyModelsChanged();
}

async function cmdTestConnection(store: ApiKeyStore): Promise<void> {
  const providers = getProviders();
  if (providers.length === 0) {
    vscode.window.showWarningMessage(
      vscode.l10n.t('Qwen Copilot: No providers configured yet.'),
      vscode.l10n.t('Add provider')
    ).then(c => { if (c) { vscode.commands.executeCommand('qwen-copilot.addProvider'); } });
    return;
  }

  // If multiple providers, let user pick one; otherwise test the only one
  let selected: ProviderConfig;
  if (providers.length === 1) {
    selected = providers[0];
  } else {
    const keys = await store.getMany(providers.map(p => p.id));
    const pick = await vscode.window.showQuickPick(
      providers.map((p, i) => ({
        label: p.name,
        description: p.baseUrl,
        detail: keys.get(p.id) ? vscode.l10n.t('API key set (secure storage)') : vscode.l10n.t('No API key'),
        index: i,
      })),
      { title: vscode.l10n.t('Qwen Copilot -- Test connection'), placeHolder: vscode.l10n.t('Select provider to test') }
    );
    if (!pick) { return; }
    selected = providers[pick.index];
  }

  const selectedKey = await store.get(selected.id);

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Qwen Copilot: Testing "{0}"...', selected.name), cancellable: false },
    async () => {
      const baseUrl = selected.baseUrl.replace(/\/$/, '');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(selectedKey ? { 'Authorization': `Bearer ${selectedKey}` } : {}),
      };
      const discoveryTimeoutMs = vscode.workspace.getConfiguration('customLlm').get<number>('discoveryTimeoutMs', 8000);
      const t0 = Date.now();

      // Step 1 -- model list (try /model/info first, then /models)
      let modelCount = 0;
      let endpointUsed = '';
      try {
        const infoRes = await fetch(`${baseUrl}/model/info`, { headers, signal: AbortSignal.timeout(discoveryTimeoutMs) });
        if (infoRes.ok) {
          const j = await infoRes.json() as { data?: unknown[] };
          modelCount = j?.data?.length ?? 0;
          endpointUsed = '/model/info';
        } else {
          const modelsRes = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(discoveryTimeoutMs) });
          if (modelsRes.ok) {
            const j = await modelsRes.json() as { data?: unknown[] };
            modelCount = j?.data?.length ?? 0;
            endpointUsed = '/models';
          }
        }
      } catch (e) {
        vscode.window.showErrorMessage(
          vscode.l10n.t('Qwen Copilot "{0}" -- unreachable: {1}', selected.name, e instanceof Error ? e.message : String(e))
        );
        return;
      }

      // Step 2 -- quick ping (tiny chat request to verify the model responds)
      let pingMs = -1;
      const models = getModels().filter(m => m.providerId === selected.id);
      if (models.length > 0) {
        const pingModel = models[0];
        const t1 = Date.now();
        try {
          const pingRes = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: pingModel.id,
              messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }],
              max_tokens: 8,
              stream: false,
            }),
            signal: AbortSignal.timeout(15000),
          });
          if (pingRes.ok) { pingMs = Date.now() - t1; }
        } catch { /* ping is best-effort */ }
      }

      const listMs = Date.now() - t0 - (pingMs > 0 ? pingMs : 0);
      const pingInfo = pingMs >= 0 ? vscode.l10n.t(' / ping {0}ms', pingMs) : '';

      if (modelCount > 0) {
        vscode.window.showInformationMessage(
          vscode.l10n.t('Qwen Copilot "{0}" -- {1} models via {2} ({3}ms){4}', selected.name, modelCount, endpointUsed, listMs, pingInfo)
        );
      } else {
        vscode.window.showWarningMessage(
          vscode.l10n.t('Qwen Copilot "{0}" -- server reachable but returned 0 models. Check base URL and API key.', selected.name)
        );
      }
    }
  );
}

// ── Activate ───────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  const apiKeys = new ApiKeyStore(context.secrets);

  // The status bar is owned by the provider, which honours `statusBar.enabled`
  // and toggles it live when the setting changes.
  const provider = new CustomLlmProvider(apiKeys);
  const registration = vscode.lm.registerLanguageModelChatProvider('qwen-copilot', provider);

  // Conflict guard: another extension registering the legacy `custom-llm`
  // vendor (or the same `customLlm` settings) would overwrite this provider
  // and trample the settings. Warn once so the user can uninstall it.
  const SELF_ID = 'martinriha.qwen-for-github-copilot-provider';
  const conflicting = vscode.extensions.all.find(e => {
    if (e.id === SELF_ID) { return false; }
    const lmc = e.packageJSON?.contributes?.languageModelChatProviders;
    return Array.isArray(lmc) && lmc.some(p => p.vendor === 'custom-llm');
  });
  if (conflicting) {
    const openView = vscode.l10n.t('Open Extensions view');
    vscode.window.showWarningMessage(
      vscode.l10n.t(
        'Qwen Copilot: extension "{0}" also registers the `custom-llm` provider vendor and uses the same `customLlm` settings. It conflicts with this extension — models and settings may be overwritten. Please uninstall it.',
        conflicting.id
      ),
      openView
    ).then(choice => {
      if (choice === openView) {
        void vscode.commands.executeCommand('workbench.extensions.action.showExtensionsWithIds', [conflicting.id]);
      }
    });
  }

  // Startup sequence:
  // 1. main-provider scalar settings → providers/models (migrates pre-0.5
  //    customLlm.baseUrl / apiKey configs and moves any key into SecretStorage)
  // 2. project the first provider back into the scalar settings so the
  //    Settings UI mirrors reality (overrides stale legacy values)
  // 3. providerUrl -> providerId migration, plaintext-key sweep
  // 4. discover models, clean up stale BYOK entries
  (async () => {
    await syncSettingsToProviders(apiKeys);
    await syncApiKeySentinel(apiKeys);
    await projectMainProviderToSettings();
    await migrateToSlugIds();
    const movedKeys = await migrateApiKeysToSecretStorage(apiKeys);
    if (movedKeys > 0) {
      vscode.window.showInformationMessage(
        movedKeys === 1
          ? vscode.l10n.t('Qwen Copilot: moved 1 API key out of settings.json into VS Code encrypted secret storage.')
          : vscode.l10n.t('Qwen Copilot: moved {0} API keys out of settings.json into VS Code encrypted secret storage.', movedKeys)
      );
    }
    // Built-in catalogue entries self-heal even when discovery is disabled —
    // a model added to the defaults shows up in the picker with no network I/O.
    await seedMissingDefaultModels(getProviders());
    // Non-chat models (image / video / speech) can never work through a chat
    // provider, so evict any an earlier version imported before the startup
    // path below — unconditionally, since discovery is optional and can fail.
    await pruneNonChatModels();
    const discoverOnStartup = vscode.workspace.getConfiguration('customLlm').get<boolean>('discoverOnStartup', true);
    if (discoverOnStartup) {
      await discoverAllModels(apiKeys, true);
    }
    await cleanupLegacyByokEntries();
    setTimeout(() => provider.notifyModelsChanged(), 2000);
  })();

  const addProviderCmd = vscode.commands.registerCommand(
    'qwen-copilot.addProvider', () => cmdAddProvider(apiKeys, provider)
  );

  const manageProvidersCmd = vscode.commands.registerCommand(
    'qwen-copilot.manageProviders', () => cmdManageProviders(apiKeys, provider)
  );

  const refreshCmd = vscode.commands.registerCommand('qwen-copilot.refreshModels', async () => {
    vscode.window.showInformationMessage(vscode.l10n.t('Qwen Copilot: Fetching models from all providers...'));
    await discoverAllModels(apiKeys, false);
    await cleanupLegacyByokEntries();
    provider.notifyModelsChanged();
  });

  const testConnectionCmd = vscode.commands.registerCommand(
    'qwen-copilot.testConnection', () => cmdTestConnection(apiKeys)
  );

  const refreshBalanceCmd = vscode.commands.registerCommand(
    'qwen-copilot.refreshBalance', () => provider.refreshBalanceNow()
  );

  const showLogCmd = vscode.commands.registerCommand('qwen-copilot.showLog', () => showLog());

  const cfgWatcher = vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('customLlm.providers')) {
      // A hand-edited settings.json may have re-introduced a plaintext key
      migrateApiKeysToSecretStorage(apiKeys)
        .then(() => discoverAllModels(apiKeys, true))
        .then(() => provider.notifyModelsChanged());
      // Keep the Settings UI in sync with the provider list (wizard edits,
      // manual settings.json changes). Equal values do not re-fire the
      // watcher, so this cannot loop.
      projectMainProviderToSettings().catch(err => logLine(`[sync] projection failed: ${err instanceof Error ? err.message : String(err)}`));
    } else if (e.affectsConfiguration('customLlm.models')) {
      provider.notifyModelsChanged();
    } else if (MAIN_SETTING_KEYS.some(k => e.affectsConfiguration(`customLlm.${k}`))) {
      // Scalar main-provider settings edited in the Settings UI.
      syncSettingsToProviders(apiKeys)
        .then(() => provider.notifyModelsChanged())
        .catch(err => logLine(`[sync] settings → providers failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  });

  registerChatParticipant(context);
  context.subscriptions.push(registration, addProviderCmd, manageProvidersCmd, refreshCmd, testConnectionCmd, showLogCmd, cfgWatcher, provider);
}

export function deactivate() {}
