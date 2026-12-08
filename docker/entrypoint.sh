#!/bin/sh
# Moves all runtime state of StemTube into /data (one volume) by symlinking the
# paths the app hard-codes next to its code.
set -e
D=/data
mkdir -p "$D/downloads" "$D/models" "$D/logs" "$D/flask_session" "$D/cache"

# Files: seed on first start, then link
[ -f "$D/config.json" ] || cp /app/core/config.json "$D/config.json"
[ -f "$D/stemtubes.db" ] || touch "$D/stemtubes.db"
[ -f "$D/youtube_cookies.txt" ] || touch "$D/youtube_cookies.txt"

# Secret key: from the environment, else generated once and kept in /data
if [ -z "$FLASK_SECRET_KEY" ]; then
    [ -s "$D/secret_key" ] || python -c "import secrets; print(secrets.token_hex(32))" > "$D/secret_key"
    FLASK_SECRET_KEY=$(cat "$D/secret_key")
    export FLASK_SECRET_KEY
fi

# Downloads must land in the volume: the tracked config.json carries a host path
python - "$D/config.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as f:
    cfg = json.load(f)
if cfg.get("downloads_directory") != "/app/core/downloads":
    cfg["downloads_directory"] = "/app/core/downloads"
    with open(path, "w") as f:
        json.dump(cfg, f, indent=4)
PY

link() {  # link <path in /app> <path in /data>
    rm -rf "$1"
    ln -s "$2" "$1"
}
link /app/stemtubes.db            "$D/stemtubes.db"
link /app/core/config.json        "$D/config.json"
link /app/core/youtube_cookies.txt "$D/youtube_cookies.txt"
link /app/core/downloads          "$D/downloads"
link /app/core/models             "$D/models"
link /app/logs                    "$D/logs"
link /app/flask_session           "$D/flask_session"

# Model caches (Demucs via torch hub, Whisper via Hugging Face)
export XDG_CACHE_HOME="$D/cache"
export TORCH_HOME="$D/cache/torch"
export HF_HOME="$D/cache/huggingface"

exec "$@"
