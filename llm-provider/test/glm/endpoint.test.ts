import { describe, expect, it } from 'vitest';
import {
	GLM_CN_ANTHROPIC_BASE_URL,
	GLM_CN_API_HOST,
	GLM_CN_CODING_API_KEY_URL,
	GLM_CN_CODING_BASE_URL,
	GLM_CN_GENERAL_API_KEY_URL,
	GLM_CN_GENERAL_BASE_URL,
	GLM_INTERNATIONAL_ANTHROPIC_BASE_URL,
	GLM_INTERNATIONAL_API_HOST,
	GLM_INTERNATIONAL_CODING_API_KEY_URL,
	GLM_INTERNATIONAL_CODING_BASE_URL,
	GLM_INTERNATIONAL_GENERAL_API_KEY_URL,
	GLM_INTERNATIONAL_GENERAL_BASE_URL,
	identifyOfficialGLMApiMode,
	identifyOfficialGLMPlatform,
	isOfficialGLMBaseUrl,
	normalizeBaseUrl,
	resolveAnthropicBaseUrl,
	resolveEndpointApiKeyUrl,
	resolveEndpointBaseUrl,
	resolveEndpointCredentialChannel,
	resolveEndpointProtocol,
	resolvePresetBaseUrl,
} from '../../src/glm/endpoint';

describe('endpoint helpers', () => {
	it('resolves apiMode and region endpoint presets', () => {
		expect(resolvePresetBaseUrl('coding-plan', 'china')).toBe(GLM_CN_CODING_BASE_URL);
		expect(resolvePresetBaseUrl('standard', 'china')).toBe(GLM_CN_GENERAL_BASE_URL);
		expect(resolvePresetBaseUrl('coding-plan', 'international')).toBe(
			GLM_INTERNATIONAL_CODING_BASE_URL,
		);
		expect(resolvePresetBaseUrl('standard', 'international')).toBe(
			GLM_INTERNATIONAL_GENERAL_BASE_URL,
		);
	});


	it('normalizes trailing slashes and surrounding whitespace', () => {
		expect(normalizeBaseUrl(' https://open.bigmodel.cn/api/paas/v4/// ')).toBe(
			'https://open.bigmodel.cn/api/paas/v4',
		);
	});

	it('identifies official GLM platforms by host', () => {
		expect(identifyOfficialGLMPlatform(`https://${GLM_INTERNATIONAL_API_HOST}/api/paas/v4`)).toBe(
			'zai',
		);
		expect(identifyOfficialGLMPlatform(`https://${GLM_CN_API_HOST}/api/paas/v4`)).toBe('zhipu');
		expect(identifyOfficialGLMPlatform('https://dev.bigmodel.cn/api/paas/v4')).toBeUndefined();
	});

	it('identifies Coding Plan and balance billing from official endpoint paths', () => {
		expect(identifyOfficialGLMApiMode(GLM_CN_CODING_BASE_URL)).toBe('coding-plan');
		expect(identifyOfficialGLMApiMode(GLM_INTERNATIONAL_ANTHROPIC_BASE_URL)).toBe('coding-plan');
		expect(identifyOfficialGLMApiMode(GLM_CN_GENERAL_BASE_URL)).toBe('standard');
		expect(identifyOfficialGLMApiMode(GLM_INTERNATIONAL_GENERAL_BASE_URL)).toBe('standard');
		expect(identifyOfficialGLMApiMode('https://open.bigmodel.cn/custom/v1')).toBeUndefined();
	});

	it('does not classify custom or invalid URLs as official', () => {
		expect(identifyOfficialGLMPlatform('https://proxy.example.com/v1')).toBeUndefined();
		expect(identifyOfficialGLMPlatform('not a url')).toBeUndefined();
		expect(isOfficialGLMBaseUrl('https://proxy.example.com/v1')).toBe(false);
	});

	it('resolves the Anthropic endpoint for both regions (regression: international was hardcoded to CN)', () => {
		expect(resolveAnthropicBaseUrl('china')).toBe(GLM_CN_ANTHROPIC_BASE_URL);
		expect(resolveAnthropicBaseUrl('international')).toBe(GLM_INTERNATIONAL_ANTHROPIC_BASE_URL);
	});
});

describe('endpoint preset resolver', () => {
	it('resolves every preset to its official base URL', () => {
		expect(resolveEndpointBaseUrl('china-coding')).toBe(GLM_CN_CODING_BASE_URL);
		expect(resolveEndpointBaseUrl('china-standard')).toBe(GLM_CN_GENERAL_BASE_URL);
		expect(resolveEndpointBaseUrl('china-anthropic')).toBe(GLM_CN_ANTHROPIC_BASE_URL);
		expect(resolveEndpointBaseUrl('international-coding')).toBe(GLM_INTERNATIONAL_CODING_BASE_URL);
		expect(resolveEndpointBaseUrl('international-standard')).toBe(
			GLM_INTERNATIONAL_GENERAL_BASE_URL,
		);
		expect(resolveEndpointBaseUrl('international-anthropic')).toBe(
			GLM_INTERNATIONAL_ANTHROPIC_BASE_URL,
		);
	});

	it('resolves every preset to its API key management page', () => {
		expect(resolveEndpointApiKeyUrl('china-coding')).toBe(GLM_CN_CODING_API_KEY_URL);
		expect(resolveEndpointApiKeyUrl('china-standard')).toBe(GLM_CN_GENERAL_API_KEY_URL);
		expect(resolveEndpointApiKeyUrl('china-anthropic')).toBe(GLM_CN_CODING_API_KEY_URL);
		expect(resolveEndpointApiKeyUrl('international-coding')).toBe(
			GLM_INTERNATIONAL_CODING_API_KEY_URL,
		);
		expect(resolveEndpointApiKeyUrl('international-standard')).toBe(
			GLM_INTERNATIONAL_GENERAL_API_KEY_URL,
		);
		expect(resolveEndpointApiKeyUrl('international-anthropic')).toBe(
			GLM_INTERNATIONAL_CODING_API_KEY_URL,
		);
	});

	it('maps each preset to its implied wire protocol', () => {
		expect(resolveEndpointProtocol('china-coding')).toBe('openai');
		expect(resolveEndpointProtocol('china-standard')).toBe('openai');
		expect(resolveEndpointProtocol('china-anthropic')).toBe('anthropic');
		expect(resolveEndpointProtocol('international-coding')).toBe('openai');
		expect(resolveEndpointProtocol('international-standard')).toBe('openai');
		expect(resolveEndpointProtocol('international-anthropic')).toBe('anthropic');
	});

	it('shares Coding Plan credentials between OpenAI and Anthropic endpoints', () => {
		expect(resolveEndpointCredentialChannel('china-coding')).toBe('china-coding');
		expect(resolveEndpointCredentialChannel('china-anthropic')).toBe('china-coding');
		expect(resolveEndpointCredentialChannel('international-coding')).toBe('international-coding');
		expect(resolveEndpointCredentialChannel('international-anthropic')).toBe(
			'international-coding',
		);
		expect(resolveEndpointCredentialChannel('china-standard')).toBe('china-standard');
		expect(resolveEndpointCredentialChannel('international-standard')).toBe(
			'international-standard',
		);
	});
});
