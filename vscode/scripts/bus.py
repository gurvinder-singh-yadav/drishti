#!/usr/bin/env python3
"""Minimal agent-bus client for the Drishti extension.

Speaks the same SQLite schema as ~/mcp-agent-bus/server.py, so Claude Code sessions using the
agent-bus MCP tools (wait_for_message, read_messages, reply, ...) see these messages and their
replies come back here. Reads ONE JSON request on stdin, prints ONE JSON response.

  {"op": "ask",   "db": ..., "channel": ..., "from": ..., "body": ...}  -> {"id", "request_id"}
  {"op": "send",  "db": ..., "channel": ..., "from": ..., "body": ...}  -> {"id"}
  {"op": "reply", "db": ..., "request_id": ..., "from": ..., "body": ...} -> {"id"}
  {"op": "poll",  "db": ..., "channel": ..., "agent": ..., "since": N}   -> {"messages": [...], "last_id"}
  {"op": "last_id", "db": ..., "channel": ...}                          -> {"last_id"}
  {"op": "readers", "db": ..., "channel": ...}                          -> {"readers": [{agent, last_id, seen_at}]}
"""
import json
import sqlite3
import sys
import uuid


def db(path):
    conn = sqlite3.connect(path, timeout=10)
    conn.execute("""CREATE TABLE IF NOT EXISTS msg(
        id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, from_agent TEXT NOT NULL,
        body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'msg', request_id TEXT, ts TEXT DEFAULT CURRENT_TIMESTAMP)""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_channel_id ON msg(channel, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_request ON msg(request_id, kind)")
    conn.execute("""CREATE TABLE IF NOT EXISTS cursor(
        agent TEXT NOT NULL, channel TEXT NOT NULL, last_id INTEGER NOT NULL DEFAULT 0,
        seen_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (agent, channel))""")
    return conn


def main():
    req = json.load(sys.stdin)
    op = req["op"]
    with db(req["db"]) as conn:
        if op in ("ask", "send"):
            rid = uuid.uuid4().hex if op == "ask" else None
            cur = conn.execute("INSERT INTO msg(channel, from_agent, body, kind, request_id) VALUES(?, ?, ?, ?, ?)",
                               (req["channel"], req["from"], req["body"], "ask" if op == "ask" else "msg", rid))
            out = {"id": cur.lastrowid, "request_id": rid}
        elif op == "reply":
            row = conn.execute("SELECT channel FROM msg WHERE request_id = ? AND kind = 'ask' LIMIT 1", (req["request_id"],)).fetchone()
            cur = conn.execute("INSERT INTO msg(channel, from_agent, body, kind, request_id) VALUES(?, ?, ?, 'reply', ?)",
                               (row[0] if row else "unknown", req["from"], req["body"], req["request_id"]))
            out = {"id": cur.lastrowid}
        elif op == "poll":
            rows = conn.execute("SELECT id, from_agent, body, kind, request_id, ts FROM msg "
                                "WHERE channel = ? AND id > ? AND from_agent != ? ORDER BY id",
                                (req["channel"], int(req.get("since", 0)), req["agent"])).fetchall()
            if rows:
                conn.execute("INSERT INTO cursor(agent, channel, last_id, seen_at) VALUES(?, ?, ?, CURRENT_TIMESTAMP) "
                             "ON CONFLICT(agent, channel) DO UPDATE SET last_id = MAX(last_id, excluded.last_id), seen_at = CURRENT_TIMESTAMP",
                             (req["agent"], req["channel"], rows[-1][0]))
            last = conn.execute("SELECT COALESCE(MAX(id), 0) FROM msg WHERE channel = ?", (req["channel"],)).fetchone()[0]
            out = {"messages": [{"id": r[0], "from": r[1], "body": r[2], "kind": r[3], "request_id": r[4], "ts": r[5]} for r in rows],
                   "last_id": last}
        elif op == "last_id":
            out = {"last_id": conn.execute("SELECT COALESCE(MAX(id), 0) FROM msg WHERE channel = ?", (req["channel"],)).fetchone()[0]}
        elif op == "readers":
            rows = conn.execute("SELECT agent, last_id, seen_at FROM cursor WHERE channel = ? ORDER BY seen_at DESC", (req["channel"],)).fetchall()
            out = {"readers": [{"agent": a, "last_id": l, "seen_at": s} for a, l, s in rows]}
        else:
            raise SystemExit(f"unknown op {op}")
    print(json.dumps(out))


if __name__ == "__main__":
    main()
