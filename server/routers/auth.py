from fastapi import APIRouter

from ..auth import create_token
from ..models import TokenOut, TokenRequest

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/token", response_model=TokenOut)
async def issue_token(body: TokenRequest) -> TokenOut:
    return TokenOut(token=create_token(body.client_id), client_id=body.client_id)
