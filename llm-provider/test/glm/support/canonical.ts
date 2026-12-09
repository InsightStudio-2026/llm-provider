import { ConfigurationTarget, Uri, __getConfigurationValueAtScope, __setConfigurationValueAtScope } from './vscode.mock';
type Scope = ConfigurationTarget;
function state(target: Scope, resource?: Uri): Record<string, any> {
  return (__getConfigurationValueAtScope('llmProvider.glm.modelManagement', target, resource) as Record<string, any> | undefined) ?? { version: 1 };
}
export function configureConnection(field: 'endpoint' | 'baseUrl', value: unknown, target = ConfigurationTarget.Global, resource?: Uri): void {
  const current = state(target, resource);
  __setConfigurationValueAtScope('llmProvider.glm.modelManagement', { ...current, defaultConnection: { ...current.defaultConnection, [field]: value } }, target, resource);
}
export function configureRouting(field: 'mode' | 'region' | 'protocol', value: unknown, target = ConfigurationTarget.Global, resource?: Uri): void {
  const endpoint = state(target, resource).defaultConnection?.endpoint ?? 'china-coding';
  let region = endpoint.startsWith('international') ? 'international' : 'china';
  let suffix = endpoint.endsWith('anthropic') ? 'anthropic' : endpoint.endsWith('standard') ? 'standard' : 'coding';
  if (field === 'region') region = value === 'international' ? 'international' : 'china';
  if (field === 'mode') suffix = value === 'standard' ? 'standard' : 'coding';
  if (field === 'protocol') suffix = value === 'anthropic' ? 'anthropic' : suffix === 'anthropic' ? 'coding' : suffix;
  configureConnection('endpoint', `${region}-${suffix}`, target, resource);
}
export function configureModelField(field: 'apiModelId' | 'endpointRoute' | 'visionMode', values: Record<string, unknown>, target = ConfigurationTarget.Global, resource?: Uri): void {
  const current = state(target, resource); const models = { ...current.models };
  for (const [id, value] of Object.entries(values ?? {})) Object.defineProperty(models, id, { value: { ...models[id], [field]: value }, enumerable: true, configurable: true, writable: true });
  __setConfigurationValueAtScope('llmProvider.glm.modelManagement', { ...current, models }, target, resource);
}
export function configureCustomModels(models: unknown, target = ConfigurationTarget.Global, resource?: Uri): void {
  const definitions: Record<string, unknown> = Object.create(null);
  if (Array.isArray(models)) for (const model of models) {
    const id = typeof model === 'string' ? model.trim() : typeof model?.id === 'string' ? model.id.trim() : '';
    if (id) definitions[id] = typeof model === 'string' ? {} : Object.fromEntries(Object.entries(model).filter(([key])=>key!=='id'));
  }
  __setConfigurationValueAtScope('llmProvider.glm.modelManagement', { ...state(target, resource), customModels: definitions }, target, resource);
}
