import type { GLMRequest } from '../types';

export interface ErrorActionUrls {
	configureApiKey?: string;
	showLogs?: string;
	topUp?: string;
	renewCodingPlan?: string;
}

export interface RequestErrorContext {
	baseUrl: string;
	request: GLMRequest;
}

export interface ErrorActionLink {
	labelKey: string;
	url: string;
}

export interface HttpErrorLinkDefinition {
	labelKey: string;
	url: string;
}

export type ApiProviderId = 'glm';
export type HttpErrorLinkStatusKey = 401 | 402 | '5xx';

export type GLMRequestErrorKind = 'http' | 'network' | 'unknown';
