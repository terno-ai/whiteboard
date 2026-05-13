from datetime import datetime, timezone
from typing import Optional

import jwt
from fastapi import HTTPException, Query, Security, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .config import ALGORITHM, SECRET_KEY

_bearer = HTTPBearer(auto_error=False)


def create_token(client_id: str) -> str:
    return jwt.encode(
        {"sub": client_id, "iat": datetime.now(timezone.utc).timestamp()},
        SECRET_KEY,
        algorithm=ALGORITHM,
    )


def _decode(token: str) -> dict:
    try:
        return jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except jwt.InvalidTokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "UNAUTHORIZED", "message": f"Invalid token: {exc}", "details": {}},
        )


async def get_current_client(
    credentials: Optional[HTTPAuthorizationCredentials] = Security(_bearer),
) -> str:
    if not credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "UNAUTHORIZED", "message": "Bearer token required.", "details": {}},
        )
    return _decode(credentials.credentials)["sub"]


async def get_client_from_query(token: Optional[str] = Query(default=None)) -> str:
    """Auth via ?token= query param (used for WebSocket upgrades)."""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "UNAUTHORIZED", "message": "token query param required.", "details": {}},
        )
    return _decode(token)["sub"]
