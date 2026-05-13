import json
from typing import Any

import aiosqlite

from .errors import not_found


def row_to_wb(row: aiosqlite.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "slug": row["slug"],
        "title": row["title"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "owner_id": row["owner_id"],
        "visibility": row["visibility"],
        "metadata": json.loads(row["metadata"]),
    }


async def get_whiteboard(
    id_or_slug: str,
    db: aiosqlite.Connection,
    client_id: str,
) -> dict[str, Any]:
    """Fetch whiteboard by ID (wb_…) or slug, enforcing visibility."""
    if id_or_slug.startswith("wb_"):
        q = "SELECT * FROM whiteboards WHERE id = ? AND deleted_at IS NULL"
    else:
        q = "SELECT * FROM whiteboards WHERE slug = ? AND deleted_at IS NULL"

    async with db.execute(q, (id_or_slug,)) as cur:
        row = await cur.fetchone()

    if not row:
        raise not_found("Whiteboard")

    wb = row_to_wb(row)
    if wb["visibility"] == "private" and wb["owner_id"] != client_id:
        raise not_found("Whiteboard")  # don't reveal private board existence

    return wb
