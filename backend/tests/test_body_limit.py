import httpx
import pytest
from fastapi import FastAPI, Request

from app.body_limit import BodyLimitMiddleware


def _app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(BodyLimitMiddleware, max_bytes=100)

    @app.post("/echo")
    async def echo(request: Request) -> dict:
        return {"size": len(await request.body())}

    return app


@pytest.mark.asyncio
async def test_a_body_over_the_limit_is_refused_before_it_is_read():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=_app()), base_url="http://t") as client:
        ok = await client.post("/echo", content=b"x" * 100)
        assert ok.status_code == 200 and ok.json() == {"size": 100}
        big = await client.post("/echo", content=b"x" * 101)
        assert big.status_code == 413


@pytest.mark.asyncio
async def test_a_streamed_body_without_a_length_is_counted():
    async def chunks():
        for _ in range(5):
            yield b"x" * 40

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=_app()), base_url="http://t") as client:
        response = await client.post("/echo", content=chunks())
        assert response.status_code == 413
