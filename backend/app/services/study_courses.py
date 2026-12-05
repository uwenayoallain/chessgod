"""Import annotated course material and train it with shared move progress."""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from hashlib import sha256
from io import StringIO

import chess
import chess.pgn
import httpx
from fastapi import HTTPException
from sqlalchemy import and_, case, delete, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer
from starlette.concurrency import run_in_threadpool

from app.models.study_course import StudyChapter, StudyCourse
from app.models.training import LineMoveProgress, TrainingEvent
from app.services import training
from app.services.training import LEVEL_INTERVALS, MASTERED_LEVEL, MAX_MOVE_LEVEL, _LINE_REVIEW_RECEIPT
from app.utils.fen import normalize_fen

MAX_CHAPTERS = 50
MAX_LINES = 40
MAX_PLIES = 60
MAX_PGN_BYTES = 4 * 1024 * 1024
_STUDY_ID = re.compile(r"[A-Za-z0-9]{8}")
_STUDY_URL = re.compile(r"https://lichess\.org/study/([A-Za-z0-9]{8})(?:/[A-Za-z0-9]{8})?")
_LINE_ID = re.compile(r"ch([1-9][0-9]?)-l[1-9][0-9]?")
_ANNOTATION = re.compile(r"\[%(cal|csl|clk|eval)(?:\s+([^\]]*))?\]")
_SQUARE = r"[a-h][1-8]"
_ARROW = re.compile(rf"([GRBY])({_SQUARE})({_SQUARE})")
_HIGHLIGHT = re.compile(rf"([GRBY])({_SQUARE})")
_COLORS = {"G": "green", "R": "red", "B": "blue", "Y": "yellow"}


class _CourseGameBuilder(chess.pgn.GameBuilder):
    def handle_error(self, error: Exception) -> None:
        self.game.errors.append(error)

    def visit_move(self, board: chess.Board, move: chess.Move) -> None:
        if not move:
            self.handle_error(ValueError("Null moves cannot be trained."))
        super().visit_move(board, move)


def _annotations(note: str) -> dict:
    arrows = []
    highlights = []
    for tag, entries in _ANNOTATION.findall(note):
        if tag == "cal":
            for entry in entries.split(","):
                if match := _ARROW.fullmatch(entry.strip()):
                    color, start, end = match.groups()
                    arrows.append({"from": start, "to": end, "color": _COLORS[color]})
        elif tag == "csl":
            for entry in entries.split(","):
                if match := _HIGHLIGHT.fullmatch(entry.strip()):
                    color, square = match.groups()
                    highlights.append({"square": square, "color": _COLORS[color]})
    prose = " ".join(_ANNOTATION.sub(" ", note).split())
    return {"comment": prose or None, "arrows": arrows, "highlights": highlights}


def _chapter_lines(game: chess.pgn.Game, board: chess.Board, position: int, color: str) -> list[dict]:
    start_fen = normalize_fen(board.fen())
    lines = []
    seen_paths = set()
    # Each stack entry follows a single PGN edge from the supplied board.
    # Reverse insertion keeps the main line and its nearest branches first.
    stack = [
        (node, board, [], "" if index else None)
        for index, node in reversed(list(enumerate(game.variations)))
    ]
    while stack and len(lines) < MAX_LINES:
        node, before, prefix, variation_title = stack.pop()
        move = node.move
        san = before.san(move)
        note = " ".join(filter(None, (game.comment if not prefix else "", node.starting_comment, node.comment)))
        steps = [
            *prefix,
            {
                "ply": len(prefix) + 1,
                "fen": normalize_fen(before.fen()),
                "san": san,
                "uci": move.uci(),
                "side": "you" if before.turn == (color == "white") else "opponent",
                **_annotations(note),
            },
        ]
        if variation_title == "":
            variation_title = f"{before.fullmove_number}{'.' if before.turn else '...'}{san}"
        if node.variations and len(steps) < MAX_PLIES:
            after = before.copy(stack=False)
            after.push(move)
            for index in range(len(node.variations) - 1, -1, -1):
                title = "" if index else variation_title
                stack.append((node.variations[index], after, steps, title))
            continue

        path = tuple(step["uci"] for step in steps)
        if path in seen_paths:
            continue
        seen_paths.add(path)
        lines.append({
            "id": f"ch{position}-l{len(lines) + 1}",
            "title": "Main line" if variation_title is None else f"Variation: {variation_title}",
            "start_fen": start_fen,
            "moves": steps,
        })
    return lines


def _chapter_title(game: chess.pgn.Game, position: int) -> tuple[str, str | None]:
    headers = game.headers
    event = headers.get("Event", "").strip()
    study_title = headers.get("StudyName", "").strip()
    chapter_title = headers.get("ChapterName", "").strip()
    if not chapter_title and ": " in event:
        event_study, event_chapter = event.split(": ", 1)
        if headers.get("Site", "").startswith("https://lichess.org/study/"):
            study_title = study_title or event_study
            chapter_title = event_chapter
    return chapter_title or (event if event != "?" else "") or f"Chapter {position}", study_title or None


def parse_pgn_chapters(pgn: str, color: str = "auto") -> list[dict]:
    """Read standard-chess PGN into a bounded set of lines with one course orientation."""
    if len(pgn.encode("utf-8")) > MAX_PGN_BYTES:
        raise HTTPException(status_code=400, detail="A course PGN must be at most 4 MiB.")
    if "\x00" in pgn:
        raise HTTPException(status_code=400, detail="The PGN contains an invalid null character.")

    pgn = pgn.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    stream = StringIO(pgn)
    chapters = []
    while len(chapters) < MAX_CHAPTERS:
        start = stream.tell()
        game = chess.pgn.read_game(stream, Visitor=_CourseGameBuilder)
        if game is None:
            break
        position = len(chapters) + 1
        if game.errors:
            raise HTTPException(status_code=400, detail=f"Invalid PGN moves or headers in chapter {position}.")
        if not game.variations:
            continue

        board = game.board()
        if type(board) is not chess.Board or board.chess960 or not board.is_valid():
            raise HTTPException(
                status_code=400,
                detail=f"Chapter {position} must begin from a valid standard chess position.",
            )
        if color == "auto":
            color = "black" if game.headers.get("Orientation", "").strip().lower() == "black" else "white"

        title, study_title = _chapter_title(game, position)
        chapters.append({
            "position": position,
            "title": title,
            "study_title": study_title,
            "color": color,
            "start_fen": normalize_fen(board.fen()),
            "pgn": pgn[start:stream.tell()].strip(),
            "lines": _chapter_lines(game, board, position, color),
        })
    return chapters


def lichess_study_id(value: str) -> str:
    value = value.strip()
    if _STUDY_ID.fullmatch(value):
        return value
    if match := _STUDY_URL.fullmatch(value):
        return match[1]
    raise HTTPException(status_code=400, detail="Enter a Lichess study URL or an 8-character study ID.")


async def fetch_lichess_study_pgn(lichess_url: str) -> str:
    study_id = lichess_study_id(lichess_url)
    url = f"https://lichess.org/api/study/{study_id}.pgn"
    params = {"comments": "true", "variations": "true", "clocks": "false", "orientation": "true"}
    try:
        async with httpx.AsyncClient(
            timeout=20.0, headers={"User-Agent": "ChessGod/1.0"}, follow_redirects=False,
        ) as client:
            async with client.stream("GET", url, params=params) as response:
                if response.status_code in (403, 404):
                    raise HTTPException(status_code=404, detail="This Lichess study is private or could not be found.")
                if response.status_code == 429:
                    raise HTTPException(status_code=502, detail="Lichess is rate limiting study exports. Try again shortly.")
                response.raise_for_status()
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(body) + len(chunk) > MAX_PGN_BYTES:
                        raise HTTPException(status_code=502, detail="The Lichess study export exceeds 4 MiB.")
                    body.extend(chunk)
                return body.decode(response.encoding or "utf-8", errors="replace")
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not download the PGN from Lichess.") from error


def _utc(value: datetime) -> datetime:
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def _player_moves(lines: Iterable[dict]) -> Iterator[dict]:
    return (move for line in lines for move in line["moves"] if move["side"] == "you")


async def _load_progress(
    session: AsyncSession,
    username: str,
    color: str,
    lines: Iterable[dict],
) -> dict[tuple[str, str], LineMoveProgress]:
    wanted = {(move["fen"], move["uci"]) for move in _player_moves(lines)}
    fens = sorted({fen for fen, _ in wanted})
    progress: dict[tuple[str, str], LineMoveProgress] = {}
    for offset in range(0, len(fens), 500):
        rows = await session.scalars(
            select(LineMoveProgress)
            .where(
                LineMoveProgress.username == username,
                LineMoveProgress.color == color,
                LineMoveProgress.fen.in_(fens[offset:offset + 500]),
            )
            .execution_options(populate_existing=True)
        )
        progress.update({
            (row.fen, row.move_uci): row for row in rows if (row.fen, row.move_uci) in wanted
        })
    return progress


def _line_progress(
    line: dict, progress: dict[tuple[str, str], LineMoveProgress], now: datetime, *,
    include_moves: bool = True,
) -> dict:
    moves = []
    levels = []
    due_moves = 0
    for move in line["moves"]:
        if move["side"] == "opponent":
            if include_moves:
                moves.append(move)
            continue
        row = progress.get((move["fen"], move["uci"]))
        level = row.level if row else 0
        due_at = _utc(row.due_at) if row else None
        due = level > 0 and due_at is not None and due_at <= now
        levels.append(level)
        due_moves += int(due)
        if include_moves:
            moves.append({
                **move, "level": level, "due": due, "seen": row is not None,
                "next_review_at": due_at.isoformat() if due_at else None,
            })

    known = sum(level > 0 for level in levels)
    if not levels or known < len(levels):
        status = "new"
    elif due_moves:
        status = "due"
    elif min(levels) >= MASTERED_LEVEL:
        status = "mastered"
    else:
        status = "learning"
    result = {"your_moves": len(levels), "known_moves": known, "due_moves": due_moves, "status": status}
    if include_moves:
        return {**line, **result, "moves": moves}
    return result


def _course_data(
    course: StudyCourse,
    chapters: list[StudyChapter],
    progress: dict[tuple[str, str], LineMoveProgress],
    now: datetime,
    *,
    detail: bool = False,
) -> dict:
    summary = {
        "id": course.id,
        "title": course.title,
        "color": course.color,
        "source_type": course.source_type,
        "source_ref": course.source_ref,
        "description": course.description,
        "created_at": _utc(course.created_at).isoformat(),
        "updated_at": _utc(course.updated_at).isoformat(),
        "chapter_count": len(chapters),
        "line_count": 0,
        "your_moves": 0,
        "known_moves": 0,
        "due_moves": 0,
    }
    chapter_details = []
    for chapter in chapters:
        lines = [_line_progress(line, progress, now, include_moves=detail) for line in chapter.lines_json]
        summary["line_count"] += len(lines)
        for field in ("your_moves", "known_moves", "due_moves"):
            summary[field] += sum(line[field] for line in lines)
        if detail:
            chapter_details.append({
                "id": chapter.id, "position": chapter.position, "title": chapter.title,
                "start_fen": chapter.start_fen, "lines": lines,
            })
    if detail:
        summary["chapters"] = chapter_details
    return summary


async def _owned_course(
    session: AsyncSession, username: str, course_id: int, *, lock: bool = False,
) -> StudyCourse:
    query = select(StudyCourse).where(StudyCourse.id == course_id, StudyCourse.username == username)
    course = await session.scalar(query.with_for_update() if lock else query)
    if course is None:
        raise HTTPException(status_code=404, detail="Study course not found.")
    return course


async def _course_chapters(session: AsyncSession, course_id: int) -> list[StudyChapter]:
    rows = await session.scalars(
        select(StudyChapter)
        .options(defer(StudyChapter.pgn))
        .where(StudyChapter.course_id == course_id)
        .order_by(StudyChapter.position)
    )
    return list(rows)


async def list_courses(session: AsyncSession, username: str) -> dict:
    rows = await session.execute(
        select(StudyCourse, StudyChapter)
        .options(defer(StudyChapter.pgn))
        .outerjoin(StudyChapter)
        .where(StudyCourse.username == username)
        .order_by(StudyCourse.created_at.desc(), StudyCourse.id.desc(), StudyChapter.position)
    )
    courses = {}
    for course, chapter in rows:
        chapters = courses.setdefault(course, [])
        if chapter is not None:
            chapters.append(chapter)
    progress = {}
    for color in {course.color for course in courses}:
        lines = (
            line for course, chapters in courses.items() if course.color == color
            for chapter in chapters for line in chapter.lines_json
        )
        progress[color] = await _load_progress(session, username, color, lines)
    now = datetime.now(UTC)
    return {
        "courses": [
            _course_data(course, chapters, progress[course.color], now)
            for course, chapters in courses.items()
        ],
        "presets": [
            {key: value for key, value in preset.items() if key != "pgn"}
            for preset in BUILTIN_COURSE_PRESETS.values()
        ],
    }


async def get_course(session: AsyncSession, username: str, course_id: int) -> dict:
    course = await _owned_course(session, username, course_id)
    chapters = await _course_chapters(session, course_id)
    progress = await _load_progress(
        session, username, course.color, (line for chapter in chapters for line in chapter.lines_json),
    )
    return _course_data(course, chapters, progress, datetime.now(UTC), detail=True)


async def import_course(
    session: AsyncSession, *, username: str, title: str | None, color: str,
    lichess_url: str | None, pgn: str | None, preset_id: str | None,
) -> dict:
    source_type, source_ref, description = "pgn", None, None
    if preset_id is not None:
        preset = BUILTIN_COURSE_PRESETS.get(preset_id)
        if preset is None:
            raise HTTPException(status_code=404, detail="Study course preset not found.")
        title = title or preset["title"]
        color, pgn, description = preset["color"], preset["pgn"], preset["description"]
        source_type, source_ref = "builtin", preset_id
    elif lichess_url is not None:
        study_id = lichess_study_id(lichess_url)
        source_type, source_ref = "lichess", f"https://lichess.org/study/{study_id}"
        pgn = await fetch_lichess_study_pgn(study_id)

    chapters = await run_in_threadpool(parse_pgn_chapters, pgn or "", color)
    if not chapters:
        raise HTTPException(status_code=400, detail="The PGN does not contain any playable moves.")
    first = chapters[0]
    course = StudyCourse(
        username=username, title=title or first["study_title"] or first["title"], color=first["color"],
        source_type=source_type, source_ref=source_ref, description=description,
    )
    session.add(course)
    await session.flush()
    stored_chapters = [
        StudyChapter(
            course_id=course.id, position=chapter["position"], title=chapter["title"],
            start_fen=chapter["start_fen"], pgn=chapter["pgn"], lines_json=chapter["lines"],
        )
        for chapter in chapters
    ]
    session.add_all(stored_chapters)
    await session.flush()
    progress = await _load_progress(
        session, username, course.color, (line for chapter in stored_chapters for line in chapter.lines_json),
    )
    result = _course_data(course, stored_chapters, progress, datetime.now(UTC), detail=True)
    await session.commit()
    return result


async def delete_course(session: AsyncSession, username: str, course_id: int) -> dict:
    course = await _owned_course(session, username, course_id, lock=True)
    # Explicit cleanup also works on SQLite connections without FK enforcement.
    await session.execute(delete(StudyChapter).where(StudyChapter.course_id == course_id))
    await session.delete(course)
    await session.commit()
    return {"deleted": True, "id": course_id}


def _grade_review(line: dict, moves: list[dict]) -> tuple[dict[tuple[str, str], bool], int]:
    remaining = Counter((move["fen"], move["uci"]) for move in _player_moves([line]))
    results = {}
    recalled = 0
    for move in moves:
        key = (normalize_fen(" ".join(move["fen"].split())), move["expected_uci"])
        if not remaining[key]:
            raise HTTPException(status_code=400, detail="A reviewed move does not match a player move in this line.")
        remaining[key] -= 1
        correct = move["played_uci"] == key[1] and not move["hinted"]
        recalled += int(correct)
        # A repeated position shares memory. A miss in any occurrence takes priority.
        results[key] = results.get(key, True) and correct
    return results, recalled


async def _upsert_progress(
    session: AsyncSession, course: StudyCourse, results: dict[tuple[str, str], bool], now: datetime,
) -> None:
    if not results:
        return

    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    progress = LineMoveProgress
    due = or_(progress.level < 1, progress.due_at <= now)
    higher_level = case((progress.level < MAX_MOVE_LEVEL, progress.level + 1), else_=MAX_MOVE_LEVEL)
    next_due = case(
        {level - 1: now + interval for level, interval in LEVEL_INTERVALS.items()},
        value=progress.level, else_=now + LEVEL_INTERVALS[MAX_MOVE_LEVEL],
    )
    first_due = now + LEVEL_INTERVALS[1]
    # A consistent lock order handles overlapping lines and courses safely on PostgreSQL.
    statement = insert(progress).values([
        {
            "username": course.username, "color": course.color, "fen": fen, "move_uci": uci,
            "level": 1, "due_at": first_due, "reviews": 1, "recalls": int(correct),
            "lapses": int(not correct), "last_reviewed_at": now,
        }
        for (fen, uci), correct in sorted(results.items())
    ])
    recalled = statement.excluded.recalls == 1
    climbs = and_(recalled, due)
    await session.execute(statement.on_conflict_do_update(
        index_elements=["username", "fen", "move_uci"],
        set_={
            "color": course.color,
            "level": case((climbs, higher_level), (recalled, progress.level), else_=1),
            "due_at": case((climbs, next_due), (recalled, progress.due_at), else_=first_due),
            "reviews": progress.reviews + 1,
            "recalls": progress.recalls + statement.excluded.recalls,
            "lapses": progress.lapses + statement.excluded.lapses,
            "last_reviewed_at": now,
        },
    ))


async def _claim_review(
    session: AsyncSession, username: str, request_id: str, fingerprint: str,
) -> tuple[TrainingEvent | None, dict | None]:
    key = f"study-course-review:{sha256(request_id.encode()).hexdigest()}"
    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    receipt = await session.scalar(
        insert(TrainingEvent)
        .values(username=username, kind=_LINE_REVIEW_RECEIPT, xp=0, request_id=key)
        .on_conflict_do_nothing(index_elements=["username", "request_id"])
        .returning(TrainingEvent)
    )
    if receipt is not None:
        return receipt, None
    detail = await session.scalar(select(TrainingEvent.detail).where(
        TrainingEvent.username == username, TrainingEvent.request_id == key,
        TrainingEvent.kind == _LINE_REVIEW_RECEIPT,
    ))
    if detail is None or detail["fingerprint"] != fingerprint:
        raise HTTPException(status_code=409, detail="This request ID belongs to a different review.")
    return None, detail["result"]


async def _due_before(
    session: AsyncSession, username: str, keys: Iterable[tuple[str, str]], now: datetime,
) -> dict[tuple[str, str], bool]:
    """Which of these moves were due before this pass, whatever course or colour last wrote them.

    Read as plain booleans before the upsert: the ORM rows are refreshed in
    place later in the request, which would turn them into the new state.
    """
    wanted = set(keys)
    fens = sorted({fen for fen, _ in wanted})
    progress: dict[tuple[str, str], LineMoveProgress] = {}
    for offset in range(0, len(fens), 500):
        rows = await session.scalars(
            select(LineMoveProgress)
            .where(LineMoveProgress.username == username, LineMoveProgress.fen.in_(fens[offset:offset + 500]))
            .execution_options(populate_existing=True)
        )
        progress.update({
            (row.fen, row.move_uci): row for row in rows if (row.fen, row.move_uci) in wanted
        })
    return {move: _was_due(progress.get(move), now) for move in wanted}


def _was_due(row: LineMoveProgress | None, now: datetime) -> bool:
    # The ladder's own rule (`_upsert_progress`): never learned, or its review time has come.
    return row is None or (row.level or 0) < 1 or _utc(row.due_at) <= now


def _reward_delta(before: dict, after: dict) -> dict:
    """What changed, in the shape `/api/training/repertoire/review` returns."""
    unlocked_before = {a["key"] for a in before["achievements"] if a["unlocked_at"]}
    return {
        "leveled_up": after["level"] > before["level"],
        "goal_just_met": after["goal_met_today"] and not before["goal_met_today"],
        "unlocked": [
            a for a in after["achievements"] if a["unlocked_at"] and a["key"] not in unlocked_before
        ],
    }


async def _award_review(
    session: AsyncSession,
    *,
    course: StudyCourse,
    line: dict,
    mode: str,
    results: dict[tuple[str, str], bool],
    reviewed: int,
    recalled: int,
    due_before: dict[tuple[str, str], bool],
    known_before: set[tuple[str, str]],
    key: str | None,
) -> int:
    """Pay a pass exactly as the repertoire trainer does (`training.record_line_review`).

    Practice pays per move: a due move recalled 3 XP, one recalled early 1, a
    miss (a hinted move included) 1; a clean pass with something due adds the
    perfect-line bonus. Learn pays nothing per move, since the move is shown,
    and pays `line_learned` once for a whole line played without a miss.
    """
    username = course.username
    player_moves = [(move["fen"], move["uci"]) for move in _player_moves([line])]
    # The trainer plays the leading moves the player already knows for them (a
    # chapter's lines share their opening moves), so a pass is complete when
    # every move it asked was right and every move it skipped was known.
    skipped_known = all(move in results or move in known_before for move in player_moves)
    complete = skipped_known and recalled == reviewed and reviewed > 0
    detail = {
        "source": "study_course", "course_id": course.id, "line_id": line["id"],
        "changes": 0, "traps": 0, "moves": len(player_moves),
    }
    xp = 0
    if mode == "practice":
        any_due = False
        for index, ((fen, uci), correct) in enumerate(sorted(results.items())):
            due = due_before[(fen, uci)]
            any_due = any_due or due
            if not correct:
                kind = "move_missed"
            else:
                kind = "move_recalled" if due else "move_early"
            xp += await training.award(
                session, username, kind,
                detail={"fen": fen, "uci": uci, "source": "study_course", "course_id": course.id},
                request_id=f"{key}:move:{index}" if key else None,
            )
        # A clean pass pays only when something in it was due: replaying a line
        # nothing in is due yet would otherwise farm XP.
        if complete and any_due:
            xp += await training.award(
                session, username, "line_perfect", detail=detail,
                request_id=f"{key}:perfect" if key else None,
            )
    elif complete:
        # Keep the existing digest so re-importing a course cannot award XP twice.
        fingerprint = sha256(json.dumps([course.color, player_moves]).encode()).hexdigest()
        xp += await training.award(
            session, username, "line_learned", detail=detail,
            request_id=f"study-learned:{fingerprint}",
        )
    return xp


