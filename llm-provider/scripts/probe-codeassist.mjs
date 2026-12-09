// One-shot sanitized probe: refresh the user's Gemini CLI credential in memory,
// then ask the Code Assist backend for the account tier and quota buckets.
// Prints ONLY tier names and quota numbers — never tokens. No file writes.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// OAuth client credentials must be supplied through the process environment.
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
	console.log('REFRESH FAILED', tokenRes.status, (await tokenRes.text()).slice(0, 200));
	process.exit(1);
}
const tok = await tokenRes.json();
console.log('refresh ok; refresh_token unchanged by server:', tok.refresh_token === undefined || tok.refresh_token === creds.refresh_token);

const meta = { ideName: 'probe', ideVersion: '0.0.0', pluginType: 'GEMINI', platform: 'PLATFORM_UNSPECIFIED' };
const ca = (method, body) =>
	fetch(`https://cloudcode-pa.googleapis.com/v1internal:${method}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.access_token}` },
		body: JSON.stringify(body),
	});

const load = await ca('loadCodeAssist', { metadata: meta, mode: 'FULL_ELIGIBILITY_CHECK' });
const loadBody = await load.text();
console.log('loadCodeAssist', load.status, loadBody.slice(0, 700));
let project;
if (load.ok) {
	try {
		const j = JSON.parse(loadBody);
		project = j.cloudaicompanionProject ?? undefined;
	} catch {
		/* keep undefined */
	}
}

for (const candidate of [project, '']) {
	if (candidate === undefined) {
		continue;
	}
	const quota = await ca('retrieveUserQuota', { project: candidate, userAgent: 'probe' });
	const body = await quota.text();
	console.log(`retrieveUserQuota(project=${candidate || '(empty)'})`, quota.status, body.slice(0, 700));
	if (quota.ok) {
		break;
	}
}
