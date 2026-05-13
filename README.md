# Whiteboard AI

A collaborative drawing tool for humans and AI agents. Draw with a browser UI, interact via REST/WebSocket, or describe what to draw in plain English from the command line.

---

## Quick Start

```bash
# 1. Install dependencies
pip install -r requirements.txt

# 2. Start the server
uvicorn server.main:app --reload

# 3. Open the browser UI
open http://localhost:8000
```

For the AI drawing CLI, also set your Anthropic key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
python -m cli.draw "draw a red house with a blue door"
```

---

## Project Structure

```
whiteboard_ai/
├── server/                  # FastAPI backend
│   ├── main.py              # App entry point, static file serving
│   ├── config.py            # Env-var settings
│   ├── database.py          # SQLite schema & FastAPI dependency
│   ├── auth.py              # JWT issue / verify
│   ├── models.py            # Pydantic request / response models
│   ├── pubsub.py            # In-memory pub/sub for WebSocket broadcast
│   ├── locks.py             # Per-whiteboard asyncio.Lock for seq writes
│   ├── errors.py            # Typed HTTP error helpers
│   ├── db_helpers.py        # Shared whiteboard fetch + visibility check
│   └── routers/
│       ├── auth.py          # POST /auth/token
│       ├── whiteboards.py   # CRUD: create, list, get, patch, delete
│       ├── events.py        # GET/POST events + GET snapshot
│       └── ws.py            # WebSocket (replay, broadcast, ping/pong)
├── frontend/                # Browser UI (vanilla HTML/CSS/JS)
│   ├── index.html
│   ├── style.css
│   └── app.js
├── cli/                     # AI drawing CLI
│   └── draw.py
├── SPEC.md                  # Full technical specification
├── requirements.txt
└── .env.example
```

---

## Configuration

Copy `.env.example` to `.env` and adjust as needed:

```
SECRET_KEY=change-me-to-a-random-secret
DATABASE_PATH=whiteboard.db
```

| Env var            | Default               | Description                        |
|--------------------|-----------------------|------------------------------------|
| `SECRET_KEY`       | dev secret            | JWT signing key — change in prod   |
| `DATABASE_PATH`    | `whiteboard.db`       | SQLite file path                   |
| `WB_URL`           | `http://localhost:8000` | Server URL (CLI / browser)       |
| `WB_CLIENT_ID`     | `draw-cli`            | Client ID for CLI-issued tokens    |
| `WB_MODEL`         | `claude-opus-4-7`     | Claude model used by the CLI       |
| `ANTHROPIC_API_KEY`| —                     | Required for the drawing CLI       |

---

## Browser UI

Open `http://localhost:8000` after starting the server.

### Tools

| Key | Tool       |
|-----|------------|
| `P` | Pen        |
| `M` | Marker (semi-transparent) |
| `E` | Eraser     |
| `R` | Rectangle  |
| `O` | Ellipse    |
| `L` | Line       |
| `A` | Arrow      |
| `T` | Text       |
| `H` / `Space+drag` | Pan |
| `S` | Select     |

### Other shortcuts

| Shortcut | Action |
|----------|--------|
| Scroll wheel | Zoom in / out |
| `Ctrl+Z` | Undo last element |
| `Ctrl+0` | Fit all to screen |
| `Ctrl+` `+` / `-` | Zoom |

### Board management

Click **New** to create a board or **Open** to load one by ID or slug. The URL hash updates to `/#<slug>` so you can share or bookmark the board directly.

---

## AI Drawing CLI

The CLI sends plain-English prompts to Claude, which generates Python code that calls the whiteboard API. The generated code is executed locally.

### Single-shot

```bash
# Creates a new board automatically
python -m cli.draw "draw a sunset over the ocean with a sailboat"

# Use an existing board
python -m cli.draw --board my-board "add a lighthouse on the right"

# Show the generated code before running it
python -m cli.draw --verbose "draw a star"
```

### Interactive REPL

```bash
python -m cli.draw --board my-board
draw> draw a mountain range with snow
draw> add a pine forest in the foreground
draw> put a small cabin near the trees
draw> :verbose          # toggle code display
draw> :clear            # wipe the board
draw> :snapshot         # show current element list
draw> :url              # print the board URL
draw> :quit
```

### Options

```
--board  -b   Board ID or slug (creates a new board if omitted)
--url    -u   Server URL (default: $WB_URL or http://localhost:8000)
--model  -m   Claude model (default: $WB_MODEL or claude-opus-4-7)
--verbose -v  Print generated code before executing
```

### How it works

1. Fetches the current board snapshot so Claude knows what's already drawn.
2. Sends the request to `claude-opus-4-7` with adaptive thinking and a cached system prompt describing the full drawing API.
3. Streams the response; shows "Thinking…" during reasoning, then receives the generated Python code.
4. `exec()`s the code in a namespace with `requests`, `math`, `uuid`, `json`, `random`, and `colorsys` pre-imported plus `API`, `BOARD_ID`, `TOKEN`, and `HEADERS` pre-defined.
5. The code posts events to the server. Because it uses the same API as the browser, the UI updates in real time via WebSocket.

---

## REST API

Base URL: `http://localhost:8000/api/v1`

All requests (except token issuance) require:
```
Authorization: Bearer <token>
```

### Auth

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/auth/token` | Issue a JWT for a `client_id` |

```bash
curl -X POST http://localhost:8000/api/v1/auth/token \
  -H 'Content-Type: application/json' \
  -d '{"client_id": "my-agent"}'
