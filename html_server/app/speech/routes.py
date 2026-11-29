import json
import urllib.error
import urllib.request

from fastapi import APIRouter, Depends, HTTPException

from app.config import SONIOX_API_KEY
from app.deps import require_login_api

api_router = APIRouter(prefix="/api", tags=["speech-api"], dependencies=[Depends(require_login_api)])

SONIOX_TEMP_KEY_URL = "https://api.soniox.com/v1/auth/temporary-api-key"

# Short enough that a lost/forgotten temp key is useless quickly, long
# enough to cover realistic dictation sessions on one of the three Visits
# fields this is wired up to.
TEMP_KEY_EXPIRES_IN_SECONDS = 60
TEMP_KEY_MAX_SESSION_SECONDS = 300


@api_router.post("/speech/token")
def create_speech_token():
    """Mints a short-lived, scoped Soniox API key for the browser to open its
    own realtime transcription WebSocket with (app/static/js/speech_to_text.js).
    The permanent key in SONIOX_API_KEY never leaves this server -- see the
    plan this implements for why (Soniox's own recommended pattern for
    client-side use).
    """
    body = json.dumps({
        "usage_type": "transcribe_websocket",
        "expires_in_seconds": TEMP_KEY_EXPIRES_IN_SECONDS,
        "max_session_duration_seconds": TEMP_KEY_MAX_SESSION_SECONDS,
    }).encode()
    req = urllib.request.Request(
        SONIOX_TEMP_KEY_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {SONIOX_API_KEY}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise HTTPException(502, f"Soniox rejected the token request (HTTP {e.code}).") from e
    except urllib.error.URLError as e:
        raise HTTPException(502, f"Could not reach Soniox to create a speech-to-text token: {e.reason}") from e

    return {"api_key": data["api_key"], "expires_at": data["expires_at"]}
