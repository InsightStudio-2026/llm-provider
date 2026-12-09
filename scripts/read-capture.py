# Structured reader for capture-antigravity flows (2026-10-16).
# Pulls every googleapis request out of a .flows file and prints a
# request-card per call: method, host, path, key headers (identity!), and
# the parsed JSON body (model / metadata / request shape) — the diff
# material for the argon supply question.
#
# Usage:
#   & <mitm-venv-python> scripts\read-capture.py <path\to\capture.flows> [--full]

import sys
from mitmproxy import io as mio
from mitmproxy.http import HTTPFlow

# Windows consoles default to a legacy codepage (gbk) that chokes on emoji
# in captured payloads — force UTF-8 before anything prints.
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

path = sys.argv[1]
full = '--full' in sys.argv

INTERESTING_HEADERS = [
    'content-type', 'x-goog-api-client', 'x-goog-user-project',
    'authorization', 'user-agent', 'x-goog-request-reason',
]


def body_json(raw: bytes):
    if not raw:
        return None
    try:
        import json
        return json.loads(raw.decode('utf-8', 'replace'))
    except Exception:
        return None


def redact(value):
    """Mask bearer tokens; the forensics never needs them."""
    if isinstance(value, str) and value.lower().startswith('bearer '):
        return 'bearer <redacted:' + str(len(value)) + ' chars>'
    return value


cards = []
with open(path, 'rb') as fh:
    reader = mio.FlowReader(fh)
    for flow in reader.stream():
        if not isinstance(flow, HTTPFlow) or not flow.request:
            continue
        host = flow.request.pretty_host
        if 'googleapis.com' not in host:
            continue
        req = flow.request
        headers = {k: redact(v) for k, v in req.headers.items() if k.lower() in INTERESTING_HEADERS}
        parsed = body_json(req.raw_content) if req.raw_content else None
        if parsed is not None:
            # Trim heavy contents arrays for readability unless --full.
            if not full and isinstance(parsed, dict):
                inner = parsed.get('request') if isinstance(parsed.get('request'), dict) else None
                for target in ([parsed] + ([inner] if inner else [])):
                    if isinstance(target.get('contents'), list):
                        target['contents'] = [f'<{len(target["contents"])} contents — use --full>']
        cards.append({
            'method': req.method,
            'host': host,
            'path': req.path,
            'status': flow.response.status_code if flow.response else None,
            'headers': headers,
            'body': parsed if parsed is not None else (req.raw_content or b'')[:400].decode('utf-8', 'replace'),
        })

import json
print(json.dumps({'count': len(cards), 'requests': cards}, ensure_ascii=False, indent=2))
