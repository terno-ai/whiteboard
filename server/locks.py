import asyncio
from collections import defaultdict

_write_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)


def get_write_lock(whiteboard_id: str) -> asyncio.Lock:
    return _write_locks[whiteboard_id]