```

### Whiteboards

| Method   | Path                      | Description              |
|----------|---------------------------|--------------------------|
| `POST`   | `/whiteboards`            | Create a whiteboard      |
| `GET`    | `/whiteboards`            | List accessible boards   |
| `GET`    | `/whiteboards/:id`        | Get board (ID or slug)   |
| `PATCH`  | `/whiteboards/:id`        | Update title / visibility|
| `DELETE` | `/whiteboards/:id`        | Soft-delete a board      |

### Events & Snapshot

| Method | Path                            | Description                           |
|--------|---------------------------------|---------------------------------------|
| `GET`  | `/whiteboards/:id/snapshot`     | Current canvas state (all elements)   |
| `GET`  | `/whiteboards/:id/events`       | Event log with filtering              |
| `POST` | `/whiteboards/:id/events`       | Append events (draw / modify canvas)  |

**Event log query params:**

| Param        | Description                                      |
|--------------|--------------------------------------------------|
| `since_seq`  | Return events with `seq > N` (AI agent polling)  |
| `since`      | Return events with `ts >= ISO timestamp`         |
| `until_seq`  | Upper bound (inclusive)                          |
| `until`      | Upper bound timestamp                            |
| `types`      | Comma-separated event type filter                |
| `client_id`  | Filter by author                                 |
| `limit`      | Max results (default 100, max 1000)              |
| `cursor`     | Opaque pagination cursor from previous response  |

### WebSocket

```
WS /whiteboards/:id/ws?token=<jwt>
```

**Handshake** (client → server after connect):
```json
{ "type": "subscribe", "since_seq": 42 }
```
Server replays missed events, then streams live.

**Incoming messages (server → client):**
```json
{ "type": "event",        "event": { "seq":1, "type":"element.create", ... } }
{ "type": "cursor.move",  "client_id":"...", "x": 120.5, "y": 88.3 }
{ "type": "ping" }
```

**Outgoing messages (client → server):**
```json
{ "type": "pong" }
{ "type": "events", "events": [ { "type": "element.create", "payload": {...} } ] }
{ "type": "cursor.move", "x": 120.5, "y": 88.3 }
```

---

## Element Schemas

### Stroke (freehand path)
```json
{
  "element_id": "el-abc123",
  "type": "stroke",
  "z_index": 1,
  "data": {
    "points":  [[0,0],[10,10],[20,5]],
    "color":   "#e03131",
    "width":   3,
    "opacity": 1.0,
    "tool":    "pen"
  }
}
```

### Shape
```json
{
  "element_id": "el-def456",
  "type": "shape",
  "z_index": 2,
  "data": {
    "kind":  "rect",
    "x": 100, "y": 100, "w": 200, "h": 120,
    "color": "#1971c2",
    "style": { "stroke": "#1971c2", "fill": "transparent", "width": 2 }
  }
}
```

Supported `kind` values: `rect`, `ellipse`, `line`, `arrow`.

### Text
```json
{
  "element_id": "el-ghi789",
  "type": "text",
  "z_index": 3,
  "data": {
    "x": 50, "y": 50,
    "content": "Hello World",
    "size":  18,
    "color": "#1e1e1e",
    "font":  "sans-serif",
    "bold":  false,
    "italic": false
  }
}
```

---

## AI Agent Workflow

Any HTTP client can act as an AI agent:

```python
import requests

BASE  = "http://localhost:8000/api/v1"
TOKEN = requests.post(f"{BASE}/auth/token", json={"client_id": "my-agent"}).json()["token"]
HDR   = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}

# 1. Create or load a board
wb = requests.post(f"{BASE}/whiteboards",
                   headers=HDR, json={"title":"Agent Board","visibility":"link-shared"}).json()
board_id = wb["id"]

# 2. Read current state
snap = requests.get(f"{BASE}/whiteboards/{board_id}/snapshot", headers=HDR).json()
last_seq = snap["seq"]

# 3. Draw
requests.post(f"{BASE}/whiteboards/{board_id}/events", headers=HDR, json={"events": [
    {
        "type": "element.create",
        "payload": {
            "element_id": "my-circle",
            "type": "shape",
            "z_index": 1,
            "data": {"kind":"ellipse","x":350,"y":250,"w":100,"h":100,
                     "color":"#2f9e44","style":{"stroke":"#2f9e44","fill":"#b2f2bb","width":2}}
        }
    }
]})

# 4. Poll for changes since last known seq
changes = requests.get(f"{BASE}/whiteboards/{board_id}/events",
                       headers=HDR, params={"since_seq": last_seq}).json()
```

---

## Event Types

| Type                | Description                                       | Persisted |
|---------------------|---------------------------------------------------|-----------|
| `element.create`    | Add a new element                                 | Yes       |
| `element.update`    | Partial patch of an existing element              | Yes       |
| `element.delete`    | Soft-delete one or more elements                  | Yes       |
| `element.move`      | Translate elements by `dx`, `dy`                  | Yes       |
| `element.reorder`   | Change `z_index` of elements                      | Yes       |
| `canvas.pan`        | Viewport hint (not included in snapshot)          | Yes       |
| `canvas.resize`     | Viewport size hint (not included in snapshot)     | Yes       |
| `whiteboard.update` | Metadata change (title, visibility)               | Yes       |
| `cursor.move`       | Real-time cursor broadcast — WebSocket only       | No        |

---

## Tech Stack

| Layer    | Technology                        |
|----------|-----------------------------------|
| Server   | Python 3.10+, FastAPI, uvicorn    |
| Storage  | SQLite (WAL mode) via aiosqlite   |
| Auth     | JWT (PyJWT, HS256)                |
| Frontend | Vanilla HTML / CSS / JS (no build step) |
| AI CLI   | Anthropic Python SDK, claude-opus-4-7 |
