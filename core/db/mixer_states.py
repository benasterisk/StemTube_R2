"""
Per-user, per-song mixer settings ("project" state).

One row per (user, video_id): the mixer's pitch, tempo, per-track volume / pan /
mute / solo, loop and count-in, stored as JSON so the desktop mixer and the mobile
mixer pick up where the user left off, on any device.
"""

import json
import time

from core.db.connection import _conn

# Generous ceiling: a 17-stem song with MIDI tracks stays far below it
MAX_STATE_BYTES = 64 * 1024


def init_mixer_states_table():
    """Create the mixer_states table if it does not exist."""
    with _conn() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS mixer_states (
                user_id TEXT NOT NULL,
                video_id TEXT NOT NULL,
                state_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, video_id)
            )
        """)
        conn.commit()


def get_mixer_state(user_id, video_id):
    """Return the saved state dict (with 'savedAt' in ms) or None."""
    with _conn() as conn:
        row = conn.execute(
            "SELECT state_json, updated_at FROM mixer_states WHERE user_id = ? AND video_id = ?",
            (str(user_id), str(video_id)),
        ).fetchone()
    if not row:
        return None
    try:
        state = json.loads(row["state_json"])
    except (TypeError, ValueError):
        return None
    if not isinstance(state, dict):
        return None
    state.setdefault("savedAt", row["updated_at"])
    return state


def save_mixer_state(user_id, video_id, state):
    """Store the state dict; returns False when it is not a dict or too large."""
    if not isinstance(state, dict):
        return False
    payload = json.dumps(state, separators=(",", ":"))
    if len(payload) > MAX_STATE_BYTES:
        return False
    saved_at = state.get("savedAt")
    updated_at = int(saved_at) if isinstance(saved_at, (int, float)) else int(time.time() * 1000)
    with _conn() as conn:
        conn.execute(
            """INSERT INTO mixer_states (user_id, video_id, state_json, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(user_id, video_id)
               DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at""",
            (str(user_id), str(video_id), payload, updated_at),
        )
        conn.commit()
    return True
