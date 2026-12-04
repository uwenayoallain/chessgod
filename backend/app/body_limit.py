"""Refuse request bodies past a size before anything parses them.

The site is public, and pydantic's `max_length` only applies once the whole
JSON body has been read into memory, so a large enough POST could push the
backend past its container's memory cap. The largest real body is a 4MB PGN
import, so that route's limit sits a little above it. Every other route takes
far less (an evaluation upload of 100 positions is a few hundred KB), and
parsing a 6MB JSON body holds the event loop for most of a second, so the rest
get 1MB.

A body sent without a Content-Length is counted as it streams. FastAPI turns
any error raised while it reads the body into its own 400, so the overflow is
remembered and that response is replaced with the 413 on its way out.
"""

from __future__ import annotations

from typing import Final

from starlette.types import ASGIApp, Message, Receive, Scope, Send

MAX_BODY_BYTES: Final = 1024 * 1024
# Paths that carry a whole PGN.
LARGE_BODY_BYTES: Final = 6 * 1024 * 1024
LARGE_BODY_PATHS: Final = frozenset({"/api/study/courses/import"})


class BodyTooLarge(Exception):
    pass


class BodyLimitMiddleware:
    def __init__(
        self,
        app: ASGIApp,
        max_bytes: int = MAX_BODY_BYTES,
        large_bytes: int = LARGE_BODY_BYTES,
        large_paths: frozenset[str] = LARGE_BODY_PATHS,
    ) -> None:
        self.app = app
        self.max_bytes = max_bytes
        self.large_bytes = large_bytes
        self.large_paths = large_paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = self.large_bytes if scope.get("path") in self.large_paths else self.max_bytes
        for name, value in scope.get("headers", ()):
            if name == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    declared = 0
                if declared > limit:
                    await _too_large(send)
                    return
        seen = 0
        overflow = False
        started = False

        async def limited_receive() -> Message:
            nonlocal seen, overflow
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > limit:
                    overflow = True
                    raise BodyTooLarge
            return message

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if overflow:
                # Whatever the app made of the failed read, the answer is 413.
                if not started:
                    started = True
                    await _too_large(send)
                return
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except BodyTooLarge:
            if not started:
                await _too_large(send)


async def _too_large(send: Send) -> None:
    body = b'{"detail":"Request body too large."}'
    await send({
        "type": "http.response.start",
        "status": 413,
        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
    })
    await send({"type": "http.response.body", "body": body})
