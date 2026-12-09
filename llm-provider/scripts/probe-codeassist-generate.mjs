// Probe whether the Code Assist generate path accepts the configured OAuth
// client. Sends one minimal non-streaming request.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CLIENT_ID = process.env.LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
	throw new Error('Set LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID and LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET before running this probe.');
}


const creds = JSON.parse(readFileSync(join(homedir(), '.gemini', 'oauth_creds.json'), 'utf8'));
const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
	method: 'POST',
	headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
	body: new URLSearchParams({
		client_id: CLIENT_ID,
		client_secret: CLIENT_SECRET,
		refresh_token: creds.refresh_token,
		grant_type: 'refresh_token',
	}),
});
if (!tokenRes.ok) {
	console.log('REFRESH FAILED', tokenRes.status);
	process.exit(1);
}
const tok = await tokenRes.json();

const res = await fetch('https://cloudcode-pa.googleapis.com/v1internal:generateContent', {
	method: 'POST',
	headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.access_token}` },
	body: JSON.stringify({
		model: 'gemini-2.5-flash',
		user_prompt_id: 'probe-ping',
		request: {
			contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: pong' }] }],
			generationConfig: { maxOutputTokens: 16 },
		},
	}),
});
const body = await res.text();
console.log('generateContent', res.status);
if (res.ok) {
	const j = JSON.parse(body);
	console.log('model reply:', j.response?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '(no text)');
} else {
	console.log(body.slice(0, 500));
}