async def record_course_review(
    session: AsyncSession, *, username: str, course_id: int, line_id: str,
    mode: str, moves: list[dict], request_id: str | None, now: datetime | None = None,
    tz: str | None = "UTC", daily_goal: int = training.DEFAULT_DAILY_GOAL,
) -> dict:
    course = await _owned_course(session, username, course_id, lock=True)
    match = _LINE_ID.fullmatch(line_id)
    if match is None:
        raise HTTPException(status_code=404, detail="Study course line not found.")
    lines = await session.scalar(
        select(StudyChapter.lines_json).where(
            StudyChapter.course_id == course_id, StudyChapter.position == int(match[1]),
        )
    )
    line = next((line for line in lines or [] if line["id"] == line_id), None)
    if line is None:
        raise HTTPException(status_code=404, detail="Study course line not found.")
    if not moves and any(_player_moves([line])):
        raise HTTPException(status_code=400, detail="Submit at least one player move to review the line.")
    results, recalled = _grade_review(line, moves)

    receipt = None
    key = None
    if request_id is not None:
        # Existing review receipts store a digest of the original JSON bytes.
        fingerprint = sha256(json.dumps([course_id, line_id, mode, moves], sort_keys=True).encode()).hexdigest()
        receipt, previous = await _claim_review(session, course.username, request_id, fingerprint)
        if previous is not None:
            await session.commit()
            return previous
        key = receipt.request_id

    now = now or datetime.now(UTC)
    # Profiles are read on the wall clock: events are stamped with it, so the
    # day, the goal and the streak belong to it even when `now` is supplied.
    profile_before = await training.profile(session, course.username, tz=tz, goal=daily_goal)
    due_before = await _due_before(session, course.username, results, now)
    known_before = {
        move for move, row in (
            await _load_progress(session, course.username, course.color, [line])
        ).items() if (row.level or 0) >= 1
    }
    await _upsert_progress(session, course, results, now)
    xp = await _award_review(
        session, course=course, line=line, mode=mode, results=results,
        reviewed=len(moves), recalled=recalled, due_before=due_before,
        known_before=known_before, key=key,
    )
    await training.settle_quests(session, course.username, tz=tz)
    profile_after = await training.profile(session, course.username, tz=tz, goal=daily_goal)
    progress = await _load_progress(session, course.username, course.color, [line])
    stats = _line_progress(line, progress, now, include_moves=False)
    result = {
        "line_id": line_id, "recalled": recalled, "missed": len(moves) - recalled, "total": len(moves),
        "known_moves": stats["known_moves"], "due_moves": stats["due_moves"], "status": stats["status"],
        "xp_gained": xp,
        "reward": {"xp_gained": xp, **_reward_delta(profile_before, profile_after), "profile": profile_after},
    }
    course.updated_at = now
    if receipt is not None:
        receipt.detail = {"fingerprint": fingerprint, "result": result}
    await session.commit()
    return result


