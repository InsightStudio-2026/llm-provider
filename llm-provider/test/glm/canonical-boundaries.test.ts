import { beforeEach, describe, expect, it } from 'vitest';
import { getBaseUrl, getApiProtocol, getCustomModels, getModelIdOverrides, getModelVisionModes, getDebugMode } from '../../src/glm/config';
import { ConfigurationTarget, Uri, __clearConfigurationValues, __getConfigurationValueAtScope, __setConfigurationValueAtScope, __setWorkspaceFolders } from './support/vscode.mock';

const resource = Uri.file('/workspace/app');
const retired = [
  ['apiMode','standard'],['region','international'],['apiProtocol','anthropic'],['endpoint','international-standard'],['baseUrl','https://untrusted.example/v1'],
  ['customModels',[{id:'not-canonical'}]],['modelIdOverrides',{'glm-5.3':'wrong-model'}],['modelVisionModes',{'glm-5.3':'proxy'}],['debug',true],
] as const;
describe('Canonical configuration boundaries (replacement for retired migration contracts)',()=>{
  beforeEach(()=>{__clearConfigurationValues();__setWorkspaceFolders([resource]);});
  for(const scope of [ConfigurationTarget.Global,ConfigurationTarget.Workspace,ConfigurationTarget.WorkspaceFolder]){
    it.each(retired)(`scope ${scope}: does not read or rewrite retired %s`,(field,value)=>{
      const key=`llmProvider.glm.${field}`;
      __setConfigurationValueAtScope(key,value,scope,resource);
      expect(getBaseUrl(resource)).toBe('https://open.bigmodel.cn/api/coding/paas/v4');
      expect(getApiProtocol(resource)).toBe('openai');
      expect(getCustomModels(resource)).toEqual([]);expect(getModelIdOverrides(resource)).toEqual({});expect(getModelVisionModes(resource)).toEqual({});expect(getDebugMode()).toBe('minimal');
      expect(__getConfigurationValueAtScope(key,scope,resource)).toEqual(value);
    });
  }
});