BUILTIN_COURSE_PRESETS = {
    "scotch_kings_gambit_black": {
        "id": "scotch_kings_gambit_black",
        "title": "Anti-Scotch & Anti-King's Gambit Survival",
        "color": "black",
        "description": "Answer early central attacks with development, then learn the Italian bishop retreat and Polerio counterattack.",
        "chapter_count": 3,
        "tags": ["Scotch", "King's Gambit", "Italian"],
        "pgn": """
[Event "Scotch: Challenge the queen on d4"]
[Orientation "Black"]

1. e4 e5 2. Nf3 Nc6 3. d4
(3. Nc3 Nf6 {The Four Knights. Develop the last knight and hit e4, the same answer as against every quiet third move. [%cal Gg8f6,Gf6e4] [%csl Re4]}
 4. d4
 (4. d3 d5 {White is slow, so take the center at once. [%cal Gd7d5,Gd5e4] [%csl Re4]}
  5. exd5 Nxd5 {Recapture with the knight. It stands in the center and both your bishops are free. [%cal Gf6d5] [%csl Gd5]}
  6. Be2 Bb4 {Pin the c3 knight, the piece that challenges your knight on d5. [%cal Gf8b4,Gb4e1] [%csl Rc3]}
  7. Bd2 Nxc3 {Trade knights. Whichever way White takes back, the c-pawns end up doubled. [%cal Gd5c3] [%csl Rc3]}
  8. Bxc3 Bxc3+ {Take back at once. Your own bishop was attacked, and after bxc3 White's pawns are doubled. [%cal Gb4c3] [%csl Rc3]}
  9. bxc3 O-O {Castle. The doubled c-pawns are a long-term target, and your position is easy to play. [%cal Ge8g8] [%csl Gg8,Rc3]}
  10. O-O Qd6 {Develop the queen. It guards e5 and frees d8 for a rook, which will press on d3. [%cal Gd8d6,Gd6e5,Gf8d8] [%csl Ge5,Rd3]})
 4... exd4 {Take. The knight that recaptures can be traded off, which loosens White's center. [%cal Ge5d4] [%csl Rd4]}
 5. Nxd4 Bb4 {Pin the c3 knight. It is the only defender of e4, so your f6 knight now threatens to take there. [%cal Gf8b4,Gf6e4] [%csl Re4]}
 6. Nxc6 bxc6 {Take toward the center. The b-file opens for your rook and the c6 pawn supports ...d5. [%cal Gb7c6,Gc6d5] [%csl Gd5]}
 7. Bd3 d5 {Strike now. With the c3 knight pinned, White cannot keep up the pressure on d5. [%cal Gd7d5,Gd5e4] [%csl Re4]}
 8. exd5 cxd5 {Take with the pawn. Your d5 pawn is the only central pawn left, and both bishops have open lines. [%cal Gc6d5] [%csl Gd5]}
 9. O-O O-O {Castle. Your king is safe and the b-file belongs to your rook. [%cal Ge8g8,Ga8b8] [%csl Gg8]}
 10. Bg5 c6 {Support d5 with a pawn. The pin on f6 cannot win anything now, and ...h6 can follow. [%cal Gc7c6,Gc6d5] [%csl Gd5]})
(3. c3 Nf6 {Hit e4 at once. White's c3 took the best square from the b1 knight, so e4 is short of defenders. [%cal Gg8f6,Gf6e4] [%csl Re4]}
 4. d4 exd4 {Take. If White pushes e5, your knight has a central square on d5. [%cal Ge5d4,Gf6d5] [%csl Gd5]}
 5. e5 Nd5 {Jump to the center instead of retreating. From d5 the knight eyes c3 and e3. [%cal Gf6d5,Gd5c3,Gd5e3] [%csl Gd5]}
 6. cxd4 Bb4+ {Check first. White has to block, and you can trade off a defender of d4. [%cal Gf8b4,Gb4e1] [%csl Re1]}
 7. Bd2 Bxd2+ {Trade bishops. White's bishop could have defended d4 and e5 from e3 or f4. [%cal Gb4d2] [%csl Rd2]}
 8. Nbxd2 d6 {Hit the e5 pawn. White's center is loose and your pieces are ready to press on it. [%cal Gd7d6,Gd6e5] [%csl Re5]}
 9. Bb5 O-O {Castle. The pin on c6 does not hurt you, and your rook can come to e8 against e5. [%cal Ge8g8,Gf8e8] [%csl Gg8,Re5]})
3... exd4 4. Nxd4
(4. Bc4 Bc5 {The Scotch Gambit. Develop and hold on to the d4 pawn with your bishop. [%cal Gf8c5,Gc5d4] [%csl Gd4]}
 5. c3 Nf6 {Develop and hit e4. Taking on c3 instead runs into Bxf7+ and Qd5+, which wins your c5 bishop. [%cal Gg8f6,Gf6e4,Rc4f7] [%csl Re4,Rf7]}
 6. e5
 (6. cxd4 Bb4+ {Check, and get the bishop out of the way of the d-pawn. [%cal Gc5b4,Gb4e1] [%csl Re1]}
  7. Bd2 Bxd2+ {Trade the bishops. Your knight on f6 still hits e4. [%cal Gb4d2,Gf6e4] [%csl Re4]}
  8. Nbxd2 d5 {Break in the center. The pawn hits e4 and c4 at once. [%cal Gd7d5,Gd5e4,Gd5c4] [%csl Re4,Rc4]}
  9. exd5 Nxd5 {Recapture. White's d4 pawn is isolated, and your knight on d5 blocks it. [%cal Gf6d5] [%csl Rd4,Gd5]}
  10. Qb3 Nce7 {Defend the d5 knight a second time. Queen and bishop both aim at it, and now it holds. Castle next. [%cal Gc6e7,Ge7d5,Rb3d5,Rc4d5] [%csl Gd5]})
 6... d5 {The knight is attacked, but ...d5 hits the bishop. If White takes on f6, you take the bishop on c4. [%cal Gd7d5,Gd5c4,Re5f6] [%csl Rc4]}
 7. Bb5 Ne4 {Now the knight jumps forward. It is safe on e4 and blocks the e-file. [%cal Gf6e4] [%csl Ge4]}
 8. cxd4 Bb6 {Keep the bishop. From b6 it presses on d4 and stays out of reach. [%cal Gc5b6,Gb6d4] [%csl Rd4]}
 9. Nc3 O-O {Castle. If White takes on e4, ...dxe4 leaves the d4 pawn short of defenders. [%cal Ge8g8,Gd5e4] [%csl Gg8,Rd4]}
 10. Be3 Bg4 {Pin the f3 knight. It is the main defender of d4 and e5. [%cal Gc8g4,Gg4d1] [%csl Rf3]})
4... Nxd4
{Know the escape route from this early trade. The other branches show how to keep more tension on move four.}
(4... Bc5 {The bishop makes the d4 knight account for a second attacker. [%cal Gc5d4]}
 5. Be3 Qf6 {Pressure on d4 ties the e3 bishop to the defense. Recheck c7 before committing to castling. [%cal Gf6d4,Rd4c6]}
 6. c3 Nge7 7. Bc4 O-O 8. O-O Bb6 {The bishop stays on the long diagonal and the c6 knight can move without cutting off the queen.})
(4... Nf6 {Attack e4 immediately. The exchange on c6 gives Black the b-file and a pawn that can contest d5. [%cal Gf6e4]}
 5. Nxc6 bxc6 6. e5 Qe7 {Pin the e-pawn and force White to account for e5 before pushing the knight again. [%cal Ge7e5]}
 7. Qe2 Nd5 8. c4 Ba6 {The c4 pawn is pinned to the queen on e2. Use the tempo to develop. [%cal Ga6e2]})
5. Qxd4 Qf6! {Meet a centralized queen with a direct challenge. Developing the knight to f6 instead gives 6.e5 a useful tempo. [%cal Gf6d4,Re4e5]}
6. Be3 Qxd4 7. Bxd4 Ne7 {Head for c6 and make the bishops spend time finding useful diagonals. [%cal Ge7c6]}
8. Nc3 Nc6 9. Be3 Bb4 {The pin means White cannot immediately use the c3 knight for a kingside jump. [%cal Gb4e1]} *

[Event "King's Gambit: Return the pawn and open the center"]
[Orientation "Black"]

1. e4 e5 2. f4 exf4 {Accept the pawn and prepare to challenge e4 while White's king is still central.}
(2... d5! {The Falkbeer gets the center moving immediately. [%cal Gd7d5,Gd5e4]}
 3. exd5 e4 {Give up the pawn to obstruct Nf3 and gain time for development. [%csl Gf3]}
 (3... exf4 4. Nf3 Nf6 {This move order transposes to the Modern Defense after the exchange on d5.})
 4. d3 Nf6 5. dxe4 Nxe4 6. Nf3 Bc5 {Develop with pressure on f2 and castle as soon as the position permits. [%cal Gc5f2]})
3. Nf3
(3. Bc4 d5 {Hit the bishop at once and open the center while White's king is still on e1. [%cal Gd7d5,Gd5c4] [%csl Rc4]}
 4. Bxd5 Nf6 {Develop with tempo on the d5 bishop. You will win back the pawn or get fast development for it. [%cal Gg8f6,Gf6d5] [%csl Rd5]}
 5. Nc3 Bd6 {Develop and protect the f4 pawn. Your king is ready to castle next move. [%cal Gf8d6,Gd6f4] [%csl Gf4]}
 6. Nf3 O-O {Castle. Your pieces are out, the f4 pawn is still yours, and ...Nxd5 or ...c6 can come when it suits you. [%cal Ge8g8,Gf6d5] [%csl Gg8]})
3... d5! {An immediate central break deprives White of time to build d4 and Bc4 under ideal conditions. [%cal Gd7d5]}
4. exd5 Nf6 5. Bb5+
(5. Bc4 Nxd5 6. O-O Be7 {Develop the bishop so you can castle next and get your king off the e-file.})
5... c6 {Give the knight a natural recapture and make White spend another tempo moving the bishop. [%cal Gc7c6]}
6. dxc6 Nxc6 {Recapture and develop. Now look for a forcing move: the bishop on b5 has no defender. [%cal Gb8c6,Rb5c6] [%csl Rb5]}
7. O-O Qb6+ {Check on the a7-g1 diagonal and attack the loose bishop on b5 at the same time. White can answer the check but cannot save the bishop. [%cal Gd8b6,Gb6g1,Gb6b5] [%csl Rg1,Rb5]}
8. d4 Qxb5 {Take the bishop. You are a piece up for a pawn. [%cal Gb6b5] [%csl Gb5]}
9. Bxf4 Be7 {Develop calmly and get ready to castle. Extra material wins when your king is safe. [%cal Gf8e7,Ge8g8] [%csl Gg8]}
10. Nc3 Qb6 {Step out of the knight's attack and keep pressure on d4 and b2. Castling comes next. [%cal Gb5b6,Gb6d4,Gb6b2] [%csl Rd4,Rb2]} *

[Event "Italian: The safe bishop retreat and the Polerio"]
[Orientation "Black"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5
(3... Nf6 4. Ng5
 (4. d3 Bc5 {The quiet Italian. Put the bishop on its best diagonal, aimed at f2. [%cal Gf8c5,Gc5f2] [%csl Rf2]}
  5. O-O
  (5. c3 d6 {Support e5 and open the c8 bishop. White's c3 prepares b4 or d4. [%cal Gd7d6,Gd6e5] [%csl Ge5]}
   6. b4 Bb6 {Retreat to b6. Taking on b4 with the knight gives a piece for two pawns. [%cal Gc5b6,Rc6b4] [%csl Rb4]}
   7. a4 a5 {Answer a4 with ...a5, so White cannot gain more space with a5. [%cal Ga7a5] [%csl Ga5]}
   8. b5 Ne7 {Step back and reroute. The knight is heading for g6, where it eyes f4. [%cal Gc6e7,Ge7g6] [%csl Gg6]}
   9. O-O Ng6 {The knight arrives on g6. Your kingside is well covered and castling comes next. [%cal Ge7g6,Gg6f4] [%csl Gf4]}
   10. Nbd2 O-O {Castle. Your b6 bishop still aims at f2 and White's queenside pawns are fixed. [%cal Ge8g8,Gb6f2] [%csl Rf2]})
  5... d6 {Support e5, so the c6 knight is free to move. [%cal Gd7d6,Gd6e5] [%csl Ge5]}
  6. c3 O-O {Castle. This is the Giuoco Pianissimo, reached by a different road. [%cal Ge8g8] [%csl Gg8]}
  7. Bb3 a6 {Make room on a7 for your bishop, so b4 and d4 never come with tempo. [%cal Ga7a6,Gc5a7] [%csl Ga7]}
  8. Nbd2 Ba7 {Retreat in advance. On a7 the bishop keeps its diagonal and cannot be hit. [%cal Gc5a7,Ga7f2] [%csl Rf2]}
  9. h3 h6 {Take g5 from White's pieces, just as h3 took g4 from yours. [%cal Gh7h6] [%csl Gg5]}
  10. Re1 Re8 {Defend e5 with the rook and keep ...d5 in mind. [%cal Gf8e8,Ge8e5] [%csl Ge5]}
  11. Nf1 Be6 {Offer to trade the b3 bishop, White's best attacker. If it takes on e6, the f-file opens for your rook. [%cal Gc8e6,Ge6b3] [%csl Rb3]})
 (4. Nc3 Bc5 {Develop the bishop to c5, aimed at f2. The Italian Four Knights is calm, so simple development works. [%cal Gf8c5,Gc5f2] [%csl Rf2]}
  5. d3 d6 {Support e5 and open the c8 bishop. [%cal Gd7d6,Gd6e5,Gc8g4] [%csl Ge5]}
  6. Bg5 h6 {Ask the bishop at once, before White can add Nd5 against f6. [%cal Gh7h6,Gh6g5] [%csl Rg5]}
  7. Bxf6 Qxf6 {Take back with the queen. You have the bishop pair and an active queen. [%cal Gd8f6] [%csl Gf6]}
  8. Nd5 Qd8 {Step back to d8, where the queen guards c7 against Nxc7+. [%cal Gf6d8,Gd8c7,Rd5c7] [%csl Gc7]}
  9. c3 Ne7 {Challenge the d5 knight. It is White's best piece, so trade it. [%cal Gc6e7,Ge7d5] [%csl Rd5]}
  10. Ne3 Bxe3 {Give the bishop for the knight. White's pawns end up doubled on the e-file. [%cal Gc5e3] [%csl Re3]}
  11. fxe3 O-O {Castle. You have the healthier pawns, and ...c6 and ...d5 come next. [%cal Ge8g8,Gc7c6,Gd6d5] [%csl Gd5]})
 4... d5 5. exd5 Na5! {The Polerio gains tempo on the c4 bishop. Recapturing on d5 immediately invites Nxf7. [%cal Ga5c4,Rg5f7]}
 6. Bb5+ c6 7. dxc6 bxc6 8. Be2 h6 9. Nf3 e4
 {Keep making threats until the surrendered pawn has paid for active pieces. Now the f3 knight has to move again. [%cal Ge4f3]})
4. c3 Nf6 5. d3 d6 6. O-O O-O 7. d4
(7. Re1 a6 8. a4 Ba7 {In the quieter setup, a7 is a useful retreat. Check for b4 before it arrives with tempo. [%cal Gc5a7]}
 9. h3 h6 {Take g5 away from White and look for a well-supported ...d5 break. [%csl Gg5,Gd5]})
7... Bb6! {Keep the bishop on the a7-g1 diagonal without committing it to a vulnerable check on b4. [%cal Gc5b6,Gb6f2]}
8. Re1 exd4 {Release the tension now. White's center is about to roll forward, so trade it off and aim your pieces at e4 and d4. [%cal Ge5d4,Gf6e4] [%csl Re4]}
9. cxd4 Bg4 {Pin the f3 knight, the main defender of d4. Your c6 knight and b6 bishop already press on that pawn. [%cal Gc8g4,Gg4d1,Gb6d4] [%csl Rd4]}
10. Be3 Nxe4 {Grab the pawn. Be3 blocked the rook's defense of e4 along the e-file, so the pawn is simply loose. [%cal Gf6e4,Re1e4] [%csl Re3,Ge4]}
11. Nc3 Nf6 {Retreat to the safe square before the knight gets traded. You are a clean pawn up with an isolated d4 pawn to aim at. [%cal Ge4f6,Gb6d4] [%csl Rd4]}
12. Be2 Re8 {Put the rook on the open e-file. Your minor pieces are all active, and White's d4 pawn is a long-term target. [%cal Gf8e8,Ge8e3] [%csl Re3,Rd4]} *
""",
    },
    "qgd_vs_d4_black": {
        "id": "qgd_vs_d4_black",
        "title": "Classical QGD & Anti-London System",
        "color": "black",
        "description": "Use the c-pawn to challenge d4, activate the c8 bishop in the Carlsbad, and test the London before it settles.",
        "chapter_count": 3,
        "tags": ["Queen's Gambit Declined", "Carlsbad", "London"],
        "pgn": """
[Event "Classical QGD: Time the c5 break"]
[Orientation "Black"]

1. d4 d5 2. c4 e6 {Reinforce d5 and keep the c-pawn available to challenge White's center. [%cal Ge6d5,Gc7c5]}
3. Nc3 Nf6 4. Bg5
(4. Nf3 Be7 5. Bf4 O-O 6. e3 c5 7. dxc5 Bxc5
 {Once your king is safe, let the bishop recapture on c5. Its pressure on e3 makes White's next central move less obvious. [%cal Gc5e3]})
4... Be7 {Break the pin by interposing your own bishop and prepare to castle. [%cal Gf8e7]}
5. e3 O-O 6. Nf3 h6
(6... c5 7. dxc5 Bxc5 8. cxd5 exd5 9. Be2 Nc6
 {If the center leaves you with an isolated d-pawn, use the active pieces it buys. Look for d4 before White blockades it. [%cal Gd5d4]})
7. Bh4 b6 {Prepare to develop the light bishop. The option of ...Bb7 also makes an exchange on d5 less awkward. [%cal Gc8b7]}
8. cxd5 Nxd5 9. Bxe7 Qxe7 10. Nxd5 exd5 11. Rc1 Be6 12. Bd3 c5
{The bishop from c8 supports the pawn on d5. If the pawns become hanging pawns, keep them mobile so White cannot blockade both. [%cal Gc7c5,Ge6d5]} *

[Event "Exchange QGD: Fight the minority attack"]
[Orientation "Black"]

1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. cxd5 exd5 5. Bg5 c6
{Hold d5, then decide whether the c8 bishop should go to f5 or stay home for a few moves. White's queen placement matters. [%cal Gc6d5,Gc8f5]}
6. Qc2
(6. e3 Bf5 {Here you can develop the bishop outside the pawn chain. White can test the bishop with Qf3. [%cal Gc8f5]}
 7. Qf3 Bg6 8. Bxf6 Qxf6 9. Qxf6 gxf6 10. Nge2 Nd7 11. Nf4 Bd6
 {Black has doubled f-pawns but two active bishops. Use the open g-file and keep d5 protected. [%cal Gd6f4,Gh8g8]})
6... Be7 {With the queen eyeing f5, clear the path to castle first. [%cal Rc2f5]}
7. e3 O-O 8. Bd3 Nbd7 9. Nf3 Re8 10. O-O Nf8
{Free d7 and bring the knight toward g6. When White's rook comes to b1, it telegraphs the push to b5. [%cal Gf8g6,Rb2b4]}
11. Rab1 Ne4 {Putting the f6 knight on e4 forces White to consider the kingside before pushing b4-b5. [%cal Gf6e4]}
(11... a5 12. a3 Bd6 {Fix the a-pawn before b4, then aim the bishop at h2. White can still prepare b4, so use the time. [%cal Gd6h2]})
12. Bxe7 Qxe7 13. b4 Bf5 {Develop outside the pawn chain and reinforce e4, keeping the knight in place while White advances on the queenside. [%cal Gf5e4]} *

[Event "Anti-London: Attack the base and trade the bishop"]
[Orientation "Black"]

1. d4 d5 2. Bf4
(2. Nf3 Nf6 {Develop. Against the quiet knight move, ...Nf6 keeps every option open. [%cal Gg8f6,Gf6e4] [%csl Ge4]}
 3. e3
 (3. Bf4 c5 {The London by another road. Strike at d4 before White's c3 arrives. [%cal Gc7c5,Gc5d4] [%csl Rd4]}
  4. e3 Nc6 {Pile up on d4. [%cal Gb8c6,Gc6d4] [%csl Rd4]}
  5. c3 e6 {Support d5 and open the f8 bishop. [%cal Ge7e6,Gf8d6] [%csl Gd5]}
  6. Nbd2 Bd6 {Challenge the London bishop. You are now in the main line of this chapter. [%cal Gf8d6,Gd6f4] [%csl Rf4]}
  7. Bg3 O-O {Castle. The plans from here are the same: ...b6, ...Bb7 and ...Ne4. [%cal Ge8g8,Gb7b6] [%csl Gg8]})
 (3. c4 e6 {Support d5. This is the Queen's Gambit Declined. [%cal Ge7e6,Ge6d5] [%csl Gd5]}
  4. Nc3 Be7 {Develop and get ready to castle. [%cal Gf8e7,Ge8g8] [%csl Gg8]}
  5. Bf4 O-O {Castle first. Then ...c5 hits the center. [%cal Ge8g8,Gc7c5] [%csl Gg8]}
  6. e3 c5 {Strike at d4. If White takes on c5, your bishop takes back in one move and stands actively. [%cal Gc7c5,Gc5d4] [%csl Rd4]}
  7. dxc5 Bxc5 {Recapture. The bishop is active and its pressure on e3 slows White down. [%cal Ge7c5,Gc5e3] [%csl Re3]})
 3... e6 {Support d5 and open the f8 bishop. [%cal Ge7e6,Gf8d6] [%csl Gd5]}
 4. Bd3 c5 {Hit d4 at once. This is how you meet the Colle setup. [%cal Gc7c5,Gc5d4] [%csl Rd4]}
 5. c3 Nc6 {Develop and add a second attacker on d4. [%cal Gb8c6,Gc6d4] [%csl Rd4]}
 6. Nbd2 Bd6 {The bishop eyes h2 and covers e5, the square White wants for a knight. [%cal Gf8d6,Gd6e5,Gd6h2] [%csl Ge5]}
 7. O-O O-O {Castle. Both kings are safe, and White's e4 break is coming. [%cal Ge8g8,Re3e4] [%csl Gg8]}
 8. dxc5 Bxc5 {Recapture with the bishop. It stays active on the a7-g1 diagonal. [%cal Gd6c5,Gc5f2] [%csl Gc5]}
 9. e4 Qc7 {Take e5 away from White's pawn. If e5 came, your f6 knight would be kicked. [%cal Gd8c7,Gc7e5] [%csl Ge5]})
(2. e3 Nf6 {Develop. If White plays Nf3, ...e6 reaches the Colle line above. [%cal Gg8f6] [%csl Ge4]}
 3. Bd3 c5 {Hit d4 before White builds the Stonewall. [%cal Gc7c5,Gc5d4] [%csl Rd4]}
 4. c3 Nc6 {Develop and pile up on d4. [%cal Gb8c6,Gc6d4] [%csl Rd4]}
 5. f4 Bg4 {Develop the bishop outside the pawn chain before ...e6 shuts it in. It also bothers the f3 square. [%cal Gc8g4,Gg4f3] [%csl Gf3]}
 6. Nf3 e6 {Now close the chain behind the bishop. Your pieces all have good squares. [%cal Ge7e6,Gf8d6] [%csl Gd5]}
 7. O-O Bd6 {Develop and aim at f4, the weak pawn in front of White's king. [%cal Gf8d6,Gd6f4] [%csl Rf4]}
 8. Nbd2 O-O {Castle. Next comes ...Qc7 or ...Ne4, and the e4 square is yours. [%cal Ge8g8,Gf6e4] [%csl Ge4]})
(2. Nc3 Nf6 {Develop and control e4, so White cannot push e4 easily. [%cal Gg8f6,Gf6e4] [%csl Ge4]}
 3. Bf4
 (3. Bg5 Nbd7 {Defend the f6 knight with a piece, so a trade on f6 does not hurt your pawns. [%cal Gb8d7,Gd7f6] [%csl Gf6]}
  4. Nf3 h6 {Ask the bishop. [%cal Gh7h6,Gh6g5] [%csl Rg5]}
  5. Bh4 e6 {Open the f8 bishop. You get a solid Queen's Gambit setup. [%cal Ge7e6,Gf8e7] [%csl Gd5]}
  6. e3 Be7 {Break the pin with a developing move. [%cal Gf8e7,Ge7h4] [%csl Gf6]}
  7. Bd3 c5 {Strike at d4. The c3 knight blocks White's c-pawn, so d4 has fewer defenders. [%cal Gc7c5,Gc5d4] [%csl Rd4]})
 3... c5 {The same rule as against the London: hit d4 at once. [%cal Gc7c5,Gc5d4] [%csl Rd4]}
 4. e3 cxd4 {Trade on d4. White recaptures with the e-pawn, and the c3 knight blocks the c-pawn. [%cal Gc5d4] [%csl Rd4]}
 5. exd4 a6 {Take b5 away from the c3 knight. ...Nc6 and ...Bg4 come next. [%cal Ga7a6,Rc3b5] [%csl Gb5]}
 6. Nf3 Nc6 {Develop and hit d4. [%cal Gb8c6,Gc6d4] [%csl Rd4]}
 7. Be2 Bg4 {Pin the knight that defends d4. [%cal Gc8g4,Gg4f3,Gc6d4] [%csl Rd4]}
 8. O-O e6 {Open the f8 bishop and get ready to castle. White's d4 pawn stays your target. [%cal Ge7e6,Gf8d6] [%csl Rd4]})
2... c5! {Challenge d4 before White can reinforce with e3 and c3. [%cal Gc5d4]}
3. e3 Nc6 4. c3
(4. Nf3 Nf6 {Develop first. ...Qb6 right now is met by Nc3, and grabbing b2 would let the knight jump to b5 and aim at c7. [%cal Gg8f6,Rc3b5,Rb5c7] [%csl Rc7]}
 5. Nbd2 e6 {Open the f8 bishop and support d5. Your setup is the same as in the main line. [%cal Ge7e6,Gf8d6] [%csl Gd5]}
 6. Bb5 Bd6 {Challenge White's best bishop. A trade on d6 brings your queen to a strong central square. [%cal Gf8d6,Gd6f4] [%csl Rf4]}
 7. Bxd6 Qxd6 {Recapture with the queen. It guards c5 and e5, and castling next ends the pin on the c6 knight. [%cal Gd8d6,Gd6c5,Gd6e5] [%csl Ge5]}
 8. O-O O-O {Castle. Both kings are safe, and ...e5 is your central break when you are ready. [%cal Ge8g8,Ge6e5] [%csl Ge5]})
4... Nf6 5. Nd2 e6 6. Ngf3 Bd6 {Question White's best bishop before a knight establishes itself on e5. [%cal Gd6f4,Gf6e4]}
7. Bg3 O-O
(7... Bxg3 8. hxg3 Qd6 9. Bd3 e5 {Strike e3 and d4 through the center. Before castling short, also account for the newly open h-file. [%cal Ge5d4,Rh1h8]})
8. Bd3 b6 9. O-O Bb7 {The bishop behind d5 becomes active when the center opens. Consider ...Ne4 with c5 still attacking d4. [%cal Gb7e4,Gf6e4]} *
""",
    },
    "italian_giuoco_white": {
        "id": "italian_giuoco_white",
        "title": "Complete Giuoco Pianissimo & Italian Plans",
        "color": "white",
        "description": "Learn when to tour the knight, preserve the Italian bishop, and open the center against the Two Knights.",
        "chapter_count": 3,
        "tags": ["Italian", "Giuoco Pianissimo", "Two Knights"],
        "pgn": """
[Event "Pianissimo: The knight tour and a4"]
[Orientation "White"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5
(3... h6 4. d4 {Black spent a move on h6, so open the center while you are ahead in development. [%cal Gd2d4,Gd4e5] [%csl Re5]}
 4... exd4
 (4... d6 5. dxe5 {Open the d-file. If ...Nxe5, then Nxe5 and Bxf7+ win material. [%cal Gd4e5,Gd1d8] [%csl Rf7]}
  5... dxe5 6. Qxd8+ {Trade queens. Black's king has to recapture and loses the right to castle. [%cal Gd1d8] [%csl Rd8]}
  6... Kxd8 7. Bxf7 {Take the pawn. Nothing guards f7 any more, and you are a clean pawn up. [%cal Gc4f7] [%csl Gf7]}
  7... Nf6 8. Nc3 {Develop. The bishop can drop back to b3 when it is chased. [%cal Gb1c3,Gf7b3] [%csl Gb3]}
  8... Bd6 9. Be3 {Develop the last minor piece. Castle long next, and your rook lands on the d-file facing Black's king. [%cal Gc1e3,Ge1c1] [%csl Gc1]})
 5. Nxd4 {Take back with the knight. It stands in the center, and ...h6 did nothing for Black's development. [%cal Gf3d4] [%csl Gd4]}
 5... Nxd4
 (5... Nf6 6. Nc3 {Defend e4 and develop. [%cal Gb1c3,Gc3e4] [%csl Ge4]}
  6... Bb4 7. Nxc6 {Trade knights so Black's pawns get split. The c6 knight was also eyeing e5 and d4. [%cal Gd4c6] [%csl Rc6]}
  7... bxc6 8. O-O {Castle. Your king is safe, and e5 is coming to kick the f6 knight. [%cal Ge1g1,Ge4e5] [%csl Gg1]}
  8... O-O 9. e5 {Kick the knight. On d5 it can be traded off, and your e5 pawn cramps Black's kingside. [%cal Ge4e5,Ge5f6] [%csl Rf6]})
 6. Qxd4 {Recapture with the queen. The c6 knight is gone, so no knight can chase it with tempo. [%cal Gd1d4] [%csl Gd4]}
 6... Nf6
 (6... c5 7. Qd5 {Threaten Qxf7 mate. The queen and the c4 bishop both hit f7. [%cal Gd4d5,Gd5f7,Gc4f7] [%csl Rf7]}
  7... Qe7 8. Nc3 {Develop. ...c5 left d5 and the d7 pawn weak, and your pieces will use them. [%cal Gb1c3,Gc3b5,Gc3d5] [%csl Gd5,Rd7]}
  8... d6 9. Bf4 {Develop toward d6. Castle long next, and your rook joins on the d-file. [%cal Gc1f4,Gf4d6,Ge1c1] [%csl Rd6]})
 7. e5 {Kick the knight. Every square it can go to is worse than f6. [%cal Ge4e5,Ge5f6] [%csl Rf6]}
 7... Nh7 8. Nc3 {Develop and prepare to castle long. Black's knight on h7 is out of play. [%cal Gb1c3,Ge1c1] [%csl Rh7]}
 8... Be7 9. Be3 {Develop the last minor piece. [%cal Gc1e3] [%csl Gc1]}
 9... O-O 10. O-O-O {Castle long. Your rooks take the d-file and Black is cramped. [%cal Ge1c1,Gd1d7] [%csl Rd7]})
(3... d6 4. c3 {Prepare d4 and keep the Italian structure. Black's ...d6 shut in the f8 bishop. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
 4... Nf6
 (4... Bg4 5. Qb3 {Hit b7 and f7 at once. The g4 bishop left the queenside without a defender. [%cal Gd1b3,Gb3b7,Gb3f7] [%csl Rb7,Rf7]}
  5... Qd7 6. Qxb7 {Take the pawn. Your queen now attacks the a8 rook. [%cal Gb3b7,Gb7a8] [%csl Ra8]}
  6... Rb8 7. Qa6 {Step out of the rook's attack and keep an eye on a7 and c6. [%cal Gb7a6,Ga6a7,Ga6c6] [%csl Ra7]}
  7... Nf6 8. d3 {Open the c1 bishop and guard the c4 bishop. You are a clean pawn up. [%cal Gd2d3,Gd3c4] [%csl Gc4]})
 (4... Be7 5. d4 {With c3 played, the center push is fully supported. [%cal Gd2d4,Gc3d4] [%csl Gd4]}
  5... Nf6 6. d5 {Gain space with tempo on the c6 knight. [%cal Gd4d5,Gd5c6] [%csl Rc6]}
  6... Nb8 7. Bd3 {Bring the bishop back to guard e4. Your d5 pawn blocked its diagonal anyway. [%cal Gc4d3,Gd3e4] [%csl Ge4]}
  7... O-O 8. O-O {Castle. You have more space, and c4 next will clamp the queenside. [%cal Ge1g1,Gc3c4] [%csl Gg1]})
 5. Ng5 {Hit f7 with the knight and the bishop. Black spent two moves on the d-pawn, so this is the Two Knights attack with c3 played for free. [%cal Gf3g5,Gg5f7,Gc4f7] [%csl Rf7]}
 5... d5 6. exd5 {Take. Your d5 pawn now hits the c6 knight, and f7 is still under attack. [%cal Ge4d5,Gd5c6] [%csl Rc6,Rf7]}
 6... Na5 7. Qa4+ {Check, and the queen also hits the a5 knight. If Black blocks with ...Bd7, Qxa5 wins it. [%cal Gd1a4,Ga4e8,Ga4a5] [%csl Ra5]})
(3... Nd4 4. Nxd4 {Trade the knight off. Do not take on e5: after ...Qg5 Black hits your knight and g2 at once. [%cal Gf3d4,Rd8g5,Rg5g2] [%csl Rg2]}
 4... exd4 5. O-O {Castle. Black's pawn on d4 is weak, and c3 will soon question it. [%cal Ge1g1,Gc2c3] [%csl Rd4]}
 5... Nf6
 (5... Bc5 6. Bxf7+ {The c5 bishop is loose. Give up your bishop to reach it with the queen. [%cal Gc4f7,Gd1h5] [%csl Rc5]}
  6... Kxf7 7. Qh5+ {Check, and the queen is heading for c5. [%cal Gd1h5,Gh5f7] [%csl Rc5]}
  7... g6 8. Qd5+ {Another check, and this one also attacks the bishop. [%cal Gh5d5,Gd5c5] [%csl Rc5]}
  8... Kg7 9. Qxc5 {Win the bishop back. You are a pawn up, and d4 is next. [%cal Gd5c5] [%csl Gc5,Rd4]}
  9... d6 10. Qxd4+ {Take a second pawn with check. [%cal Gc5d4] [%csl Gd4]})
 6. Re1 {Guard e4, so the f6 knight cannot take it. [%cal Gf1e1,Ge1e4] [%csl Ge4]}
 6... d6 7. c3 {Hit the d4 pawn. Black has to trade it or lose it. [%cal Gc2c3,Gc3d4] [%csl Rd4]}
 7... Be7 8. cxd4 {Take. You have the two central pawns. [%cal Gc3d4] [%csl Gd4,Ge4]}
 8... d5 9. exd5 {Take, so the f6 knight has to recapture and you can develop with tempo. [%cal Ge4d5] [%csl Gd5]}
 9... Nxd5 10. Nc3 {Develop and challenge the d5 knight. [%cal Gb1c3,Gc3d5] [%csl Rd5]})
4. c3 Nf6 5. d3 d6
{The c-pawn supports a later d4 break. With d3 you can finish development before choosing when to open the center. [%cal Gc3d4,Gd3d4]}
6. O-O O-O 7. Re1 a6
(7... a5 8. Nbd2 h6 9. Nf1 Re8 10. Ng3 Be6 11. Bb5
 {When Black already controls b4, use the time for the knight tour. Bb5 keeps pressure on the c6 knight. [%cal Gb5c6,Gg3f5]})
8. a4 {Discourage ...b5 and keep a2 available as a bishop retreat. [%cal Ga4b5,Gc4a2]}
8... Ba7 9. h3 h6 10. Nbd2 Re8 11. Nf1 {The rook on e1 covers e4 while the knight crosses to g3. [%cal Gd2f1,Gf1g3]}
11... Be6 12. Ng3 Bxc4 13. dxc4 {You can accept doubled c-pawns here. The open d-file gives you play, and both the c4 pawn and the g3 knight fight for d5 and f5. [%csl Gd5,Gf5]} *

[Event "Pianissimo: Decide what to do with the bishop"]
[Orientation "White"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. d3 Nf6 5. O-O d6 6. c3 O-O 7. Re1 Be6
(7... Na5 8. Bb5 c6 9. Ba4 b5 10. b4
 {Hit the c5 bishop and the a5 knight with one pawn. If ...bxa4, take the bishop with bxc5, and the a5 knight cannot safely use b3 or c4. [%cal Gb4c5,Gb4a5] [%csl Rc5,Ra5]})
8. Bb3 {Preserve the Italian bishop's pressure on f7. If Black trades on b3, the a-pawn recapture opens a file for your rook. [%cal Ga2b3]}
(8. Bxe6 fxe6 9. b4 Bb6 10. Nbd2
 {The exchange gives up the bishop pair but invites Black to defend e6. Watch the semi-open f-file before attacking there yourself. [%csl Re6,Rf2]})
8... Qd7 9. Nbd2 a5 10. Nf1 {The next knight jump is usually g3. Look at ...Bxb3 axb3 before committing a4, since an open a-file can favor your rook. [%cal Gf1g3,Ga1a7]} *

[Event "Two Knights: Meet d5 with development"]
[Orientation "White"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. d3 {Defend e4 so you can enter Italian structures without the forced complications of Ng5. [%cal Gd3e4]}
4... Bc5
(4... Be7 5. O-O O-O 6. Re1 d6 7. c3
 {With Black's bishop on e7, keep d4 in reserve until your queen knight can enter without leaving e4 weak. [%cal Gc3d4]})
5. O-O O-O 6. c3 d5 7. exd5 {Release the tension. If Black uses the knight to recover on d5, the e5 pawn is now a lasting target. [%cal Ge4d5,Ge1e5]}
7... Nxd5
(7... Na5 {Black hits your bishop instead of taking back on d5. [%cal Rc6a5,Ra5c4] [%csl Rc4]}
 8. b4 {Fork the knight on a5 and the bishop on c5. Black can only rescue one of them. [%cal Gb2b4,Gb4a5,Gb4c5] [%csl Ra5,Rc5]}
 8... Nxc4 {Black takes your bishop and hopes for ...Nb6 next. [%cal Ra5c4] [%csl Yc4]}
 9. bxc5 {Take the bishop first. Recapturing on c4 at once would let Black save the c5 bishop, and the c4 knight is still attacked by your d3 pawn. [%cal Gb4c5,Gd3c4] [%csl Gc5,Rc4]}
 9... Na5 {The knight escapes back to a5. You have won a pawn and kept d5. [%cal Rc4a5] [%csl Ya5]}
 10. c4 {Support the d5 pawn and keep the a5 knight out of c4. [%cal Gc3c4,Gc4d5] [%csl Gd5]}
 10... c6 {Black attacks your pawn chain from the side. [%cal Rc7c6,Rc6d5] [%csl Rd5]}
 11. d6 {Push past the attack. The d6 pawn cramps Black and is protected by the c5 pawn. [%cal Gd5d6,Gc5d6] [%csl Gd6]})
8. Re1 Re8 9. d4 {Strike at e5 while Black's pieces are loose. The pawn hits the c5 bishop, and e5 is attacked three times and defended twice. [%cal Gd4c5,Gd4e5,Gf3e5,Ge1e5] [%csl Re5]}
9... Bb6 10. dxe5 {Take the pawn. You are a pawn up. [%cal Gd4e5]}
10... Be6 11. Bg5 {Develop with tempo: the bishop hits the queen on d8. [%cal Gg5d8]}
11... Qd7 12. Nbd2 {Bring out the last knight. You are still a pawn up. [%cal Gb1d2]} *
""",
    },
    "anti_sicilian_caro_white": {
        "id": "anti_sicilian_caro_white",
        "title": "Anti-Sicilian (Rossolimo & Closed) + Caro-Kann Exchange",
        "color": "white",
        "description": "Choose a Rossolimo structure, time f5 in the Closed Sicilian, and learn practical Exchange Caro-Kann and Scandinavian plans.",
        "chapter_count": 4,
        "tags": ["Rossolimo", "Closed Sicilian", "Caro-Kann", "Scandinavian"],
        "pgn": """
[Event "Rossolimo: Exploit the recapture"]
[Orientation "White"]

1. e4 c5 2. Nf3 Nc6
(2... e6 3. c3 {Prepare d4 with a pawn. After ...d5, e5 gives you a French Advance you already know. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
 3... d5
 (3... Nf6 4. e5 {Kick the knight. It will land on d5. [%cal Ge4e5,Ge5f6] [%csl Rf6]}
  4... Nd5 5. d4 {Build the center. [%cal Gd2d4] [%csl Gd4,Ge5]}
  5... cxd4 6. cxd4 {Recapture with the pawn. Your pawns on d4 and e5 give you space. [%cal Gc3d4] [%csl Gd4,Ge5]}
  6... d6 7. Bc4 {Hit the d5 knight. [%cal Gf1c4,Gc4d5] [%csl Rd5]}
  7... Nc6 8. O-O {Castle. Your king is safe before the center opens. [%cal Ge1g1] [%csl Gg1]}
  8... Nb6 9. Bb5 {Keep the bishop active. It pins the c6 knight, so Black cannot use it against d4 or e5. [%cal Gc4b5,Gb5c6] [%csl Rc6]})
 4. e5 {Gain space. This is the French Advance structure, with your chain pointing at the kingside. [%cal Ge4e5,Gd2d4] [%csl Ge5]}
 4... Nc6 5. d4 {Complete the chain. If Black plays ...Qb6, you are in your French Advance main line. [%cal Gd2d4,Gc3d4] [%csl Gd4]}
 5... Qb6 6. a3 {Prepare b4 and keep the queenside in your hands. [%cal Ga2a3,Gb2b4] [%csl Gb4]}
 6... c4 7. Nbd2 {Guard b3, so the black knight never lands there, and hit the c4 pawn. [%cal Gb1d2,Gd2b3,Gd2c4] [%csl Gb3]}
 7... Na5 8. Be2 {Develop and castle next. The plans are the same as in your French course. [%cal Gf1e2,Ge1g1] [%csl Gg1]})
(2... d6 3. Bb5+ {Check. A bishop trade keeps the game calm and takes away Black's light-squared bishop. [%cal Gf1b5,Gb5e8] [%csl Re8]}
 3... Bd7 4. Bxd7+ {Trade. Black usually takes back with the queen. [%cal Gb5d7] [%csl Rd7]}
 4... Qxd7 5. O-O {Castle. Next, c3 and d4 build a big center. [%cal Ge1g1,Gc2c3,Gd2d4] [%csl Gd4]}
 5... Nc6 6. c3 {Prepare d4. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
 6... Nf6 7. Re1 {Guard e4 before pushing d4. [%cal Gf1e1,Ge1e4] [%csl Ge4]}
 7... e6 8. d4 {Take the center. Your pawns on d4 and e4 give you more space. [%cal Gd2d4] [%csl Gd4,Ge4]})
3. Bb5 g6
(3... e6 4. O-O Nge7 5. Re1 a6 6. Bf1
 {Save the bishop and keep the e-pawn protected by the rook. If Black plays ...d5, the center can open while you are already castled. [%cal Ge1e4]}
 6... d5 7. exd5 Nxd5 8. d4 {Challenge the knight's center and give the c1 bishop a way out. [%cal Gd4c5]})
4. Bxc6 dxc6 {The doubled c-pawns give you targets. The d-file also opens, so avoid casual queen trades that hand Black control of it. [%csl Rc5,Rc6]}
(4... bxc6 5. O-O Bg7 6. Re1 d6 7. e5
 {With Black's d-pawn still on the board, e5 comes with a threat to loosen the center. Check the g7 bishop before releasing that tension. [%cal Ge5d6,Rg7b2]})
5. d3 Bg7 6. h3 Nf6 7. Nc3 O-O 8. Be3 b6 9. Qd2
{Put pressure on c5 and keep a kingside trade on h6 available. Be ready for ...c4, which can turn a passive pawn into a useful lever. [%cal Ge3c5,Ge3h6,Rc5c4]} *

[Event "Closed Sicilian: Decide when to push f5"]
[Orientation "White"]

1. e4 c5 2. Nc3 Nc6 3. g3 g6 4. Bg2 Bg7 5. d3 d6 6. Be3 e6
(6... Nf6 7. h3 O-O 8. Qd2 Rb8 9. Nge2 b5 10. O-O
 {The knight on e2 keeps the f-pawn free. You can play f4 once castled, but check whether ...b4 will dislodge the c3 knight first. [%cal Gf2f4,Rb5b4]})
7. Qd2 Nge7 8. Bh6 {Trade the g7 bishop to loosen the dark squares around a castled king. [%cal Gh6g7,Gd2h6]}
8... O-O 9. Bxg7 Kxg7 10. f4 f6 11. Nf3 Rb8 12. O-O b5 13. Ne2
{Black has begun queenside play. Move the knight before ...b4 hits it. From e2 it supports d4 and can join the kingside, and f5 waits until it wins something. Pushing f5 now just loses a pawn after ...exf5 exf5 Bxf5. [%cal Gc3e2,Rb5b4,Ge2d4] [%csl Gd4]}
13... e5 14. c3 {Take d4 away from the c6 knight. Now ...b4 is met calmly and your center holds. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
14... Bg4 15. h3 {Ask the bishop at once. Taking on f3 gives up Black's good bishop, and a retreat lets you gain space with g4. [%cal Gh2h3,Gh3g4] [%csl Rg4]} *

[Event "Exchange Caro-Kann: Fight for e5"]
[Orientation "White"]

1. e4 c6 2. d4 d5 3. exd5 cxd5 4. Bd3 {Develop before Black can comfortably bring the c8 bishop to f5. The bishop also targets h7. [%cal Gd3h7,Rc8f5]}
4... Nc6 5. c3 Nf6 6. Bf4 {Control the b8-h2 diagonal, cover e5, and prepare to develop the knights without blocking this bishop. [%cal Gf4e5,Gf4b8]}
6... e6
(6... Bg4 7. Qb3 Qd7 8. Nd2 e6 9. Ngf3 Bd6 10. Bxd6 Qxd6 11. O-O O-O 12. Rfe1
 {The queen put pressure on b7 and pulled Black's queen away from its starting square. Use the open e-file to prepare Ne5. [%cal Gf3e5,Ge1e5]})
7. Nf3 Bd6 8. Bg3 O-O 9. Nbd2 Qc7 10. O-O Bxg3 11. hxg3 b6 12. Re1 Bb7 13. Ne5
{Your c3 and d4 pawns stand opposite Black's d5 pawn. The d4 pawn anchors e5, and after ...Nxe5 dxe5 your rook supports the advanced pawn. [%cal Gd4e5,Ge1e5]} *

[Event "Scandinavian: Gain time against the queen"]
[Orientation "White"]

1. e4 d5 2. exd5! {Capture before developing. If the queen recaptures, developing Nc3 attacks it with tempo. [%cal Ge4d5,Gb1c3]}
2... Qxd5
(2... Nf6 3. d4 Nxd5 4. Nf3 g6 5. c4 Nb6 6. Nc3
 {Against the knight recapture, build a broad center and make the knight spend a tempo retreating. [%cal Gc4d5]})
3. Nc3 Qa5
(3... Qd6 4. d4 Nf6 5. Nf3 c6 6. Ne5 Nbd7 7. Nc4 Qc7 8. Qf3
 {Nc4 forces the queen to move again and controls e5. Qf3 eyes f7 while leaving the bishop's route to c4 clear once the knight moves. [%cal Gc4e5,Gf3f7]})
4. d4 Nf6 5. Nf3 c6 6. Bc4 Bf5 7. Ne5 {The knight threatens f7 with the bishop's help. Even after ...e6, it makes Black commit a piece to contest it. [%cal Ge5f7,Gc4f7]}
7... e6 8. O-O Nbd7 9. Nxd7 Nxd7 10. Re1 {Place a rook on the central file while Black's king is still on e8. [%cal Ge1e8]} *
""",
    },
    "london_aggressive_white": {
        "id": "london_aggressive_white",
        "title": "Modern Aggressive London System",
        "color": "white",
        "description": "Build a supported attack with Ne5 and f4, handle early queenside pressure, and adapt your plan against a fianchetto.",
        "chapter_count": 3,
        "tags": ["London", "Queenside pressure", "King's Indian"],
        "pgn": """
[Event "London: Build the Ne5 and f4 attack"]
[Orientation "White"]

1. d4 d5
(1... e6 2. Nf3 {Develop the knight first. Your London setup comes next whatever Black chooses. [%cal Gg1f3,Gc1f4] [%csl Gf4]}
 2... d5
 (2... c5 3. c3 {Guard d4 with a pawn. Then Bf4 and e3 complete the London. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
  3... d5 4. Bf4 {Develop the bishop outside the pawn chain. [%cal Gc1f4] [%csl Gf4]}
  4... Nc6 5. e3 {Support d4 again. [%cal Ge2e3,Ge3d4] [%csl Gd4]}
  5... Nf6 6. Nbd2 {Develop and cover e4. [%cal Gb1d2,Gd2e4] [%csl Ge4]}
  6... Bd6 7. Bg3 {Keep the bishop. A trade on g3 opens your h-file. [%cal Gf4g3,Gh1h7] [%csl Gg3]}
  7... O-O 8. Bd3 {Aim at h7. This is your London main line. [%cal Gf1d3,Gd3h7] [%csl Rh7]})
 (2... Nf6 3. Bf4 {Put the bishop outside the pawn chain before playing e3. [%cal Gc1f4,Ge2e3] [%csl Gf4]}
  3... c5 4. e3 {Support d4. [%cal Ge2e3,Ge3d4] [%csl Gd4]}
  4... Nc6 5. c3 {Now d4 is fully supported. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
  5... d5 6. Nbd2 {Develop and cover e4. [%cal Gb1d2,Gd2e4] [%csl Ge4]}
  6... Bd6 7. Bg3 {Keep the bishop. A trade on g3 opens your h-file. [%cal Gf4g3,Gh1h7] [%csl Gg3]}
  7... O-O 8. Bd3 {You have reached your London main line by another road. [%cal Gf1d3,Gd3h7] [%csl Rh7]})
 3. Bf4 {The London bishop, outside the pawn chain. [%cal Gc1f4] [%csl Gf4]}
 3... Nf6 4. e3 {Support d4 and open the f1 bishop. [%cal Ge2e3,Ge3d4,Gf1d3] [%csl Gd4]}
 4... c5 5. c3 {Guard d4 with a pawn, so a trade on d4 keeps your center. [%cal Gc2c3,Gc3d4] [%csl Gd4]}
 5... Nc6 6. Nbd2 {Develop and cover e4, the square Black's knight wants. [%cal Gb1d2,Gd2e4] [%csl Ge4]}
 6... Bd6 7. Bg3 {Keep the bishop. If Black takes on g3, hxg3 opens the h-file for your rook. [%cal Gf4g3,Gh1h7] [%csl Gg3]}
 7... O-O 8. Bd3 {Aim at h7. You are now in your London main line, with Ne5 and f4 to come. [%cal Gf1d3,Gd3h7,Gf3e5] [%csl Ge5]})
(1... e5 2. dxe5 {Take the pawn. Black is gambling a pawn on quick development. [%cal Gd4e5] [%csl Ge5]}
 2... Nc6 3. Nf3 {Defend the e5 pawn and develop. [%cal Gg1f3,Gf3e5] [%csl Ge5]}
 3... Qe7
 (3... d6 4. Bg5 {Develop with a hit on the queen. Black has to block or move it. [%cal Gc1g5,Gg5d8] [%csl Rd8]}
  4... Qd7 5. exd6 {Take. You stay a pawn up and open lines for your pieces. [%cal Ge5d6] [%csl Gd6]}
  5... Bxd6 6. Nc3 {Develop. Nb5 is coming to hit the d6 bishop. [%cal Gb1c3,Gc3b5] [%csl Rd6]}
  6... h6 7. Bh4 {Keep the bishop on its diagonal toward d8 instead of trading it. [%cal Gg5h4,Gh4d8] [%csl Gh4]}
  7... Nge7 8. Nb5 {Hit the d6 bishop. Trading it leaves Black with nothing for the pawn. [%cal Gc3b5,Gb5d6] [%csl Rd6]})
 4. Bf4 {Defend e5 a second time. [%cal Gc1f4,Gf4e5] [%csl Ge5]}
 4... Qb4+ 5. Bd2 {Block with the bishop. [%cal Gf4d2] [%csl Gd2]}
 5... Qxb2 6. Nc3 {Develop, and never Bc3 here: ...Bb4 pins it, and the queen gives mate on c1. [%cal Gb1c3,Rf8b4,Rb2c1] [%csl Rc1]}
 6... Bb4 7. Rb1 {Hit the queen. [%cal Ga1b1,Gb1b2] [%csl Rb2]}
 7... Qa3 8. Rb3 {Hit the queen again. It has to retreat, and your lead in development is huge. [%cal Gb1b3,Gb3a3] [%csl Ra3]}
 8... Qa5 9. e4 {Take the center. Bd3 and O-O follow, and the b-file belongs to your rook. [%cal Ge2e4,Gf1d3] [%csl Ge4]})
2. Bf4 Nf6 3. e3 e6 4. Nf3 Bd6 5. Bg3! {Keep the diagonal aimed at the center. An exchange will open your h-file, so Black has to weigh the trade. [%cal Gf4g3,Gh1h7]}
5... O-O
(5... Bxg3 6. hxg3 O-O 7. Bd3 c5 8. c3 Nc6 9. Nbd2
 {Use the open h-file as a threat. Support the center first because ...cxd4 can deprive your attacking knight of its anchor. [%cal Gh1h7,Rc5d4]})
6. Bd3 c5 7. c3 Nc6 8. Nbd2 b6 9. Ne5 {The d4 pawn anchors the knight. If the f6 knight exchanges it, check whether you can recapture with a pawn and gain space. [%cal Gd4e5,Ge5f7]}
9... Bb7 10. f4 {Support e5 again and clear f3 for the other knight. Assess ...cxd4 before committing the queen to h5. [%cal Gf4e5,Gd2f3,Rc5d4]} *

[Event "London: Answer c5 and Qb6 with Qb3"]
[Orientation "White"]

1. d4 d5 2. Bf4 c5 3. e3 Nc6 4. c3 Qb6 5. Qb3
{Defend b2 while offering a queen trade on your terms. The c3 pawn is needed to support d4 if Black exchanges on either flank. [%cal Gb3b2,Gc3d4]}
5... Qxb3
(5... c4 6. Qc2 {Keep the queen on the b1-h7 diagonal and keep b2 out of reach for the moment. [%cal Gb3c2,Gc2h7] [%csl Gc2]}
 6... Bf5 {Black attacks your queen, but the bishop on f5 has no defender. [%cal Rf5c2] [%csl Rf5]}
 7. Qxf5 {Take the bishop. Black can grab b2 and the a1 rook in return, but the queen ends up trapped in the corner. [%cal Gc2f5,Rb6b2] [%csl Gf5]}
 7... Qxb2 {Black goes for the rook. [%cal Rb6b2,Rb2a1] [%csl Ra1]}
 8. Qxd5 {Take a second pawn and centralize. Your queen now eyes b7 and c4, and ...Qxa1 shuts Black's queen in the corner. [%cal Gf5d5,Gd5b7,Gd5c4] [%csl Rb7,Rc4]}
 8... Qxa1 {Black wins the exchange, but the queen is now stuck behind your b1 knight. [%cal Rb2a1] [%csl Ya1]}
 9. Qb5 {Hit b7 and keep c4 in your sights. While the black queen is out of play in the corner, you collect pawns and develop with tempo. [%cal Gd5b5,Gb5b7,Gb5c4] [%csl Rb7,Ra1]})
6. axb3 cxd4 7. exd4 Bf5 8. b4 {The a-file is open for your rook. Gain queenside space before Black can put pressure on b3. [%cal Ga1a7,Gb4b5]}
8... e6 9. Nd2 {Develop while watching ...Nf6 and ...Nh5. Your extra queenside pawn is most useful when it can advance with support. [%cal Gd2b3]} *

[Event "London: Adjust to a kingside fianchetto"]
[Orientation "White"]

1. d4 Nf6 2. Bf4 g6 3. e3 Bg7 4. Nf3 O-O 5. Be2 d6
(5... d5 6. h3 c5 7. c3 Nc6 8. Nbd2
 {Against a fixed d5 pawn, keep your d4 strong and let h3 provide a retreat on h2 against ...Nh5. [%cal Gf4h2,Gc3d4]})
6. O-O Nbd7 7. h3 Qe8
(7... e5 8. Bh2 {Take the bishop out of attack while keeping the long diagonal. [%cal Gh2e5]}
 8... Re8 9. c4
 {Gain room for Nc3 and encourage Black to clarify the center. [%cal Gb1c3]})
8. c4 e5 9. Bh2 {Against ...e5, use the bishop's retreat and keep tension. If Black exchanges on d4, the e-file can be more valuable than a premature kingside attack. [%cal Gh2e5,Ge3d4]} *
""",
    },
    "middlegame_mastery_white": {
        "id": "middlegame_mastery_white",
        "title": "Middlegame Plans, Prophylaxis & Blunder-Check",
        "color": "white",
        "description": (
            "Step-by-step board lessons on quiet-move planning, Carlsbad minority attacks, "
            "worst-piece improvement, prophylaxis, and punishing loose pieces."
        ),
        "chapter_count": 4,
        "tags": ["middlegame", "strategy", "prophylaxis", "tactics"],
        "pgn": """
[Event "Carlsbad Minority Attack & Worst-Piece Improvement"]
[SetUp "1"]
[FEN "r1bqrnk1/pp2bppp/2p2n2/3p2B1/3P4/2NBPN2/PPQ2PPP/R4RK1 w - - 7 11"]

{The Exchange Queen's Gambit has left White two queenside pawns against three. Use yours to dislodge the c6 pawn, which holds up Black's center. [%cal Gc6d5,Gb2b4] [%csl Yc6]}
11. Rab1 {Put the a-rook behind the pawn you intend to push. Keep the f-rook free for central play if Black contests e4. [%cal Ga1b1,Gb2b4] [%csl Gb1]}
11... a6 {Black prepares ...axb5 to remove the lever and open the a-file. Decide who will recapture on b5 before pushing. [%cal Ra6b5] [%csl Yb5]}
(11... Ne4 {Black uses the time to occupy e4, where the knight attacks c3 and g5. Check the threats before advancing. [%cal Re4c3,Re4g5] [%csl Re4]}
 12. Bxe7 {Trade the attacked bishop for Black's bishop and make the queen commit to a square. [%cal Gg5e7] [%csl Ge7]}
 12... Qxe7 {The queen keeps e4 reinforced along the e-file. [%cal Ge7e4] [%csl Ye4]}
 13. b4 {Now start the pawn advance. The b-rook supports it, and the knight on c3 has the queen's protection. [%cal Gb2b4,Gc2c3] [%csl Gb4]}
 13... Bf5 {Black develops with another defender of e4, so the knight is staying for now. [%cal Gf5e4] [%csl Ye4]}
 14. Rfc1 {Add a rook behind the queen on the c-file. If Black exchanges on c3, the queen can recapture and face c6. [%cal Gf1c1,Gc2c3] [%csl Yc6]})
12. b4 {Gain space with the rook already behind the advance. The specific threat is b5, undermining c6. [%cal Gb2b4,Gb4b5] [%csl Gc6]}
12... Bd6 {Black points a bishop at h2. Check for a queen or knight joining it before spending another tempo on the wing. [%cal Rd6h2] [%csl Rh2]}
13. a4 {Prepare to replace the b5 pawn with the a-pawn when Black captures it. This keeps the lever alive. [%cal Ga2a4,Ga4b5] [%csl Gb5]}
13... Ng6 {The knight gains access to f4 and h4. The g5 bishop still keeps the other knight from moving freely because the queen is behind it. [%cal Rg6f4,Rg6h4,Gg5d8] [%csl Yf6]}
14. b5 {Attack both a6 and c6. Calculate ...axb5 axb5 and see that White still attacks c6. [%cal Gb4b5,Gb5c6] [%csl Rc6]}
14... axb5 {Black takes first and clears the a-file for the rook. [%cal Ga6b5,Ga8a1] [%csl Ya1]}
15. axb5 {Restore the lever. Now choose which black pawn you want to leave exposed after the next exchange. [%cal Ga4b5,Gb5c6] [%csl Gc6]}
15... Bd7 {The bishop guards c6 and gives Black a choice of recapture there. [%cal Gd7c6] [%csl Yc6]}
16. bxc6 {Remove the c-pawn. A pawn recapture gives you a backward c6 target, while a bishop recapture leaves an isolated d5 pawn. [%cal Gb5c6] [%csl Rc6,Rd5]}
16... bxc6 {Black restores a pawn to c6. Advancing it is hard because your d4 pawn controls c5. [%cal Gb7c6,Gd4c5] [%csl Rc6]}
(16... Bxc6 {The bishop is active, but the d5 pawn has lost its neighbor on both files. [%cal Gd7c6] [%csl Rd5]}
 17. Rfc1 {Put the f-rook behind the queen. Your other rook attacks b7, and the queen can move to open the c-file battery. [%cal Gf1c1,Gb1b7] [%csl Rb7,Rd5]})
17. Na4 {Improve the c3 knight before piling up on c6. From a4 it can jump to c5 or b6, hitting the bishop on d7. [%cal Gc3a4,Ga4c5,Ga4b6] [%csl Gc5,Gb6,Rc6]}
17... h6 {Black asks the bishop to decide and makes an escape square for the king. [%cal Rh6g5] [%csl Yh7]}
18. Bxf6 {Remove the knight that can play ...Ne4, then return to the queenside. [%cal Gg5f6] [%csl Ge4]}
18... Qxf6 {Black keeps the kingside pawn cover intact and brings the queen to a diagonal that attacks d4. [%cal Gd8f6,Rf6d4] [%csl Yd4]}
19. Nb6 {Jump to b6 and fork the a8 rook and the d7 bishop. Black has to give up the bishop or the exchange. [%cal Ga4b6,Gb6a8,Gb6d7] [%csl Ra8,Rd7]}
19... Rad8 {Black saves the rook and lets the bishop go. [%cal Ra8d8] [%csl Yd7]}
20. Nxd7 {Take the bishop. Now c6 has lost a defender and Black's light squares are weaker. [%cal Gb6d7] [%csl Gd7,Rc6]}
20... Rxd7 {Black recaptures with the rook. [%cal Rd8d7] [%csl Yd7]}
21. Rb6 {Attack c6 head on. This weak pawn is exactly what the minority attack was played to create. [%cal Gb1b6,Gb6c6,Gc2c6] [%csl Rc6]} *

[Event "Prophylaxis Before Attacking"]
[SetUp "1"]
[FEN "r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2PP1N2/PP3PPP/RNBQ1RK1 w - - 2 7"]

{Both kings have castled in the Italian. Before rerouting the b1 knight, ask how Black can interrupt the plan with ...Bg4, ...Na5, or ...d5. [%cal Rc8g4,Rc6a5,Rd6d5] [%csl Yg4,Ya5,Yd5]}
7. h3 {Cover g4 so Black cannot pin the f3 knight there without sacrificing. Keep an eye on ...Na5, which is still available. [%cal Gh3g4,Rc6a5] [%csl Gg4]}
7... a6 {Black gives the bishop a retreat and prepares ...b5 with tempo against c4. [%cal Ga6b5,Rb5c4] [%csl Yb5]}
(7... Na5 {The knight attacks the Italian bishop. Check where it can retreat while keeping a diagonal into the center. [%cal Ra5c4] [%csl Rc4]}
 8. Bb5 {Keep the bishop active and make Black spend a pawn move if they want it off this diagonal. [%cal Gc4b5] [%csl Gb5]}
 8... c6 {Black attacks the bishop again and prepares to contest d5. [%cal Rc6b5,Gc6d5] [%csl Yd5]}
 9. Ba4 {Retreat with a route to c2 now that your c-pawn has vacated c2. [%cal Gb5a4,Ga4c2] [%csl Gc2]}
 9... b5 {Gain another tempo on the bishop, at the cost of spending a third move on the queenside chase. [%cal Rb5a4] [%csl Ya4]}
 10. Bc2 {Tuck the bishop away. It can defend e4 once the d3 pawn advances or exchanges. [%cal Ga4c2,Gc2e4] [%csl Ge4]})
8. a4 {Control b5 and give the bishop a2 as a retreat. Black can still play ...b5, but it now needs more preparation. [%cal Ga2a4,Ga4b5] [%csl Gb5,Ga2]}
8... Ba7 {Black keeps the pressure on f2 and leaves c5 open for later play. [%cal Gc5a7,Ra7f2] [%csl Yf2]}
9. Re1 {Reinforce e4 and clear f1 for the knight. If Black opens the center with ...d5, your rook is already on the right file. [%cal Gf1e1,Ge1e4] [%csl Gf1]}
9... h6 {Black keeps a knight or bishop off g5 and waits to see where White commits the b1 knight. [%cal Gh6g5] [%csl Yg5]}
(9... d5 {Black challenges e4 before the knight tour. Handle the center first. [%cal Rd6d5,Rd5e4] [%csl Yd5]}
 10. exd5 {Exchange and take away the threat to e4. The rook now faces the e5 pawn. [%cal Ge4d5,Ge1e5] [%csl Re5]}
 10... Nxd5 {Black takes back with the knight, keeping the queen out of range of the c4 bishop. [%cal Gf6d5] [%csl Yd5]}
 11. Nbd2 {Develop while reinforcing f3. The queen knight can still head for f1 once you have checked ...Nf4 and ...Be6. [%cal Gb1d2,Gd2f3,Gd2f1] [%csl Gd2]})
10. Nbd2 {Start the tour with e4 covered and ...Bg4 discouraged. The knight also backs up f3 on its way through. [%cal Gb1d2,Gd2f1] [%csl Gf1]}
10... Re8 {Black reinforces e5 for a possible central opening. The queenside bishop still needs a route into play. [%cal Gf8e8,Ge8e5] [%csl Ye5]}
11. Nf1 {Use the square the rook vacated. The knight is one step away from attacking the kingside without abandoning e4. [%cal Gd2f1,Gf1g3] [%csl Gg3]}
11... b6 {Black chooses to develop the c8 bishop via b7, where it will look down the long diagonal. [%cal Gb7b6,Gc8b7] [%csl Yb7]}
12. Ng3 {Cover e4 and prepare Nf5. Before jumping, check whether Black can drive the knight out with ...g6. [%cal Gf1g3,Gg3e4,Gg3f5] [%csl Gf5]}
12... Bb7 {The bishop aims through c6 toward e4 once the c6 knight moves. That knight can redeploy with tempo later, so keep e4 defended. [%cal Gb7e4] [%csl Ye4]}
13. Nh4 {Bring the other knight toward f5 first. Jumping in at once with Nf5 lets Black trade it off with ...Ne7. With both knights aiming at f5, and Qf3 or Bxh6 ideas behind them, Black's kingside starts to creak. [%cal Gf3h4,Gh4f5,Gg3f5] [%csl Gf5,Rh6]} *

[Event "Good Knight vs Bad Bishop & Outpost Domination"]
[SetUp "1"]
[FEN "r2q1rk1/pp1bbppp/4p3/1N1pP1B1/3P4/8/PP3PPP/R2Q1RK1 w - - 0 1"]

{In this French-style structure the fixed d5 and e6 pawns restrict Black's light-squared bishop. Find what can still trade a knight on d6. [%cal Re7d6,Ge5d6] [%csl Gd6,Yd5,Ye6]}
1. Bxe7 {Trade the bishop that can take on d6. The remaining bishop has the wrong square color to challenge that outpost. [%cal Gg5e7] [%csl Ge7,Gd6]}
1... Qxe7 {Black recaptures with the queen, keeps both rooks, and covers d6. The queen is too valuable to swap for a protected knight there. [%cal Gd8e7,Re7d6] [%csl Yd6]}
2. Nd6 {Land on the square the e5 pawn supports. Black's c- and e-files offer no pawn that can evict this knight. It also controls c8 and f7. [%cal Gb5d6,Ge5d6,Gd6f7,Gd6c8] [%csl Gd6]}
2... Bc6 {Black looks for counterplay on the queenside and reinforces d5, but the bishop's diagonal toward e4 is blocked by its own pawn. [%cal Gd7c6,Gc6d5] [%csl Yd5]}
(2... b6 {Black protects a5 and c5 and keeps the bishop on d7. That leaves the open c-file available. [%cal Gb6a5,Gb6c5] [%csl Yc7]}
 3. Rc1 {Occupy the open file and eye c7. The knight controls c8, making it harder for Black to contest the file from there. [%cal Ga1c1,Gc1c7,Gd6c8] [%csl Gc7]})
3. f4 {Support e5 and prepare f5. The knight limits Black's queenside coordination while you build on the other wing. [%cal Gf2f4,Gf4e5,Gf4f5] [%csl Gf5]}
3... Rad8 {Black puts a rook opposite the knight and supports d5. If the rook takes on d6, the e5 pawn wins the exchange. [%cal Ra8d8,Rd8d6,Ge5d6] [%csl Yd6]}
(3... g6 {Black makes f5 harder to use and loosens the dark squares around the king. You can switch targets. [%cal Rg6f5] [%csl Yf6,Yh6]}
 4. Qb3 {Put pressure on d5 and b7 from the same square. Black's restricted bishop still has a pawn to keep defended. [%cal Gb3d5,Gb3b7] [%csl Rd5,Rb7]})
4. Rc1 {Take the open c-file first. Your knight on d6 covers c8, so Black cannot easily contest the file. The f5 break can wait until your pieces are ready for it. [%cal Ga1c1,Gc1c6,Gd6c8] [%csl Gc1,Rc6]}
4... f6 {Black strikes at e5, the pawn that holds your knight on d6. [%cal Rf7f6,Rf6e5] [%csl Re5]}
5. h3 {Give your king a safe square on h2 before the position opens. Once ...fxe5 comes, files and diagonals open near your king, and you want no checks to worry about. [%cal Gh2h3,Gg1h2] [%csl Gh2]} *

[Event "Blunder-Check & Punishing Loose Pieces"]
[SetUp "1"]
[FEN "2brr1k1/ppp2p1p/6p1/2nq4/5B2/1N6/PPPQ1PPP/R3R1K1 w - - 0 1"]

{Checks, captures, threats. The d5 queen has just one defender, the d8 rook, which also guards the back rank. Check Black's replies to your forcing candidates. [%cal Gd8d5,Ge1e8,Re8e1] [%csl Rd5,Yd8]}
1. Rxe8+ {Start with the check. Black must move the king to g7 or take back with the d8 rook. Calculate both replies. Grabbing the queen first with Qxd5 lets Black slip in ...Rxe1+ and win most of the material back. [%cal Ge1e8,Rd8e8,Rg8g7] [%csl Yg7,Rd5]}
1... Rxe8 {Take back with the d8 rook. Its move leaves the queen on d5 undefended. [%cal Rd8e8] [%csl Rd5]}
(1... Kg7 {Use the escape square and leave the rook on d8 under attack. Now check whether it has a useful defender. [%cal Rg8g7,Ge8d8] [%csl Rd8]}
 2. Rxd8 {Remove the rook with the rook you already brought to e8. If the queen takes back on d8, your own queen takes it. [%cal Ge8d8,Gd2d8] [%csl Rd8]}
 2... Qxd2 {Black trades queens instead of taking back on d8, the best way to limit the damage. [%cal Rd5d2] [%csl Yd2]}
 3. Bxd2 {Recapture with the bishop. You are a full rook up, and the bishop now covers the b4 and c3 squares. [%cal Gf4d2] [%csl Gd2]}
 3... Nxb3 {Black takes the knight that was attacking c5. [%cal Rc5b3] [%csl Yb3]}
 4. axb3 {Recapture and open the a-file for your rook. A rook up with no counterplay for Black. [%cal Ga2b3,Ga1a7] [%csl Ga7]})
2. Qxd5 {Take the queen with the a1 rook still available to answer ...Re1+. The difference is the order of the captures. [%cal Gd2d5,Ga1e1] [%csl Gd5]}
2... Ne6 {Save the c5 knight and attack the f4 bishop. Even a queen ahead, check what your opponent's last move threatens. [%cal Rc5e6,Re6f4] [%csl Rf4]}
(2... Re1+ {Black tries another check on the back rank. Recount the defenders of e1. [%cal Re8e1,Re1g1] [%csl Ye1]}
 3. Rxe1 {The a-rook answers the check and captures the last black rook. [%cal Ga1e1] [%csl Ge1]})
(2... Nxb3 {Black takes the knight on b3 to get something back for the queen. [%cal Rc5b3] [%csl Yb3]}
 3. Qxb3 {Recapture with the queen. It also hits b7 and f7, and you are a queen up. [%cal Gd5b3,Gb3b7,Gb3f7] [%csl Gb3]})
3. Be3 {Save the bishop and cover c5. With the forcing sequence over, keep your pieces and give the king room when you can. [%cal Gf4e3,Ge3c5,Gh2h3] [%csl Ge3]} *
""",
    },
    "defense_endgame_mastery_white": {
        "id": "defense_endgame_mastery_white",
        "title": "Active Defense & Essential 2000-Level Endgames",
        "color": "white",
        "description": (
            "Interactive board drills for active defense under attack, the Lucena bridge, "
            "Philidor defense, king activity, and converting winning endgames."
        ),
        "chapter_count": 3,
        "tags": ["defense", "endgame", "rook-endgames"],
        "pgn": """
[Event "Active Defense & Counterplay"]
[SetUp "1"]
[FEN "r1b2rk1/ppp2ppp/3bpn2/3p3q/3PP3/8/PPP1NPPP/RNBQ1RK1 w - - 0 1"]

{Black threatens ...Qxh2 mate because the bishop on d6 guards h2. Look for a move that defends and attacks at the same time. [%cal Rd6h2,Rh5h2] [%csl Rh2]}
1. e5 {The only good move. The pawn blocks the d6-h2 diagonal and forks the bishop and the f6 knight. Quiet defenses like Bf4 or Ng3 lose material. [%cal Ge4e5,Ge5d6,Ge5f6,Rd6h2] [%csl Ge5,Rd6,Rf6]}
1... Ng4 {Black saves the knight and renews the threat on h2, now with the knight helping the queen. [%cal Rf6g4,Rg4h2,Rh5h2] [%csl Rh2]}
(1... Bxe5 {Black gives up the bishop to remove the forking pawn. [%cal Rd6e5] [%csl Ye5]}
 2. dxe5 {Recapture. The d6 bishop is gone, so the mate on h2 is gone with it, and the pawn hits f6 again. [%cal Gd4e5,Ge5f6] [%csl Gh2,Rf6]}
 2... Qxe5 {Black grabs a second pawn, but a bishop for two pawns is a bad trade for Black. [%cal Rh5e5] [%csl Ye5]}
 3. Ng3 {Bring the knight to the kingside. It guards h5, f5 and e4, and opens the f1-a6 diagonal for your bishop. [%cal Ge2g3,Gg3h5,Gg3e4] [%csl Gg3]}
 3... Qd6 {The queen steps back to cover the center and the d-file. [%cal Re5d6] [%csl Yd6]}
 4. Re1 {Take the open e-file. The rook presses e6, and Black's c8 bishop is still stuck behind it. [%cal Gf1e1,Ge1e6] [%csl Re6]})
2. h3 {Kick the knight away from h2. The h3 pawn is guarded by g2, so ...Qxh3 is not possible. [%cal Gh2h3,Gh3g4,Gg2h3] [%csl Rg4]}
2... Nxe5 {Black gives up the knight for two pawns rather than retreat into a lost position. [%cal Rg4e5] [%csl Ye5]}
3. dxe5 {Take the knight. You win a piece for a pawn, and Black has to spend a move to win the second one. [%cal Gd4e5] [%csl Ge5]}
3... Qxe5 {Black wins a second pawn and points the queen and bishop at your king again. [%cal Rh5e5,Rd6h2] [%csl Yh2]}
4. Ng3 {Bring the knight to the kingside. It guards h5, f5 and e4, and frees e2 for your other pieces. [%cal Ge2g3,Gg3h5,Gg3f5] [%csl Gg3]}
4... Bc5 {The bishop switches to the a7-g1 diagonal and eyes f2. [%cal Rd6c5,Rc5f2] [%csl Yf2]}
5. Qf3 {The queen guards f2 and looks down the long diagonal at b7. [%cal Gd1f3,Gf3f2,Gf3b7] [%csl Gf2]}
5... Bd7 {Black develops the last minor piece and connects the rooks. [%cal Rc8d7] [%csl Yd7]}
6. Nc3 {Develop the last knight toward d5 and e4. You are a piece for two pawns up with a safe king, so calm development wins. [%cal Gb1c3,Gc3d5,Gc3e4] [%csl Gd5]} *

[Event "Rook Endgame Mastery: The Lucena Bridge"]
[SetUp "1"]
[FEN "1K1k4/1P6/8/8/8/8/r7/2R5 w - - 0 1"]

{White's pawn is one square from promotion, but its own king blocks it. Separate Black's king from the pawn and plan a shelter from rook checks. [%cal Gc1d1,Gd1d4] [%csl Gb7,Yb8,Gd4]}
1. Rd1+ {Check on the d-file to push the king away. Your king protects c7 and c8, so Black has to step toward the e-file. [%cal Gc1d1,Gd1d8,Gb8c7] [%csl Rc7,Rc8]}
1... Ke7 {Black stays as close as possible while leaving the d-file. Your king can move out now, but repeated checks would still spoil the escape. [%cal Rd8e7,Ra2c2] [%csl Ye7]}
2. Rd4 {Build the bridge before moving your king. From the fourth rank, the rook can meet a check on the b-file by moving to b4. [%cal Gd1d4,Gd4b4] [%csl Gd4,Gb4]}
2... Ra1 {Black puts the rook on the first rank, ready to switch files and check from behind. [%cal Ra2a1,Ra1c1] [%csl Yc1]}
3. Kc7 {Step off b8 while protecting the pawn and its promotion square. Black has to check or deal with promotion. [%cal Gb8c7,Gc7b7,Gc7b8] [%csl Gb8]}
3... Rc1+ {Black checks from behind to keep your king from standing beside the pawn. [%cal Ra1c1,Rc1c7] [%csl Rc7]}
(3... Rb1 {Black aims at b7 instead of checking. Your king already guards b8, so calculate the promotion. [%cal Ra1b1,Rb1b7,Gc7b8] [%csl Gb8]}
 4. Re4+ {Check first. Your king already covers d6, d7 and d8, so the black king has to step away to the f-file, further from the pawn. [%cal Gd4e4,Ge4e7] [%csl Re7]}
 4... Kf6 {Black steps aside and waits for a chance to check. [%cal Re7f6] [%csl Yf6]}
 5. b8=Q {Now promote. The king on c7 guards the new queen, so ...Rxb8 just loses the rook. [%cal Gb7b8,Gc7b8] [%csl Gb8]}
 5... Rc1+ {Black's last hope is a stream of checks. [%cal Rb1c1,Rc1c7] [%csl Rc7]}
 6. Kd7 {Walk toward e8. The queen on b8 covers the rook's checking squares on the eighth rank. [%cal Gc7d7,Gd7e8,Gb8d8] [%csl Ge8]}
 6... Rd1+ {Another check on the d-file. [%cal Rc1d1,Rd1d7] [%csl Rd7]}
 7. Ke8 {Hide on e8. The queen guards d8 and your rook on e4 blocks the e-file, so the checks are over and mate follows soon. [%cal Gd7e8,Gb8d8,Ge4e1] [%csl Ge8,Gd8]})
4. Kb6 {Stay beside the b-pawn and head toward the fourth-rank shelter. [%cal Gc7b6,Gb6b7] [%csl Gb6,Gb4]}
4... Rb1+ {Black checks on the b-file before your king can settle. [%cal Rc1b1,Rb1b6] [%csl Rb6]}
5. Kc6 {Use c6 as a stepping stone to b5. The black king is cut off from this route. [%cal Gb6c6,Gc6b5] [%csl Gc6,Gb5]}
5... Rc1+ {Black keeps checking, now on the c-file again. The rook has to follow your king across. [%cal Rb1c1,Rc1c6] [%csl Rc6]}
6. Kb5 {Reach the square that protects b4. Your rook can now block a b-file check without being lost. [%cal Gc6b5,Gb5b4,Gd4b4] [%csl Gb4]}
6... Rb1+ {Black tries one last check on the pawn's file. Look for a block your king can support. [%cal Rc1b1,Rb1b5] [%csl Rb5,Gb4]}
7. Rb4 {Shield the king with the rook. If Black trades on b4, your king can take and the pawn is free to promote. [%cal Gd4b4,Gb5b4,Gb7b8] [%csl Gb4,Gb8]}
7... Rxb4+ {Black exchanges on the bridge. The recapture removes the last source of checks. [%cal Rb1b4,Gb5b4] [%csl Yb4]}
8. Kxb4 {Take the rook. Black's king is too far from the promotion square. [%cal Gb5b4,Gb7b8] [%csl Gb8]}
8... Kd6 {Black heads toward the pawn, but the earliest arrival on c7 would take another move. [%cal Re7d6,Rd6c7] [%csl Yc7]}
9. b8=Q+ {Promote with check. The bridge bought the single move White needed to end the checks and advance the pawn. [%cal Gb7b8,Gb8d6] [%csl Gb8]} *

[Event "King Activity, Opposition & Passed Pawn Creation"]
[SetUp "1"]
[FEN "4k3/3r4/8/p3K3/1P2P3/8/8/3R4 w - - 0 1"]

{Compare the pawn ending after a rook trade with keeping rooks on. Count how many moves Black needs to catch an outside a-pawn. [%cal Gd1d7,Gb4a5] [%csl Ga5,Ye4]}
1. Rxd7 {Trade while you can still capture on a5. In the pawn ending, Black's king has to split its attention between two widely separated passers. Keeping rooks with Ra1 would let Black play ...axb4 and hold a drawn Philidor defense. [%cal Gd1d7,Gb4a5] [%csl Gd7,Ga5]}
1... Kxd7 {Black recaptures, but the king is too far from a5 to prevent White's next capture. [%cal Re8d7,Gb4a5] [%csl Ya5]}
2. bxa5 {Create the outside passed pawn. Your e-pawn is also passed, so the king can head for one while Black deals with the other. [%cal Gb4a5,Ga5a8,Ge4e8] [%csl Ga5,Ge4]}
2... Kc6 {Black heads toward a5 to stop the more distant pawn. Use the time to put your king ahead of the e-pawn. [%cal Rd7c6,Rc6b5,Ge5e6] [%csl Ge6]}
(2... Ke7 {Black stays on the kingside to stop the e-pawn. Look for a way around the block with your spare pawn moves. [%cal Rd7e7] [%csl Ye7,Ga5]}
 3. Kd5 {Approach the center from the side and threaten to reach e6. [%cal Ge5d5,Gd5e6] [%csl Ge6]}
 3... Kd7 {Black takes the opposition on the d-file. The single square between the kings, combined with White to move, lets Black deny a direct advance. [%cal Re7d7] [%csl Yd6]}
 4. a6 {Use a pawn tempo to give Black the move without moving your king. Black must step aside or let the a-pawn run. [%cal Ga5a6,Ga6a7] [%csl Ga6,Yd6]}
 4... Kc7 {Black turns back toward the outside passer. The e6 entry square is now available. [%cal Rd7c7,Rc7b8] [%csl Ge6]}
 5. Ke6 {Penetrate ahead of the e-pawn. Black cannot cover both promotion squares from one wing. [%cal Gd5e6,Ge4e8,Ga6a8] [%csl Ge8,Ga8]})
(2... Kc7 {Black heads for the a-pawn and leaves the e-pawn to your king. [%cal Rd7c7,Rc7b7,Rb7a6] [%csl Ya5]}
 3. Kd5 {Centralize first. From d5 your king supports the e-pawn and stays close to the queenside too. [%cal Ge5d5,Gd5e6] [%csl Gd5]}
 3... Kb7 {Black keeps walking toward a5. Count the race before you react. [%cal Rc7b7,Rb7a6,Ra6a5] [%csl Ra5]}
 4. e5 {Let the a-pawn go and run with the e-pawn. Black needs two moves to take on a5, and by then your pawn is already on e6, too far ahead to catch. [%cal Ge4e5,Ge5e8] [%csl Ge8]}
 4... Ka6 {Black takes the bait and keeps going after the a-pawn. [%cal Rb7a6,Ra6a5] [%csl Ya5]}
 5. e6 {Keep pushing. Black's king is now far away on the a-file. [%cal Ge5e6,Ge6e8] [%csl Ge8]}
 5... Kxa5 {Black wins the a-pawn, but that cost two moves. [%cal Ra6a5] [%csl Ya5]}
 6. e7 {One step from queening, and no black piece can reach e8. [%cal Ge6e7,Ge7e8] [%csl Ge8]}
 6... Kb6 {Too slow. [%cal Ra5b6] [%csl Yb6]}
 7. e8=Q {Promote. When the defending king chases one passer, the other one runs. [%cal Ge7e8] [%csl Ge8]})
3. Ke6 {Get ahead of your remaining pawn. Your king will control its path while the a-pawn draws Black away. [%cal Ge5e6,Ge6d7,Ge4e5] [%csl Ge6]}
3... Kb5 {Black threatens to capture a5. Check the race before spending a move to save it. [%cal Rc6b5,Rb5a5] [%csl Ra5]}
4. Kd6 {Let Black take the decoy and move the king off the e-file. From d6 you control e7 while leaving the pawn's path open. [%cal Ge6d6,Gd6e7,Ge4e5] [%csl Ge7]}
4... Kxa5 {Black removes one threat but ends up too far from the e-pawn. [%cal Rb5a5,Ge4e8] [%csl Ge8]}
5. e5 {Start the advance with your king already in front. Black cannot get close enough to take the pawn from the side. [%cal Ge4e5,Gd6e5] [%csl Ge5]}
5... Kb6 {Black heads for the promotion square by the shortest route available. [%cal Ra5b6,Rb6c7] [%csl Yc7]}
6. e6 {Advance under your king's protection. Black's king cannot cross through c7 while yours is on d6. [%cal Ge5e6,Gd6e6,Gd6c7] [%csl Ge6,Rc7]}
6... Kb7 {Black approaches from the seventh rank, but c7 is still covered. [%cal Rb6b7,Gd6c7] [%csl Rc7]}
7. e7 {Push straight away. Your king on d6 guards e7 and c7, so Black's king cannot cross over to stop the pawn. [%cal Ge6e7,Gd6e7,Gd6c7] [%csl Ge7,Rc7]}
7... Kb6 {Black has no way into the pawn's path. [%cal Rb7b6,Gd6c7] [%csl Rc7]}
8. e8=Q {Promote. The outside pawn bought the time for your king to escort the other passer. [%cal Ge7e8,Gd6e7] [%csl Ge8]} *
""",
    },
    "french_pirc_white": {
        "id": "french_pirc_white",
        "title": "French Chains, Active Exchange & the 150 Attack",
        "color": "white",
        "description": "Hold the French pawn chain with c3 and Nf3, break the symmetry in the Exchange French, and attack the Pirc and Modern with Be3, Qd2 and h4-h5.",
        "chapter_count": 3,
        "tags": ["French", "Pirc", "Modern", "150 Attack"],
        "pgn": """
[Event "French Advance: Hold d4 and play on the kingside"]
[Orientation "White"]

1. e4 e6 2. d4 {Take the full center while Black's e-pawn only reaches e6. [%cal Gd2d4,Ge4d5] [%csl Gd4,Ge4]}
2... d5 3. e5 {Grab space. Your chain points at the kingside, so that is where you will attack. Black will hit the base of the chain with ...c5. [%cal Ge5f6,Gd4e5] [%csl Ge5,Yd4]}
3... c5 {Black strikes at d4, the base of your chain. [%cal Rc5d4] [%csl Rd4]}
4. c3 {Support d4 with a pawn, so a trade on d4 is met by cxd4 and the chain stays whole. [%cal Gc3d4] [%csl Gd4,Gc3]}
4... Nc6 5. Nf3 {A second defender for d4. The knight also eyes g5 and e5 for later. [%cal Gf3d4,Gf3g5] [%csl Gd4]}
5... Qb6 {Now three black pieces hit d4, and the queen also eyes b2. [%cal Rb6d4,Rb6b2,Rc6d4] [%csl Rd4,Rb2]}
6. a3 {A calm answer. You prepare b4 to gain queenside space and push the c5 pawn away from d4. [%cal Ga3b4,Gb4c5] [%csl Gb4]}
(6. Be2 {The other main plan: develop, castle, and keep d4 covered by pieces. [%cal Gf1e2,Ge1g1] [%csl Gd4]}
 6... cxd4 7. cxd4 {Recapture with the pawn. Your chain stays whole and the c-file opens for your rook. [%cal Gc3d4,Gc1c8] [%csl Gd4]}
 7... Nh6 8. Nc3 {Develop and cover d5 and e4. [%cal Gc3d5,Gc3e4] [%csl Gd5]}
 8... Nf5 9. Na4 {The knight hits the queen and heads for c5. The c1 bishop stays home to guard b2. [%cal Ga4b6,Ga4c5] [%csl Rb6,Gd4]}
 9... Qa5+ 10. Bd2 {Block with a piece that also develops. [%cal Gc1d2,Ra5e1] [%csl Gd2]}
 10... Bb4 11. Bc3 {Block calmly. Trading dark bishops helps you, because the b4 bishop is Black's good bishop. [%cal Gd2c3,Gc3b4] [%csl Gc3]})
6... c4 {Black locks the queenside. The pressure on d4 is gone, so the fight moves to the kingside. [%cal Rc5c4] [%csl Gd4,Yc4]}
(6... Nh6 7. b4 {Gain space with tempo. The c5 pawn must decide, and your queenside expands. [%cal Gb4c5,Gb4b5] [%csl Gb4]}
 7... cxd4 8. cxd4 {Keep the chain. Your queenside pawns now control c5. [%cal Gb4c5,Gd4c5] [%csl Gc5]}
 8... Nf5 9. Bb2 {The bishop guards d4 a third time, so the knight on f5 achieves nothing there. [%cal Gb2d4,Gf3d4] [%csl Gd4]}
 9... Be7 10. Bd3 {Challenge the f5 knight, Black's best defender. Once it is gone, Black's kingside is thin. [%cal Gd3f5,Gd3h7] [%csl Rf5]})
7. Nbd2 {The knight covers b3 and c4 and keeps ...Na5-b3 out. Later it can reroute through f1 to g3. [%cal Gd2b3,Gd2c4,Gd2f1] [%csl Gb3]}
7... Na5 8. Be2 {A modest square. The bishop covers g4 and h5 and lets you castle. [%cal Ge2h5,Ge1g1] [%csl Gg1]}
8... Bd7 9. O-O {Castle before you attack. Your king is safe behind the f2, g2 and h2 pawns. [%cal Ge1g1,Gf1e1] [%csl Gg1]}
9... Ne7 10. Rb1 {Prepare b4. If Black answers b4 with ...cxb3 en passant, the b-file opens for your rook. [%cal Gb1b4,Gb2b4] [%csl Gb4]}
10... Nf5 11. Re1 {Protect e5 a second time and free f1 for the knight. [%cal Ge1e5,Gd2f1] [%csl Ge5,Gf1]}
11... h5 12. Nf1 {Bring the knight to g3 or e3, where it challenges f5. This is the kingside regroup the chain asks for. [%cal Gd2f1,Gf1g3,Gg3f5] [%csl Rf5,Gg3]} *

[Event "Exchange French: Break the symmetry"]
[Orientation "White"]

1. e4 e6 2. d4 {Build the two-pawn center first. [%cal Gd2d4] [%csl Gd4,Ge4]}
2... d5 3. exd5 {Release the tension on your terms. Your plan is to break the symmetry next move. [%cal Ge4d5,Gc2c4] [%csl Gd5]}
3... exd5 4. c4 {Break the symmetry at once. You accept an isolated pawn in return for open lines and quick development. [%cal Gc4d5,Gc4c5] [%csl Yd5]}
(4. Bd3 {The slower route to an imbalance: active bishops, then Re1 and Ne5. [%cal Gd3h7,Gf3e5] [%csl Ge5]}
 4... Bd6 5. Nf3 {Aim at e5, the square your pieces want. [%cal Gf3e5] [%csl Ge5]}
 5... Ne7 6. O-O {Castle first, then make Black react. [%cal Ge1g1] [%csl Gg1]}
 6... O-O 7. Bg5 {Pin the knight on e7 and make Black react. [%cal Gg5e7,Gd3h7] [%csl Ye7]}
 7... Bg4 8. Nbd2 {Defend the f3 knight so a trade on f3 does not hurt your pawns. [%cal Gd2f3] [%csl Gf3]}
 8... Nbc6 9. c3 {Give d4 a pawn guard and the queen the b3 square. [%cal Gc3d4,Gd1b3] [%csl Gd4]}
 9... Qd7 10. Re1 {The rook joins the pinned knight's file. Next, Qb3 tests b7, or Ne5 asks Black to trade. [%cal Ge1e7,Gf3e5,Gd1b3] [%csl Ge5,Ye7]})
4... Nf6
(4... Bb4+ 5. Nc3 {Block with a developing move. The knight also adds pressure on d5. [%cal Gc3d5,Rb4e1] [%csl Gc3]}
 5... Ne7 6. Nf3 {Develop and guard d4. [%cal Gf3d4] [%csl Gd4]}
 6... O-O 7. Bd3 {Develop toward the kingside. The bishop on d3 aims at h7 once the center opens. [%cal Gd3h7] [%csl Gh7]}
 7... dxc4 8. Bxc4 {Recapture. Your isolated pawn on d4 gives your pieces free squares on e5 and c5. [%cal Gd3c4,Gd4e5] [%csl Ge5,Gc5]}
 8... Nbc6 9. O-O {Castle and keep your pieces pointed at the center. [%cal Ge1g1,Gc4f7] [%csl Gg1]}
 9... Bg4 10. Be3 {Your isolated d4 pawn is guarded by bishop and knight. Next, h3 or Qb3 asks the g4 bishop where it is going. [%cal Ge3d4,Gf3d4,Gd1b3] [%csl Gd4]})
5. Nc3 {Pile up on d5. If Black takes on c4, your bishop recaptures and gains time. [%cal Gc3d5,Gc4d5] [%csl Yd5]}
5... Be7 6. Nf3 {Guard d4 and keep an eye on e5. [%cal Gf3d4,Gf3e5] [%csl Ge5]}
6... O-O 7. Be2 {Calm development first. The bishop recaptures on c4 only after Black spends a move there. [%cal Ge2c4,Ge1g1] [%csl Gc4]}
7... dxc4 8. Bxc4 {Recapture with a gain of time. The bishop now aims at f7. [%cal Ge2c4,Gc4f7] [%csl Gf7]}
8... c6 9. O-O {Castle before you go after the black king. [%cal Ge1g1] [%csl Gg1]}
9... Nbd7 10. Re1 {The rook backs up the e-file. With an isolated pawn your plan is piece activity, not a slow endgame. [%cal Ge1e7,Gf3e5] [%csl Ge5]}
10... Nb6 11. Bb3 {Keep the bishop on the diagonal to f7. Later it can swing to c2 and aim at h7. [%cal Gb3f7,Gb3c2,Gc2h7] [%csl Gf7]}
11... Nbd5 12. Ne5 {The knight lands on the outpost your d4 pawn guards. From e5 it eyes f7, d7 and c6. [%cal Gd4e5,Ge5f7,Ge5c6] [%csl Ge5]} *

[Event "150 Attack: Bh6, O-O-O and the h-pawn"]
[Orientation "White"]

1. e4 d6
(1... g6 2. d4 {Take the center with both pawns. [%cal Gd2d4] [%csl Gd4,Ge4]}
 2... Bg7 3. Nc3 {Defend e4 before the g7 bishop and ...Nf6 gang up on it. [%cal Gc3e4] [%csl Ge4]}
 3... d6 4. Be3 {Against the Modern the plan is the same: Be3, Qd2, f3, and the h-pawn. [%cal Ge3h6,Gh2h4] [%csl Gh6]}
 4... a6 5. Qd2 {Line up queen and bishop toward h6. [%cal Gd2h6,Ge3h6] [%csl Gh6]}
 5... b5 6. f3 {Protect e4, which ...Bb7 will soon attack. [%cal Gf3e4,Rb7e4] [%csl Ge4]}
 6... Nd7 7. h4 {With e4 protected by f3, use the h-pawn to break open g6. [%cal Gh4h5,Gf3e4] [%csl Gg6]}
 7... h5 8. Nh3 {The knight heads for g5, a hole created by ...h5. From there it eyes f7 and e6. [%cal Gh3g5,Gg5f7,Gg5e6] [%csl Gg5]}
 8... Bb7 9. Ng5 {The knight sits on g5 and Black cannot easily chase it. Castle long next and keep building. [%cal Gg5f7,Ge1c1] [%csl Gg5]})
2. d4 {Take the center. Black allows it and plans to attack it later. [%cal Gd2d4] [%csl Gd4,Ge4]}
2... Nf6 3. Nc3 {Defend e4 with a piece. Never let the f6 knight win this pawn. [%cal Gc3e4,Rf6e4] [%csl Ge4]}
3... g6 4. Be3 {The plan starts here: Be3 and Qd2, aiming for Bh6 to trade Black's g7 bishop. [%cal Ge3h6,Gd2h6] [%csl Gh6]}
4... Bg7 5. Qd2 {Connect the queen with the bishop. Bh6 is now one move away. [%cal Gd2h6,Ge3h6] [%csl Gh6]}
5... O-O 6. f3 {Protect e4 and stop ...Ng4 from hitting your e3 bishop. [%cal Gf3e4,Gf3g4] [%csl Gg4,Ge4]}
6... c6
(6... e5 7. d5 {Close the center. With the center locked, Black has no quick counterplay against your king. [%cal Gd4d5] [%csl Gd5,Ye5]}
 7... Nbd7 8. g4 {Gain space before Black can play ...f5. The g-pawn will kick the f6 knight. [%cal Gg2g4,Gg4g5] [%csl Gg5]}
 8... a6 9. h4 {Back up the g-pawn and prepare g5. [%cal Gh4g5,Gg4g5] [%csl Gg5]}
 9... h5 10. g5 {Kick the knight off f6. It must go to the edge. [%cal Gg5f6] [%csl Rf6]}
 10... Nh7 11. a4 {Take space first. With a4 in, ...b5 just loses a pawn to the a-pawn, the c3 knight and the f1 bishop, so Black has no quick way to open the side where your king will castle. [%cal Ga2a4,Gc3b5,Gf1b5] [%csl Gb5]})
7. O-O-O {Castle on the other side, so your pawns can storm Black's king without exposing yours. [%cal Ge1c1,Gh2h4] [%csl Gc1]}
7... b5 8. Bh6 {Trade off the g7 bishop. Without it, the dark squares around Black's king are weak. [%cal Ge3h6,Gh6g7] [%csl Rg7]}
8... Bxh6 9. Qxh6 {Your queen sits next to the king, and h7 is already a target. [%cal Gh6h7] [%csl Rh7]}
9... b4 10. Nce2 {The knight steps aside and keeps defending your king. Do not leave Black a free target on c3. [%cal Gc3e2] [%csl Ge2]}
10... Qa5 11. Kb1 {Guard a2 and step off the c-file before you push any kingside pawns. [%cal Gc1b1,Ra5a2] [%csl Gb1,Ga2]}
11... Be6 12. Nc1 {Defend first. The e6 bishop now guards a2, so Black threatens ...Qxa2+ followed by ...Qa1+ and ...Qxb2. The knight on c1 covers a2 and b3, and only then is your king safe enough to attack. [%cal Ge2c1,Gc1a2,Gc1b3,Ra5a2,Re6a2] [%csl Ga2,Gb3]}
12... Nbd7 13. h4 {Now the storm. h5 will attack g6 and open the h-file toward h7. [%cal Gh2h4,Gh4h5,Gh1h7] [%csl Rg6,Rh7]}
13... Kh8 {Black steps off the g-file and makes room for ...Rg8 to defend. [%cal Rg8h8,Rf8g8] [%csl Yh8]}
14. g4 {Bring the g-pawn too. g5 will kick the f6 knight, the only piece guarding h7. [%cal Gg2g4,Gg4g5,Gg5f6] [%csl Rf6,Rh7]} *
""",
    },
    "philidor_petrov_white": {
        "id": "philidor_petrov_white",
        "title": "Philidor, Petrov, Reti and the 1.e4 e5 Sidelines",
        "color": "white",
        "description": "Clamp the Philidor, punish the 2...f6, 2...d5 and 2...f5 gambits, play the c4 plan against the Petrov, and handle 1.Nf3 fianchetto structures.",
        "chapter_count": 3,
        "tags": ["Philidor", "Petrov", "Reti", "King's Indian Attack", "Gambits"],
        "pgn": """
[Event "Philidor and the 2...f6, 2...d5, 2...f5 sidelines"]
[Orientation "White"]

1. e4 e5
(1... b6 2. Nf3 {Develop and keep the center flexible. [%cal Gg1f3,Gd2d4] [%csl Gd4]}
 2... Bb7 3. Nc3 {Defend e4, which the b7 bishop attacks. [%cal Gb1c3,Gc3e4,Rb7e4] [%csl Ge4]}
 3... e6
 (3... g6 4. d4 {Take the full center. [%cal Gd2d4] [%csl Gd4,Ge4]}
  4... Bg7 5. Be3 {The 150 Attack plan: Be3, Qd2, castle long, then the h-pawn. [%cal Gc1e3,Gd1d2,Gh2h4] [%csl Gh6]}
  5... d6 6. Qd2 {Connect the queen and bishop toward h6. [%cal Gd1d2,Gd2h6] [%csl Gh6]}
  6... a6 7. O-O-O {Castle long, so your pawns can storm the other wing. [%cal Ge1c1] [%csl Gc1]}
  7... Nd7 8. h4 {Push the h-pawn at the fianchetto. h5 will pry open g6. [%cal Gh2h4,Gh4h5] [%csl Rg6]})
 4. d4 {Take the full center while Black is slow. [%cal Gd2d4] [%csl Gd4]}
 4... Bb4 5. Bd3 {Another defender for e4. [%cal Gf1d3,Gd3e4] [%csl Ge4]}
 5... Nf6 6. Qe2 {The queen guards e4 too, so the pin on c3 does not cost you the pawn. [%cal Gd1e2,Ge2e4] [%csl Ge4]}
 6... d5 7. exd5 {Open the center while your king can castle at once. [%cal Ge4d5] [%csl Gd5]}
 7... Qxd5 8. O-O {Castle. Black's queen in the center will be a target. [%cal Ge1g1] [%csl Gg1,Rd5]}
 8... Bxc3 9. bxc3 {Take back. You have the bishop pair, and the c3 pawn covers d4. [%cal Gb2c3,Gc3d4] [%csl Gd4]}
 9... Qh5 10. Ne5 {Unpin the knight. If Black trades queens, your bishops rule the ending. [%cal Gf3e5,Rh5e2] [%csl Ge5]})
(1... Nc6 2. Nf3 {Develop. If Black now plays ...e5, you are in your Italian. [%cal Gg1f3] [%csl Gd4,Ge5]}
 2... d6
 (2... d5 3. exd5 {Take. Black's queen has to recapture, and you develop with tempo. [%cal Ge4d5] [%csl Gd5]}
  3... Qxd5 4. Nc3 {Develop with tempo on the queen. [%cal Gb1c3,Gc3d5] [%csl Rd5]}
  4... Qa5 5. d4 {Take the center. [%cal Gd2d4] [%csl Gd4]}
  5... Bg4 6. Bb5 {Pin the c6 knight, so it cannot add pressure to d4. [%cal Gf1b5,Gb5c6,Gb5e8] [%csl Rc6]}
  6... e6 7. h3 {Ask the bishop. Taking on f3 gives you the bishop pair. [%cal Gh2h3,Gh3g4] [%csl Rg4]}
  7... Bh5 8. O-O {Castle. You are ahead in development, and Black's queen on a5 is exposed. [%cal Ge1g1] [%csl Ra5]})
 (2... Nf6 3. e5 {Kick the knight. It has no good square in the center. [%cal Ge4e5,Ge5f6] [%csl Rf6]}
  3... Ng4 4. d4 {Build the center. The knight on g4 is offside. [%cal Gd2d4,Gd4e5] [%csl Ge5]}
  4... d6 5. h3 {Hit the knight. If Black takes on e5 instead, hxg4 wins a piece. [%cal Gh2h3,Gh3g4] [%csl Rg4]}
  5... Nh6 6. Bb5 {Pin the c6 knight and threaten to double Black's pawns. [%cal Gf1b5,Gb5c6] [%csl Rc6]}
  6... a6 7. Bxc6+ {Take. After the recapture Black's queenside pawns are doubled. [%cal Gb5c6] [%csl Rc6]}
  7... bxc6 8. O-O {Castle. You have more space, and the h6 knight is far from the action. [%cal Ge1g1] [%csl Rh6]})
 3. d4 {Take the full center. [%cal Gd2d4] [%csl Gd4,Ge4]}
 3... Nf6 4. Nc3 {Defend e4. [%cal Gb1c3,Gc3e4,Rf6e4] [%csl Ge4]}
 4... Bg4 5. Be3 {Develop and protect d4 once more. [%cal Gc1e3,Ge3d4] [%csl Gd4]}
 5... e5 6. d5 {Gain space with tempo on the c6 knight. [%cal Gd4d5,Gd5c6] [%csl Rc6]}
 6... Ne7 7. Be2 {Unpin the knight and get ready to castle. [%cal Gf1e2,Ge1g1] [%csl Gf3]}
 7... c6 8. Bg5 {Pin the f6 knight. It is the piece that fights for d5. [%cal Ge3g5,Gg5f6] [%csl Rf6,Gd5]})
2. Nf3 {Develop with an attack on e5. Black's choice here decides the opening. [%cal Gf3e5] [%csl Re5]}
2... d6
(2... f6? 3. Nxe5! {Take the pawn. ...f6 took the knight's best square from Black and weakened the e8-h5 diagonal. [%cal Gf3e5,Gd1h5] [%csl Rh5,Re8]}
 3... Qe7
 (3... fxe5?? 4. Qh5+ {Check on the open diagonal. Black's king has to walk. [%cal Gd1h5,Gh5e8] [%csl Re8]}
 4... Ke7 5. Qxe5+ {Win the pawn back with check. [%cal Gh5e5,Ge5e7] [%csl Re7]}
 5... Kf7 6. Bc4+ {Bring another piece with check. [%cal Gc4f7] [%csl Rf7]}
 6... d5 7. Bxd5+ {Take the blocker, again with check. [%cal Gc4d5,Gd5f7] [%csl Rf7]}
 7... Kg6 8. h4 {The black king is out in the open. h4-h5 brings a pawn into the attack. [%cal Gh4h5,Gd5f7] [%csl Rg6]})
 4. Nf3 {Retreat to safety. You are a pawn up for now, and Black's queen must spend time to win it back. [%cal Ge5f3,Re7e4] [%csl Ge4]}
 4... Qxe4+ 5. Be2 {Block and develop. Black won the pawn back, but the queen is exposed and you will gain time against it. [%cal Gf1e2,Gb1c3] [%csl Re4]}
 5... Nc6 6. O-O {Castle, then Re1 and Nc3 hit the queen with tempo. Black has not started developing. [%cal Gf1e1,Gb1c3] [%csl Re4]})
(2... d5 3. exd5 {Take it. The extra pawn is solid if you meet ...e4 with Qe2. [%cal Ge4d5] [%csl Gd5]}
 3... e4 4. Qe2 {Pin the e-pawn to the king and attack it. [%cal Ge2e4,Ge2e8] [%csl Re4]}
 4... Nf6 5. d3 {Undermine e4. You keep the extra pawn and develop normally. [%cal Gd3e4] [%csl Re4]}
 5... Be7 6. dxe4 {Take the pawn. You stay a pawn up and your queen is free to move. [%cal Gd3e4] [%csl Gd5]}
 6... O-O 7. Nc3 {Develop and keep the pawn. Bg5 and O-O-O follow, with pressure on the e-file. [%cal Gc1g5,Ge1c1] [%csl Gd5]})
(2... f5 3. Nxe5 {Take the center pawn. ...f5 opened Black's king, and the h5-e8 diagonal can be used later. [%cal Gf3e5,Gd1h5] [%csl Re8]}
 3... Qf6 4. d4 {Defend the knight with a pawn and take the center. [%cal Gd4e5] [%csl Ge5]}
 4... d6 5. Nc4 {The knight is safe and eyes e3 and d6. Do not grab on f5 yet, develop first. [%cal Ge5c4,Gc4d6] [%csl Gc4]}
 5... fxe4 6. Nc3 {Develop with an attack on e4. [%cal Gc3e4] [%csl Re4]}
 6... Qg6 7. f3 {Open the f-file and finish development. Black's queen and king are both exposed. [%cal Gf3e4,Gf1f8] [%csl Re4]}
 7... exf3 8. Qxf3 {The queen joins with pressure on b7 and the f-file. Bd3 and O-O come next. [%cal Gf3b7,Gf3f8] [%csl Rb7]})
(2... Qf6 3. Bc4 {Develop with an eye on f7. The early queen will be a target. [%cal Gf1c4,Gc4f7] [%csl Rf7]}
 3... Bc5 4. Nc3 {Develop. Nd5 can come with a hit on the queen and c7. [%cal Gb1c3,Gc3d5] [%csl Gd5]}
 4... c6 5. O-O {Castle. Black's queen and bishop are out, and nothing else is. [%cal Ge1g1] [%csl Gg1]}
 5... d6 6. d4 {Open the center while Black's pieces are uncoordinated. [%cal Gd2d4,Gd4c5] [%csl Re5]}
 6... Bxd4 7. Nxd4 {Take back. The e5 pawn has to recapture, and lines open toward Black's king. [%cal Gf3d4] [%csl Gd4]}
 7... exd4 8. e5 {Hit the queen with the pawn. It has to move again while your pieces join the attack. [%cal Ge4e5,Ge5f6] [%csl Rf6]}
 8... Qg6 9. Bd3 {Hit the queen once more. [%cal Gc4d3,Gd3g6] [%csl Rg6]}
 9... Bf5 10. Bxf5 {Trade, then win back the d4 pawn with Qxd4. [%cal Gd3f5,Gd1d4] [%csl Rd4]})
3. d4 {Claim the center at once. Black's d6 pawn blocks the f8 bishop, so you gain space with no risk. [%cal Gd4e5,Gf3e5] [%csl Re5]}
(3. Bc4 {The bishop aims at f7. One careless answer runs into a famous trap. [%cal Gc4f7] [%csl Rf7]}
 3... Bg4
 (3... h6 4. d4 {Open the center. ...h6 was a slow move and you are ahead in development. [%cal Gd2d4,Gd4e5] [%csl Re5]}
  4... exd4
  (4... Nf6 5. dxe5 {Take. If the knight grabs e4, Qd5 hits f7 and the knight together. [%cal Gd4e5,Gd1d5] [%csl Rf7]}
   5... Nxe4 6. Qd5 {Threaten mate on f7 and attack the e4 knight. [%cal Gd1d5,Gd5f7,Gd5e4] [%csl Rf7,Re4]}
   6... Be6 7. Qxb7 {Black blocked the mate, so take b7 instead. The queen now hits the a8 rook. [%cal Gd5b7,Gb7a8] [%csl Ra8]}
   7... Bxc4 8. Qxa8 {Take the rook. You win a rook and a pawn for your bishop. [%cal Gb7a8] [%csl Ga8]})
  5. Nxd4 {Take back with the knight. It is strong in the center. [%cal Gf3d4] [%csl Gd4]}
  5... Nf6 6. Nc3 {Defend e4 and develop. [%cal Gb1c3,Gc3e4] [%csl Ge4]}
  6... Be7 7. Bf4 {Develop with pressure on d6. [%cal Gc1f4,Gf4d6] [%csl Rd6]}
  7... O-O 8. Qe2 {Get ready to castle long. The queen backs up e4. [%cal Gd1e2,Ge2e4,Ge1c1] [%csl Ge4]}
  8... Nc6 9. O-O-O {Castle long. Your g-pawn can now run at h6, the hook Black gave you. [%cal Ge1c1,Gg2g4,Gg4g5] [%csl Rh6]})
 4. Nc3 {Develop, and set the trap. The e5 pawn is defended only by d6. [%cal Gc3d5,Gf3e5] [%csl Re5]}
 4... g6? 5. Nxe5! {Offer your queen. If Black takes it, Bxf7+ and Nd5 is mate. [%cal Gf3e5,Gc4f7,Gc3d5] [%csl Rf7,Re7]}
 5... Bxd1 6. Bxf7+ {Check. The king has only one square. [%cal Gc4f7,Gf7e8] [%csl Re7]}
 6... Ke7 7. Nd5# {Legal's mate. Three minor pieces cover every square around the king. [%cal Gc3d5,Gf7e8,Ge5d7] [%csl Re7]})
3... Nf6
(3... exd4 4. Nxd4 {Recapture with the knight. It is strong in the center. [%cal Gf3d4,Gd4f5] [%csl Gd4]}
 4... Nf6 5. Nc3 {Defend e4 and develop. [%cal Gc3e4] [%csl Ge4]}
 5... Be7 6. Be2 {A quiet square. The bishop can later go to f3 to back up e4. [%cal Ge2f3,Gf3e4] [%csl Ge4]}
 6... O-O 7. O-O {Black gave up the center. Your e4 pawn and d4 knight give you space, and the d6 pawn is a fixed target. [%cal Gd4f5,Gd4b5] [%csl Rd6]}
 7... Re8 8. f4 {Gain more space and prepare e5. [%cal Gf4f5,Ge4e5] [%csl Ge5]}
 8... Bf8 9. Bf3 {Back up e4 and keep the long diagonal for later. Next comes Re1 or Qd3. [%cal Gf3e4,Gf3b7] [%csl Ge4]})
4. Nc3 {Develop and defend e4 before anything else. [%cal Gc3e4,Gc3d5] [%csl Ge4]}
4... Nbd7 5. Bc4 {Aim at f7. Black must watch for sacrifices there before castling. [%cal Gc4f7] [%csl Rf7]}
5... Be7 {The solid move order. Black gets ready to castle before touching the queenside.}
(5... c6? 6. dxe5 {Open the center while Black's king is still on e8. The d-file and the f7 square are both weak. [%cal Gd4e5,Gc4f7] [%csl Rf7]}
 6... Nxe5 7. Nxe5 {Trade knights. The d6 pawn has to take back on e5, and the d-file opens. [%cal Gf3e5] [%csl Re5]}
 7... dxe5 8. Bxf7+ {Take the pawn with check. If the king takes back, Qxd8 wins the queen on the open file. [%cal Gc4f7,Gd1d8] [%csl Rf7,Re8]}
 8... Ke7 9. Qxd8+ {Trade queens with check. Black's king cannot castle and you keep the extra pawn. [%cal Gd1d8] [%csl Gd8]}
 9... Kxd8 10. Be3 {Develop and take a7 and c5 from Black. A clean pawn up with the safer king. [%cal Gc1e3,Ge3a7] [%csl Ga7]})
6. O-O {Castle first. Black cannot free the position quickly, so there is no hurry. [%cal Ge1g1] [%csl Gg1]}
6... O-O 7. Re1 {Guard e4 before anything else. Black has no quick break, so you can play slowly. [%cal Ge1e4] [%csl Ge4]}
7... c6 8. a4 {Stop ...b5, so Black cannot chase your bishop off the a2-g8 diagonal. [%cal Ga4b5] [%csl Gb5]}
8... b6 9. Ba2 {Retreat before ...d5 or ...b5 hits the bishop. It still aims at f7. [%cal Gc4a2,Ga2f7] [%csl Gf7]}
9... a6 10. h3 {Take g4 from Black's pieces, so your f3 knight stays where it is. [%cal Gh3g4] [%csl Gg4]}
10... Bb7 11. Nh4 {Keep the tension in the center and head for f5, the hole in front of Black's king. [%cal Gf3h4,Gh4f5] [%csl Gf5]}
11... Re8 12. Nf5 {The knight lands on f5 and eyes g7, d6 and e7. Kicking it with ...g6 would weaken the dark squares around Black's king. [%cal Gh4f5,Gf5g7,Gf5d6] [%csl Gf5]}
12... Bf8 13. Bg5 {Pin the f6 knight. It is the main defender of h7 and d5, and your pieces now all point at the kingside. [%cal Gc1g5,Gg5f6] [%csl Rf6]} *

[Event "Petrov: The c4 plan and 5.Nc3"]
[Orientation "White"]

1. e4 e5 2. Nf3 {Develop with an attack on e5. [%cal Gf3e5] [%csl Re5]}
2... Nf6 3. Nxe5 {Take the pawn. Black usually kicks the knight back with ...d6. [%cal Gf3e5] [%csl Ge5]}
3... d6
(3... Nxe4? 4. Qe2 {Pin the knight on the e-file. It cannot simply leave. [%cal Ge2e4,Ge2e8] [%csl Re4]}
 4... Qe7
 (4... Nf6?? 5. Nc6+ {A discovered check from the queen, and the knight also hits the queen on d8. [%cal Ge2e8,Gc6d8] [%csl Rd8,Re8]})
 5. Qxe4 {Win back the piece. The knight on e5 is pinned, so defend it next. [%cal Ge2e4,Re7e5] [%csl Re5]}
 5... d6 6. d4 {Defend the pinned knight with a pawn. [%cal Gd4e5] [%csl Ge5]}
 6... dxe5 7. dxe5 {You are a pawn up with an easy game. Nc3 and Bf4 come next. [%cal Gd4e5] [%csl Ge5]})
4. Nf3 {Retreat to the best square. Do not play 4.Nxf7, which gives Black a strong attack. [%cal Ge5f3] [%csl Gf3]}
4... Nxe4 5. d4 {Build the classic center. Black's knight looks active, but c4 and Nc3 will chase it. [%cal Gd4d5] [%csl Ye4]}
(5. Nc3 {Trade knights and go for opposite-side castling. It is the sharpest answer. [%cal Gc3e4] [%csl Re4]}
 5... Nxc3 6. dxc3 {Take back with the d-pawn. The d-file opens for your queen and rook. [%cal Gd1d8] [%csl Gc3]}
 6... Be7 7. Be3 {Develop toward the queenside, where your king will go. [%cal Gc1e3,Ge1c1] [%csl Gc1]}
 7... Nc6 8. Qd2 {Connect the queen and get ready to castle long. [%cal Gd2d8,Ge1c1] [%csl Gc1]}
 8... Be6 9. O-O-O {Castle long and storm with h4 and g4. Black's king will be on the other side. [%cal Ge1c1,Gh2h4,Gg2g4] [%csl Gc1]}
 9... Qd7 10. Kb1 {Tuck the king away before attacking. Then Nd4 and h4. [%cal Gc1b1,Gf3d4] [%csl Gb1]})
5... d5 6. Bd3 {Develop with an eye on h7 and support the c4 break. [%cal Gd3h7,Gc2c4] [%csl Ge4]}
6... Nc6
(6... Bd6 7. O-O {Castle first and keep the c4 strike ready. [%cal Ge1g1] [%csl Gg1]}
 7... O-O 8. c4 {Hit d5, so the e4 knight loses its support. [%cal Gc4d5] [%csl Rd5,Re4]}
 8... c6 9. Nc3 {Challenge the e4 knight. [%cal Gc3e4] [%csl Re4]}
 9... Nxc3 10. bxc3 {Recapture toward the center. The b-file is now half open. [%cal Gb1b7] [%csl Gc3]}
 10... Bg4 11. cxd5 {Release the tension to open lines. [%cal Gc4d5] [%csl Gd5]}
 11... cxd5 12. Rb1 {The open b-file points straight at b7. [%cal Gb1b7] [%csl Rb7]})
7. O-O {Castle before you open the center with c4. [%cal Ge1g1,Gc2c4] [%csl Gg1]}
7... Be7 8. c4 {Undermine d5, the pawn that supports Black's central knight. [%cal Gc4d5] [%csl Rd5]}
8... Nb4 9. Be2 {Keep the bishop. Do not let the b4 knight trade it for nothing. [%cal Gd3e2] [%csl Rb4]}
9... O-O 10. Nc3 {Challenge e4 a second time. [%cal Gc3e4,Gc3d5] [%csl Re4]}
10... Bf5 11. a3 {Kick the b4 knight before it reaches c2 or d3. [%cal Ga3b4] [%csl Rb4]}
11... Nxc3 12. bxc3 {Your pawn center c3, c4 and d4 is now strong. [%cal Gc3d4,Gc4d5] [%csl Gd4,Gc4]}
12... Nc6 13. Re1 {Your rook takes the half-open e-file, and c4 pressure can win the d5 pawn later. [%cal Ge1e7,Gc4d5] [%csl Rd5]} *

[Event "Reti and 1.Nf3: Fianchetto plans and the e4 strike"]
[Orientation "White"]

1. Nf3 d5
(1... g6 2. e4 {Black offers you the center, so take it. Pawns on e4 and d4 give you space. [%cal Ge2e4,Gd2d4] [%csl Ge4,Gd4]}
 2... Bg7 3. d4 {Two pawns in the center. The g7 bishop now hits a wall. [%cal Gd4e5,Rg7d4] [%csl Gd4]}
 3... d6 4. Nc3 {Defend e4 and develop. [%cal Gc3e4] [%csl Ge4]}
 4... Nf6 5. Be2 {Simple development. The bishop guards your kingside and keeps f3 for the knight. [%cal Gf1e2,Ge1g1] [%csl Gg1]}
 5... O-O 6. O-O {A classical setup. Expand with h3 and Re1, then strike with e5 at the right moment. [%cal Ge4e5,Gf1e1] [%csl Ge5]})
(1... b6 2. e4 {Black's bishop will go to b7 to hit e4. Stake your claim first and defend it with pieces. [%cal Ge2e4,Rb7e4] [%csl Ge4]}
 2... Bb7 3. Nc3 {Defend e4 with a piece. [%cal Gc3e4,Rb7e4] [%csl Ge4]}
 3... e6 4. d4 {Take the full center while Black is slow. [%cal Gd4d5] [%csl Gd4]}
 4... Bb4 5. Bd3 {Another defender for e4. [%cal Gd3e4] [%csl Ge4]}
 5... Nf6 6. Qe2 {Your e4 pawn is held by bishop and queen. Castle next, so the c3 knight is no longer pinned to your king. [%cal Gd3e4,Ge2e4,Ge1g1] [%csl Ge4,Yc3]})
2. g3 {Fianchetto. From g2 your bishop will aim down the long diagonal at d5 and b7. [%cal Gf1g2,Gg2b7] [%csl Yd5]}
2... Nf6
(2... c6 3. Bg2 {Finish the fianchetto. [%cal Gg2d5] [%csl Yd5]}
 3... Bg4 4. O-O {Castle, then strike at d5 from the side. [%cal Ge1g1,Gc2c4] [%csl Gg1]}
 4... Nd7 5. c4 {Hit d5 from the side. The g2 bishop and the c-pawn work together. [%cal Gc4d5,Gg2d5] [%csl Rd5]}
 5... e6 6. cxd5 {Open the c-file for your rook. [%cal Gc4d5,Ga1c1] [%csl Gd5]}
 6... exd5 7. d3 {Keep e4 under control and open the c1 bishop. [%cal Gd3e4,Gc1e3] [%csl Ge4]}
 7... Ngf6 8. Nc3 {Develop and add pressure on d5. [%cal Gc3d5] [%csl Rd5]}
 8... Be7 9. Qb3 {Pressure b7. Then Be3 and a3, b4, b5 start a minority attack. [%cal Gb3b7,Gb2b4] [%csl Rb7]}
 9... Qb6 10. Be3 {Hit the queen. A trade on b3 opens the a-file for your rook. [%cal Ge3b6,Ga1a7] [%csl Rb6]})
3. Bg2 {The bishop is in place on the long diagonal. [%cal Gg2d5,Gg2b7] [%csl Yd5]}
3... e6 4. O-O {Castle early. The plan is slow, and your king is safe. [%cal Ge1g1] [%csl Gg1]}
4... Be7 5. d3 {The King's Indian Attack setup. You will push e4 and e5 to cramp Black. [%cal Gd3e4,Ge4e5] [%csl Ge4]}
5... O-O 6. Nbd2 {Support the e4 push with the knight. [%cal Gd2e4] [%csl Ge4]}
6... c5 7. e4 {Strike in the center. Black's queenside play is slower than your kingside play. [%cal Ge4d5,Ge4e5] [%csl Rd5]}
7... Nc6 8. Re1 {Support the e5 push. The rook also stands on the e-file in case Black takes. [%cal Ge1e5] [%csl Ge5]}
8... b5 9. e5 {Gain kingside space. The f6 knight must retreat, and your pieces can gather near Black's king. [%cal Ge4e5,Ge5f6] [%csl Ge5]}
9... Nd7 10. Nf1 {The knight heads for h2 and g4, or e3. This is the typical King's Indian Attack regroup. [%cal Gd2f1,Gf1h2,Gh2g4] [%csl Gg4]}
10... a5 11. h4 {The h-pawn makes room for the knight and supports Ng5 or h5. Your attack is faster. [%cal Gh4h5,Gf3g5] [%csl Gg5]} *
""",
    },
    "bishops_e5_sidelines_black": {
        "id": "bishops_e5_sidelines_black",
        "title": "Meeting the Bishop's Opening, Center Game, Vienna and Bird",
        "color": "black",
        "description": "Answer 2.Bc4 with ...Nf6 and ...d5, punish the Center Game and early queen sorties with tempo, and take the center with ...d5 against the Vienna, 1.e3 and 1.f4.",
        "chapter_count": 3,
        "tags": ["Bishop's Opening", "Center Game", "Vienna", "Bird", "Sidelines"],
        "pgn": """
[Event "Bishop's Opening: ...Nf6 and the ...d5 break"]
[Orientation "Black"]

1. e4 e5 {Meet 1.e4 with a pawn in the center of your own. [%cal Ge7e5] [%csl Ge5,Gd4]}
2. Bc4 Nf6 {Hit e4 at once. White must defend it with d3 or Nc3, or gambit it. [%cal Gf6e4] [%csl Re4]}
3. d3
(3. Nc3 Nxe4! {The fork trick. If White takes the knight, ...d5 forks bishop and knight. [%cal Gf6e4,Gd7d5] [%csl Rc4,Re4]}
 4. Nxe4 d5 {The fork. You win the piece back and keep the center. [%cal Gd5c4,Gd5e4] [%csl Rc4,Re4]}
 5. Bd3 dxe4 {Take the knight. Material is even, and your bishops are free. [%cal Gd5e4] [%csl Ge4]}
 6. Bxe4 Nd7 {Head for f6 to hit the bishop again. You have the bishop pair and an easy game. [%cal Gd7f6,Gf6e4] [%csl Re4]}
 7. Nf3 Nf6 {Kick the bishop and develop. Then ...Bd6 and ...O-O. [%cal Gf6e4,Gf8d6] [%csl Re4]})
3... c6 {Prepare ...d5. With pawns on c6, d5 and e5, you own the center. [%cal Gc6d5,Gd7d5] [%csl Gd5]}
(3... Nc6 {A second good plan: develop fast and hunt the c4 bishop with ...Na5. [%cal Gc6a5,Ga5c4] [%csl Rc4]}
 4. Nf3 Be7 {A solid square. The bishop guards your king and lets you castle. [%cal Gf8e7,Ge8g8] [%csl Gg8]}
 5. O-O O-O {Castle before you chase the bishop. [%cal Ge8g8] [%csl Gg8]}
 6. Re1 d6 {Protect e5 for good. Now the c6 knight is free to move. [%cal Gd6e5,Gc6a5] [%csl Ge5]}
 7. c3 Na5 {Hit the bishop. White must retreat, and you gain queenside space. [%cal Ga5c4] [%csl Rc4]}
 8. Bb5 a6 {Ask the bishop again. It is running out of squares. [%cal Ga6b5] [%csl Rb5]}
 9. Ba4 b5 {Gain space with tempo. [%cal Gb5a4] [%csl Ra4]}
 10. Bc2 c5 {Your queenside pawns gained time, and White's bishop is passive on c2. [%cal Gc5c4,Gb5b4] [%csl Gc5,Gb5]})
4. Nf3 d5 {Strike now. Your center is built, and the c4 bishop must move again. [%cal Gd5c4,Gd5e4] [%csl Rc4]}
5. Bb3 Bd6 {Protect e5 and get ready to castle. The bishop also eyes h2. [%cal Gd6e5,Gd6h2] [%csl Ge5]}
6. Nc3 dxe4 {Release the tension with gain of time. The f3 knight must move to keep material even. [%cal Gd5e4] [%csl Re4]}
7. Ng5 O-O {Castle. The f6 knight still covers e4, and your king is safe. [%cal Ge8g8] [%csl Gg8]}
8. Ngxe4 Nxe4 {Trade one pair of knights. Fewer white attackers come near your king. [%cal Gf6e4] [%csl Ge4]}
9. Nxe4 Bf5 {Develop with tempo on the e4 knight. If it takes on d6, your queen recaptures and joins the game, and your light bishop is already on a good diagonal. [%cal Gc8f5,Gf5e4] [%csl Re4]}
10. Nxd6 Qxd6 {Recapture with the queen. It is centralized, guards e5 and keeps an eye on the d-file. [%cal Gd8d6,Gd6e5] [%csl Ge5]}
11. O-O Nd7 {Develop the last minor piece. The knight can head for f6 or c5, and your rooks are ready to connect. [%cal Gb8d7,Gd7f6,Gd7c5] [%csl Gf6]}
12. Qf3 Be6 {Offer to trade White's best piece, the b3 bishop. Without it, nothing presses on f7 and your position is easy to play. [%cal Gf5e6,Ge6b3] [%csl Rb3]} *

[Event "Center Game and early queen sorties: Develop with tempo"]
[Orientation "Black"]

1. e4 e5 {Claim your share of the center. [%cal Ge7e5] [%csl Ge5]}
2. d4
(2. Qh5 Nc6 {Defend e5 and develop. Do not panic. [%cal Gc6e5] [%csl Ge5]}
 3. Bc4 g6 {Shut the queen out. Now f7 is safe and the queen must move again. [%cal Gg6h5,Rc4f7] [%csl Rh5]}
 4. Qf3 Nf6 {Develop and block the f-file, so the queen no longer sees f7. [%cal Gf6e4,Rf3f7] [%csl Gf7]}
 5. Ne2 Bg7 {The bishop finds the long diagonal and covers your king. [%cal Gg7b2,Gf8g7] [%csl Gg7]}
 6. Nbc3 d6 {Open the c8 bishop. It will hit the queen from g4. [%cal Gc8g4] [%csl Gg4]}
 7. d3 Bg4 {Hit the queen again. Every tempo White spends with the queen is one you spend developing. [%cal Gg4f3] [%csl Rf3]}
 8. Qg3 Be6 {Challenge the c4 bishop, White's only piece aimed at f7. Kicking the queen again with ...Nh5 would hang the g4 bishop to Qxg4. [%cal Gg4e6,Ge6c4] [%csl Rc4]})
(2. Qf3 Nc6 {Defend e5 and develop. As with Qh5, the early queen gives you targets. [%cal Gb8c6,Gc6e5] [%csl Ge5]}
 3. Bc4 Nf6 {Block the queen's line to f7. White was threatening Qxf7 mate. [%cal Gg8f6,Rf3f7,Rc4f7] [%csl Gf7]}
 4. c3 Na5 {Chase the c4 bishop. It is the piece that works with the queen against f7. [%cal Gc6a5,Ga5c4] [%csl Rc4]}
 5. Bb5 a6 {Ask the bishop again. It is running out of squares. [%cal Ga7a6,Ga6b5] [%csl Rb5]}
 6. Ba4 b5 {Gain space with tempo. [%cal Gb7b5,Gb5a4] [%csl Ra4]}
 7. Bc2 d5 {Strike in the center. White has spent five moves on the queen and the bishop, and your pieces are ready. [%cal Gd7d5,Gd5e4] [%csl Re4]}
 8. d3 c5 {Grab more space. Your pawns on b5, c5 and d5 cramp White, and the a5 knight can come back to c6. [%cal Gc7c5,Ga5c6] [%csl Gc5,Gd5]})
2... exd4 {Take. White's queen will recapture and become a target. [%cal Ge5d4] [%csl Rd4]}
3. Qxd4
(3. c3 d5! {Give the pawn back the right way. Opening the center helps the side that develops faster, and that is you. [%cal Gd7d5,Gd5e4] [%csl Re4]}
 4. exd5 Qxd5 {Recapture with the queen. White has no knight on c3 to chase it. [%cal Gd8d5,Gd5d4] [%csl Gd5]}
 5. cxd4 Nc6 {Develop with tempo on d4. [%cal Gc6d4] [%csl Rd4]}
 6. Nf3 Bg4 {Pin and pile on d4. [%cal Gg4f3,Gc6d4,Gd5d4] [%csl Rd4]}
 7. Be2 Bb4+ {Check, so White's knight has to block. [%cal Gb4e1] [%csl Re1]}
 8. Nc3 Bxf3 {Remove a defender of d4. [%cal Gg4f3,Gc6d4] [%csl Rd4]}
 9. Bxf3 Qc4 {The queen hits d4 and stops White from castling. [%cal Gc4d4,Gc4f1] [%csl Rd4,Rf1]})
3... Nc6 {Develop with tempo on the queen. [%cal Gc6d4] [%csl Rd4]}
4. Qe3 Nf6 {Develop and hit e4. Your pieces come out faster than White's. [%cal Gf6e4] [%csl Re4]}
5. Nc3 Bb4 {Pin the knight that defends e4. [%cal Gb4c3,Gf6e4] [%csl Re4]}
6. Bd2 O-O {Castle first. Your king is safe, and the rook is ready for e8. [%cal Ge8g8,Gf8e8] [%csl Gg8]}
7. O-O-O Re8 {Line up on the e-file. White's queen and the e4 pawn stand on your rook's file. [%cal Ge8e3,Ge8e4] [%csl Re4,Re3]}
8. Bc4 d6 {Defend calmly and open your c8 bishop. The e4 pawn is still the target. [%cal Gc8g4,Ge8e4] [%csl Re4]}
9. f3 Ne5 {Centralize the knight with tempo on the c4 bishop. It also eyes d3 and f3, and chasing the bishop with ...Na5 would put the knight on the rim. [%cal Gc6e5,Ge5c4,Ge5d3] [%csl Rc4]}
10. Bb3 a5 {White castled long, so your queenside pawns become attackers. ...a4 threatens to trap or chase the b3 bishop. [%cal Ga7a5,Ga5a4,Ga4b3] [%csl Rb3]}
11. a4 c6 {Prepare ...b5 to open lines against White's king, and take d5 under control as well. [%cal Gc7c6,Gb7b5,Gc6d5] [%csl Gb5]}
12. Nge2 b5 {Strike. The pawn storm opens files toward c1 while every one of your pieces is already developed. [%cal Gb7b5,Gb5a4,Gb5c4] [%csl Rc1]} *

[Event "Vienna, 1.e3 and 1.f4: Take the center with ...d5"]
[Orientation "Black"]

1. e4
(1. f4 d5 {Against the Bird, take the e4 square that White wants. [%cal Gd5e4] [%csl Ge4]}
 2. Nf3 Nf6 {Develop and add more control of e4. [%cal Gf6e4] [%csl Ge4]}
 3. e3 g6 {Fianchetto. From g7 the bishop will aim along the long diagonal at White's queenside. [%cal Gf8g7,Gg7b2] [%csl Gg7]}
 4. Be2 Bg7 {Finish the fianchetto. [%cal Gf8g7,Gg7b2] [%csl Gg7]}
 5. O-O O-O {Castle early. White's attack will come on the kingside, so be ready. [%cal Ge8g8] [%csl Gg8]}
 6. d3 c5 {Gain queenside space. White's plan is a kingside attack, so play where White is not. [%cal Gc5c4,Gg7b2] [%csl Gc5]}
 7. Qe1 d4 {Clamp e3 and cramp the b1 knight and c1 bishop. [%cal Gd4e3,Gd4c3] [%csl Re3]}
 8. e4 Nc6 {Develop and support the d4 pawn. ...Nd7-c5 and ...b5 are your next steps. [%cal Gc6d4,Gb7b5] [%csl Gd4]})
(1. e3 e5 {Take the center. Against a quiet first move, put pawns on e5 and d5. [%cal Ge7e5,Gd7d5] [%csl Ge5]}
 2. d4 exd4 {Trade in the center to open lines for your pieces. [%cal Ge5d4] [%csl Rd4]}
 3. exd4 d5 {Hold the center square and free your c8 bishop. [%cal Gc8g4] [%csl Gd5]}
 4. Nf3 Nf6 {Develop the knight to its best square. [%cal Gf6e4] [%csl Ge4]}
 5. Bd3 Bd6 {Mirror White's setup. The bishop eyes h2. [%cal Gd6h2] [%csl Rh2]}
 6. O-O O-O {Castle. The position is balanced and easy to play. [%cal Ge8g8] [%csl Gg8]}
 7. Bg5 Bg4 {Mirror the pin. You are fully equal and can follow with ...Nbd7 and ...c6. [%cal Gg4f3] [%csl Rf3]}
 8. Nbd2 Nbd7 {Develop the last minor piece. [%cal Gb8d7,Gd7f6] [%csl Gd7]}
 9. c3 c6 {A solid triangle. Your queen can go to c7 and your rook to e8. [%cal Gd8c7,Gf8e8] [%csl Gd5]})
1... e5 {Stake your claim in the center. [%cal Ge7e5] [%csl Ge5]}
2. Nc3
(2. d3 Nc6 {Develop. Against a quiet d3, plan ...Nf6 and then ...d5. [%cal Gb8c6,Gd7d5] [%csl Gd5]}
 3. Nf3
 (3. c3 Nf6 {Develop and hit e4. [%cal Gg8f6,Gf6e4] [%csl Re4]}
  4. Nf3 d5 {Take the center. White's c3 and d3 are too slow to punish it. [%cal Gd7d5,Gd5e4] [%csl Re4]}
  5. Nbd2 Bd6 {Develop and guard e5. [%cal Gf8d6,Gd6e5] [%csl Ge5]}
  6. Be2 O-O {Castle. Your center is more active than White's. [%cal Ge8g8] [%csl Gg8]}
  7. O-O a5 {Gain queenside space and stop b4. [%cal Ga7a5,Ga5b4] [%csl Gb4]})
 3... Nf6 {Develop and hit e4. [%cal Gg8f6,Gf6e4] [%csl Re4]}
 4. Be2 d5 {Strike in the center. White's setup is passive, so take the space. [%cal Gd7d5,Gd5e4] [%csl Re4]}
 5. exd5 Nxd5 {Recapture with the knight. It sits in the center and your bishops are free. [%cal Gf6d5] [%csl Gd5]}
 6. O-O Bd6 {Guard e5 and point the bishop at White's kingside. [%cal Gf8d6,Gd6e5,Gd6h2] [%csl Ge5]}
 7. Re1 O-O {Castle. Your e5 pawn is guarded twice. [%cal Ge8g8] [%csl Gg8,Ge5]}
 8. c3 Re8 {Face White's rook on the e-file and guard e5 a third time. [%cal Gf8e8,Ge8e5] [%csl Ge5]})
2... Nf6 {Develop and put pressure on e4. If White pushes f4 next, ...d5 hits the center at once. [%cal Gf6e4,Gd7d5] [%csl Re4]}
3. f4 d5! {Answer the flank attack with a central strike. ...d5 is the rule against an early f4. [%cal Gd7d5,Gd5e4] [%csl Re4]}
4. fxe5
(4. exd5 Nxd5 {Recapture and centralize. [%cal Gf6d5] [%csl Gd5]}
 5. fxe5 Nxc3 {Trade first, so White's pawns are broken. [%cal Gd5c3] [%csl Rc3]}
 6. bxc3 Qh4+ {Check. White must weaken the king. [%cal Gd8h4,Gh4e1] [%csl Re1]}
 7. Ke2 Bg4+ {Check with a developing move. [%cal Gg4e2] [%csl Re2]}
 8. Nf3 Nc6 {Develop with a pin. Your pieces swarm the king in the center. [%cal Gc6e5,Gg4f3] [%csl Re2]})
4... Nxe4 {Your knight is the strongest piece on the board. It sits in the center and hits c3. [%cal Gf6e4,Ge4c3] [%csl Ge4]}
5. Nf3 Be7 {Develop and prepare to castle. [%cal Gf8e7,Ge8g8] [%csl Gg8]}
6. d4 O-O {King safety first. Then the f-pawn supports your knight. [%cal Ge8g8,Gf7f5] [%csl Gg8]}
7. Bd3 f5 {Support the knight with a pawn. If White takes en passant, your bishop and rook gain the open f-file. [%cal Gf5e4,Gf8f1] [%csl Ge4]}
8. exf6 Bxf6 {Recapture and point the bishop at d4. [%cal Gf6d4] [%csl Rd4]}
9. O-O Nc6 {More pressure on d4. Then ...Bg4 pins the knight that defends it. [%cal Gc6d4,Gc8g4] [%csl Rd4]} *
""",
    },
    "ruy_lopez_black": {
        "id": "ruy_lopez_black",
        "title": "Ruy Lopez for Black: Closed, Exchange and Sidelines",
        "color": "black",
        "description": "Meet 3.Bb5 with the Morphy Defense: the Chigorin plan in the Closed Ruy, the bishop pair in the Exchange, and active setups against the quiet sidelines.",
        "chapter_count": 3,
        "tags": ["Ruy Lopez", "Closed Ruy", "Exchange Ruy", "Anti-Marshall"],
        "pgn": """
[Event "Closed Ruy Lopez: The Chigorin plan and the Anti-Marshall"]
[Orientation "Black"]

1. e4 e5 2. Nf3 Nc6 {Defend e5 and develop toward the center. [%cal Gc6e5,Gc6d4] [%csl Ge5]}
3. Bb5 a6 {Ask the bishop a question right away. White has to choose between trading on c6 and keeping the bishop with Ba4. [%cal Ga6b5] [%csl Rb5]}
4. Ba4 Nf6 {Develop and hit e4. Your knight now covers d5 and e4, the two central squares White wants most. [%cal Gf6e4,Gf6d5] [%csl Re4]}
5. O-O Be7 {Calm development. The bishop clears the way for castling and guards the f6 knight against a later pin. [%cal Gf8e7,Ge8g8] [%csl Gg8]}
6. Re1 b5 {Now the rook defends e4, so Bxc6 followed by Nxe5 is a real threat. Push the bishop away before it can take on c6. [%cal Gb7b5,Gb5a4] [%csl Re5]}
7. Bb3 d6 {Support e5 with a pawn, so your c6 knight is free to move. The c8 bishop can now see g4. [%cal Gd6e5,Gc8g4] [%csl Ge5]}
(7... O-O {The Anti-Marshall move order. Castle first and keep the d5 break in reserve. [%cal Ge8g8,Gd7d5] [%csl Gg8]}
 8. a4 Bb7 {Develop and aim at e4. Your a6 pawn already guards b5, so there is no need to answer a4 with a pawn move. [%cal Gb7e4,Ga6b5] [%csl Gb5]}
 9. d3 d6 {Support e5 with a pawn. Now the c6 knight is free to jump to a5 and chase the Spanish bishop. [%cal Gd6e5,Gc6a5] [%csl Ge5]}
 10. Nc3 Na5 {Hunt the bishop. Trading it off removes White's best attacker of f7. [%cal Ga5b3] [%csl Rb3]}
 11. Ba2 b4 {Gain space with tempo. The c3 knight has to leave the center. [%cal Gb5b4,Gb4c3] [%csl Rc3]}
 12. Ne2 c5 {Claim d4 with a pawn and give your knight the c6 square back. White's knight on e2 has no good central square. [%cal Gc5d4,Ga5c6] [%csl Gd4]})
8. c3 O-O {Castle before doing anything in the center. Your king is safe and the rook can come to e8 later. [%cal Ge8g8,Gf8e8] [%csl Gg8]}
9. h3
(9. d4 Bg4 {White skipped h3, so pin the f3 knight. It is the piece that defends d4. [%cal Gg4f3,Gf3d4] [%csl Rd4]}
 10. Be3 exd4 {Trade in the center. The c-file opens, and your knight gets a route to c4. [%cal Ge5d4,Gc6a5] [%csl Gc4]}
 11. cxd4 Na5 {Chase the bishop. From a5 the knight is heading for c4. [%cal Ga5b3,Ga5c4] [%csl Gc4]}
 12. Bc2 Nc4 {The knight hits e3 and b2 at once. White has to move the dark bishop again. [%cal Gc4e3,Gc4b2] [%csl Re3,Rb2]})
9... Na5 {The Chigorin plan. Chase the Spanish bishop off its diagonal and clear the way for your c-pawn. [%cal Ga5b3,Gc7c5] [%csl Rb3]}
10. Bc2 c5 {Now the pawn is free. It fights for d4 and gives you space on the queenside. [%cal Gc5d4,Gc5c4] [%csl Gd4]}
11. d4 Qc7 {The queen defends e5 and lines up on the c-file, where the fight will open. [%cal Gc7e5,Gc7c2] [%csl Ge5]}
12. Nbd2 cxd4 {Open the c-file before White can close the center with d5. After the recapture your queen faces the c2 bishop, and your rooks want c8. [%cal Gc5d4,Gf8c8] [%csl Rc2]} *

[Event "Exchange Ruy Lopez: Hold e5 and play with the bishops"]
[Orientation "Black"]

1. e4 e5 2. Nf3 Nc6 {Defend e5 and develop toward the center. [%cal Gc6e5,Gc6d4] [%csl Ge5]}
3. Bb5 a6 {Ask the bishop a question right away. If White trades on c6, you get the two bishops. [%cal Ga6b5] [%csl Rb5]}
4. Bxc6 dxc6 {Recapture with the d-pawn. It opens the d-file and frees your c8 bishop, and the two bishops are your long-term trump. [%cal Gd8d1,Gc8g4] [%csl Gc8,Gf8]}
5. O-O
(5. d4 exd4 {Trade in the center. The queen trade that follows leaves you with the bishop pair in an open position. [%cal Ge5d4] [%csl Rd4]}
 6. Qxd4 Qxd4 {Trade queens at once. White hoped for a quick attack, and without queens your bishops matter more. [%cal Gd8d4] [%csl Gd4]}
 7. Nxd4 Bd7 {Develop and get ready to castle long. Your king belongs on c8 in this ending, guarding the queenside pawns. [%cal Ge8c8,Gd7c8] [%csl Gc8]}
 8. Be3 O-O-O {Castle long. The king guards c7 and your rook takes the open d-file at once. [%cal Ge8c8,Gd8d4] [%csl Rd4]}
 9. Nd2 Ne7 {Bring the knight around to g6, where it watches e5 and f4. [%cal Gg8e7,Ge7g6] [%csl Gg6]}
 10. O-O-O Ng6 {The knight arrives. Next the f8 bishop comes to d6 and your development is complete. [%cal Gg6e5,Gf8d6] [%csl Ge5]}
 11. Rhe1 Bd6 {Every piece is out. Your bishops point at both wings, and that is what you play for in this ending. [%cal Gd6h2,Gd7h3] [%csl Gd6]})
(5. Nc3 f6 {Same idea as against castling. Hold e5 with a pawn and keep your structure solid. [%cal Gf6e5] [%csl Ge5]}
 6. d4 exd4 {Take, so White cannot open the center with dxe5 while your king is still on e8. [%cal Ge5d4] [%csl Rd4]}
 7. Qxd4 Qxd4 {Trade the queens. White's lead in development counts for much less without them. [%cal Gd8d4] [%csl Gd4]}
 8. Nxd4 c5 {Kick the knight out of the center with tempo. [%cal Gc5d4] [%csl Rd4]}
 9. Nde2 Be6 {Develop and prepare to castle long. On e6 the bishop leaves the d-file open, so your rook arrives there with pressure. [%cal Gc8e6,Ge8c8,Gd8d1] [%csl Gc8]}
 10. Be3 O-O-O {Castle long. The rook takes the open d-file, and White can no longer castle queenside through d1. [%cal Ge8c8,Gd8d1] [%csl Gd1]}
 11. f3 b6 {Support the c5 pawn and give your king a safe home on b7. Next come ...Ne7 and ...Kb7. [%cal Gb7b6,Gb6c5,Gc8b7] [%csl Gc5]})
5... f6 {Defend e5 with a pawn, so you never have to worry about Nxe5. Your bishops will do the attacking later. [%cal Gf6e5] [%csl Ge5]}
6. d4 exd4 {Take on d4. If you keep the pawn on e5, dxe5 opens lines for White's rooks while your king is still in the middle. [%cal Ge5d4] [%csl Rd4]}
7. Nxd4 c5 {Kick the knight from the center with tempo. Your doubled pawns now control d4 and b4. [%cal Gc5d4,Gc5b4] [%csl Rd4]}
8. Nb3 Qxd1 {Trade queens. The ending suits your bishop pair, and White's extra kingside pawn is slow to matter without queens. [%cal Gd8d1] [%csl Gd1]}
9. Rxd1 Bg4 {Develop with tempo on the d1 rook. White usually answers f3, which takes the best square from the knight. [%cal Gg4d1] [%csl Rd1]}
10. f3 Be6 {Drop back to e6, where the bishop eyes the b3 knight and guards your queenside pawns. [%cal Ge6b3,Ge6c4] [%csl Rb3]}
11. Nc3 Bd6 {Develop the last minor piece. The bishop covers e5 and c7, and your king can walk to f7. [%cal Gd6e5,Ge8f7] [%csl Ge5]}
12. Be3 b6 {Hold the c5 pawn with a pawn. Now your bishops are free to move without guarding anything. [%cal Gb6c5] [%csl Gc5]} *

[Event "Ruy Lopez sidelines: 5.d3, 5.Nc3 and 5.Qe2"]
[Orientation "Black"]

1. e4 e5 2. Nf3 Nc6 {Defend e5 and develop toward the center. [%cal Gc6e5,Gc6d4] [%csl Ge5]}
3. Bb5 a6 {Ask the bishop a question right away. [%cal Ga6b5] [%csl Rb5]}
4. Ba4 Nf6 {Develop and hit e4. Against the slow sidelines, this knight does a lot of work. [%cal Gf6e4,Gf6d5] [%csl Re4]}
5. d3
(5. Nc3 b5 {Same idea as against d3. Push the bishop back before you develop. [%cal Gb7b5,Gb5a4] [%csl Ra4]}
 6. Bb3 Be7 {Here e7 is better than c5. White's knight is ready for Nd5, and you want the f6 knight well protected. [%cal Gf8e7,Ge7f6] [%csl Gf6]}
 7. d3 d6 {Support e5 and open the c8 bishop. [%cal Gd6e5,Gc8g4] [%csl Ge5]}
 8. a3 O-O {Castle. White's a3 keeps a retreat square for the bishop, so there is no need to rush b4. [%cal Ge8g8,Gf8e8] [%csl Gg8]}
 9. Nd5 Na5 {Do not worry about the knight on d5. Chase the bishop, so any trades happen on your terms. [%cal Ga5b3] [%csl Rb3]}
 10. Nxe7+ Qxe7 {Recapture with the queen. It still guards e5 and the f6 knight. [%cal Ge7e5,Ge7f6] [%csl Ge5]}
 11. Ba2 c5 {Gain space and keep White's d-pawn from reaching d4. Your c8 bishop is ready for e6. [%cal Gc5d4,Gc8e6] [%csl Gd4]}
 12. O-O Be6 {Offer the bishop trade. Without the Spanish bishop, White has nothing aimed at f7, and fxe6 would open the f-file for your rook. [%cal Ge6a2,Gf8f1] [%csl Ra2]})
(5. Qe2 b5 {Kick the bishop first, as in every sideline. [%cal Gb7b5,Gb5a4] [%csl Ra4]}
 6. Bb3 Bc5 {With the queen on e2, White is slow to play d4, so the bishop takes the active c5 square. [%cal Gc5f2] [%csl Rf2]}
 7. c3 d6 {Support e5 before White's d4 can hit it. [%cal Gd6e5] [%csl Ge5]}
 8. d3 O-O {Castle. White has spent time on Qe2 and d3, so your king gets safe first. [%cal Ge8g8] [%csl Gg8]}
 9. O-O Ba7 {Tuck the bishop away on a7, so d4 never comes with tempo. It still aims at f2. [%cal Gc5a7,Ga7f2] [%csl Rf2]}
 10. h3 Ne7 {Reroute the knight to g6, the same plan as against d3. [%cal Gc6e7,Ge7g6] [%csl Gg6]}
 11. Nbd2 Ng6 {The knight reaches g6 and eyes f4. Next comes c6 and d5, opening the center while White's queen sits on the e-file. [%cal Gg6f4,Gd6d5] [%csl Gf4]})
5... b5 {Kick the bishop now. Once it sits on b3, Bxc6 is no longer a worry and your other bishop can take its most active square. [%cal Gb7b5,Gb5a4] [%csl Ra4]}
6. Bb3 Bc5 {Against d3, the bishop belongs on c5. It aims at f2, and White's slow setup gives you time to use it. [%cal Gc5f2] [%csl Rf2]}
7. O-O d6 {Support e5 and open the c8 bishop. Castling next is safe, because White has no quick attack. [%cal Gd6e5,Gc8g4] [%csl Ge5]}
8. c3 O-O {Castle. White's c3 prepares d4, and your bishop will drop to a7 to keep its diagonal. [%cal Ge8g8,Gc5a7] [%csl Gg8]}
9. Nbd2 Ba7 {Step back before d4 arrives with tempo. On a7 the bishop still hits f2 and can never be chased. [%cal Gc5a7,Ga7f2] [%csl Rf2]}
10. h3 Ne7 {Reroute the knight. It was doing little on c6, and on g6 it watches f4 and h4. [%cal Gc6e7,Ge7g6] [%csl Gg6]}
11. Re1 Ng6 {The knight arrives on the kingside. Next c6 and Re8 prepare the d5 break. [%cal Gg6f4,Gc7c6] [%csl Gf4]} *
""",
    },
}
