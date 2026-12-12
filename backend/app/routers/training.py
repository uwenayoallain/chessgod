from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import _async_engine_for, get_db
from app.models.game import Game
from app.models.sparring import SparringGame
from app.models.training import TrainingEvent
from app.services.game_scope import player_rating_floor
from app.services.improvement import DEFAULT_TIME_CLASS
from app.services.repertoire_builder import build_repertoire
from app.services.swr import stale_while_revalidate
from app.services import (
    challenges,
    clock,
    habits,
    progress,
    rating_goal,
    threats,
    training,
    training_games,
    week_recap,
)
from app.utils.json_fast import ORJSONResponse

router = APIRouter(default_response_class=ORJSONResponse)

Color = Literal["white", "black"]


def _repertoire_keys(username: str, color: str, time_class: str, floor: int) -> tuple[str, str]:
    suffix = f"{username}:{color}:{time_class}:{floor}"
    # The fresh copy sits under the evidence prefix `invalidate_improvement_caches`
    # drops on every evaluation upload; the last-known copy deliberately does not.
    return f"improvement:repertoire:{suffix}", f"training:repertoirelast:{suffix}"


async def _repertoire(session: AsyncSession, username: str, color: str, time_class: str,
                      *, fresh: bool = False, floor: int | None = None) -> dict:
    if floor is None:
        floor = await player_rating_floor(session, username)
    fresh_base, last_key = _repertoire_keys(username, color, time_class, floor)

    async def compute(db: AsyncSession) -> dict:
        return await build_repertoire(
            db, username=username, color=color, time_class=time_class, min_user_rating=floor,
        )

    return await stale_while_revalidate(
        session, fresh_base=fresh_base, last_key=last_key, compute=compute, fresh_ttl=1_800.0,
        force_refresh=fresh,
    )


@router.get("/repertoire", response_model=dict)
async def get_repertoire(
    username: str = Query(..., min_length=1, max_length=64),
    color: Color = Query("black"),
    time_class: str = Query(DEFAULT_TIME_CLASS, pattern="^(rapid_blitz|rapid|blitz)$"),
    # The engine pass reads this after each upload, so it must see its own work.
    fresh: bool = False,
    session: AsyncSession = Depends(get_db),
) -> ORJSONResponse:
    """A repertoire built from the player's games and the engine, with their memory of it."""
    repertoire = await _repertoire(session, username, color, time_class, fresh=fresh)
    progress = await training.load_move_progress(session, username)
    return ORJSONResponse(training.annotate_repertoire(repertoire, progress))


class LineReviewIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    color: Color
    time_class: str = Field(DEFAULT_TIME_CLASS, pattern="^(rapid_blitz|rapid|blitz)$")
    line_id: str = Field(min_length=1, max_length=40)
    mode: Literal["learn", "practice"]
    # The player's first move at each of their positions in the line, by FEN.
    played: dict[str, str] = Field(max_length=64)
    request_id: str | None = Field(default=None, max_length=80)
    tz: str | None = Field(default=None, max_length=64)
    goal: int = training.DEFAULT_DAILY_GOAL


@router.post("/repertoire/review")
async def review_line(payload: LineReviewIn, session: AsyncSession = Depends(get_db)) -> dict:
    if payload.request_id is not None:
        recorded = await training.line_review_receipt(session, payload.username, payload.request_id)
        if recorded is not None:
            current = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
            return {**recorded, **_progress_delta(current, current), "profile": current}
    repertoire = await _repertoire(session, payload.username, payload.color, payload.time_class)
    line = next((item for item in repertoire["lines"] if item["id"] == payload.line_id), None)
    if line is None:
        raise HTTPException(status_code=409, detail="That line is no longer in your repertoire.")
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    result = await training.record_line_review(
        session, username=payload.username, color=payload.color, line=line,
        mode=payload.mode, played=payload.played, request_id=payload.request_id,
    )
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {**result, **_progress_delta(before, after), "profile": after}


class TrainingEventIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    kind: str
    request_id: str | None = Field(default=None, max_length=80)
    detail: dict | None = None
    tz: str | None = Field(default=None, max_length=64)
    goal: int = training.DEFAULT_DAILY_GOAL


async def reviewed_game_request_id(session: AsyncSession, username: str, detail: dict | None) -> str:
    """The one request id a finished review may pay under: the game's own.

    The page used to key the reward on a hash of the moves on the board, so
    every move played off an already analysed game counted as a new
    review worth 15 XP: 39 of them in two minutes, measured.
    A review is paid once per game the player owns, imported or played
    against the engine, and nothing else counts as a game.
    """
    detail = detail or {}
    game_id = detail.get("game_id")
    if isinstance(game_id, int) and not isinstance(game_id, bool):
        owned = await session.scalar(
            select(Game.id).where(Game.id == game_id, Game.username == username)
        )
        if owned is not None:
            return f"review:game:{game_id}"
    spar_id = detail.get("sparring_game_id")
    if isinstance(spar_id, int) and not isinstance(spar_id, bool):
        owned = await session.scalar(
            select(SparringGame.id).where(SparringGame.id == spar_id, SparringGame.username == username)
        )
        if owned is not None:
            return f"review:spar:{spar_id}"
    raise HTTPException(status_code=422, detail="A review pays for one of your games, named by id.")


@router.post("/events")
async def record_event(payload: TrainingEventIn, session: AsyncSession = Depends(get_db)) -> dict:
    """Training the server did not see happen: quiz answers and finished game reviews."""
    if payload.kind not in training.CLIENT_EVENTS:
        raise HTTPException(status_code=422, detail="Unknown training event.")
    request_id = payload.request_id
    if payload.kind == "game_reviewed":
        request_id = await reviewed_game_request_id(session, payload.username, payload.detail)
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    xp = await training.award(
        session, payload.username, payload.kind, detail=payload.detail, request_id=request_id,
    )
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {"xp_gained": xp, **_progress_delta(before, after), "profile": after}


@router.get("/profile")
async def get_profile(
    username: str = Query(..., min_length=1, max_length=64),
    tz: str | None = Query(None, max_length=64),
    goal: int = Query(training.DEFAULT_DAILY_GOAL),
    session: AsyncSession = Depends(get_db),
) -> dict:
    # Pays any quest finished by training recorded without the player's day
    # (an older client); a no-op otherwise.
    if await training.settle_quests(session, username, tz=tz):
        await session.commit()
    return await training.profile(session, username, tz=tz, goal=goal, now=datetime.now(UTC))


def _progress_delta(before: dict, after: dict) -> dict:
    """What changed, so the page can celebrate it."""
    unlocked_before = {a["key"] for a in before["achievements"] if a["unlocked_at"]}
    return {
        "leveled_up": after["level"] > before["level"],
        "goal_just_met": after["goal_met_today"] and not before["goal_met_today"],
        "unlocked": [
            a for a in after["achievements"] if a["unlocked_at"] and a["key"] not in unlocked_before
        ],
    }


async def _both_repertoires(session: AsyncSession, username: str) -> list[dict]:
    floor = await player_rating_floor(session, username)
    colors = ("black", "white")
    # The cache starts each rebuild in its own session when bound to an engine.
    # A session bound to a single connection must keep its reads sequential.
    if _async_engine_for(session) is None:
        return [
            await _repertoire(session, username, color, DEFAULT_TIME_CLASS, floor=floor)
            for color in colors
        ]
    return await asyncio.gather(*(
        _repertoire(session, username, color, DEFAULT_TIME_CLASS, floor=floor) for color in colors
    ))


# Three minutes, like Puzzle Rush: long enough to warm up, short enough to replay.
RUSH_SECONDS = 180


@router.get("/rush")
async def rush(
    username: str = Query(..., min_length=1, max_length=64),
    seed: int | None = None,
    session: AsyncSession = Depends(get_db),
) -> dict:
    """A shuffled Opening Rush: every repertoire move once, easiest first."""
    repertoires = await _both_repertoires(session, username)
    return {
        "questions": training_games.rush_questions(repertoires, seed=seed),
        "lives": training_games.RUSH_LIVES,
        "seconds": RUSH_SECONDS,
    }



class RushAnswerIn(BaseModel):
    fen: str = Field(max_length=120)
    played_uci: str = Field(max_length=6)


class RushResultIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    answers: list[RushAnswerIn] = Field(max_length=200)
    request_id: str = Field(min_length=1, max_length=80)
    tz: str | None = Field(default=None, max_length=64)
    goal: int = training.DEFAULT_DAILY_GOAL


@router.post("/rush/result")
async def rush_result(payload: RushResultIn, session: AsyncSession = Depends(get_db)) -> dict:
    """Score a run on the server, pay for it, and send missed moves back to review."""
    repertoires = await _both_repertoires(session, payload.username)
    expected = training_games.expected_moves(repertoires)
    scored = training_games.score_rush(
        [(answer.fen, answer.played_uci) for answer in payload.answers], expected,
    )
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    xp = min(
        training.RUSH_XP_CAP,
        training.RUSH_XP_BONUS + training.RUSH_XP_PER_ANSWER * scored["score"],
    )
    gained = await training.award(
        session, payload.username, "rush", xp=xp,
        detail={"score": scored["score"], "answered": len(payload.answers)},
        request_id=f"rush:{payload.request_id}",
    )
    requeued = await training_games.requeue(
        session, payload.username,
        [(fen, expected[fen].uci) for fen in scored["missed"] if fen in expected],
    )
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {
        "xp_gained": gained,
        "score": scored["score"],
        "best": after["rush_best"],
        "new_best": scored["score"] > before["rush_best"] and gained > 0,
        "requeued": requeued,
        **_progress_delta(before, after),
        "profile": after,
    }


class RepertoireCheckIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)


@router.post("/repertoire/check")
async def check_repertoire(payload: RepertoireCheckIn, session: AsyncSession = Depends(get_db)) -> dict:
    """Where the latest games left the repertoire; learned moves missed there come due now."""
    repertoires = await _both_repertoires(session, payload.username)
    result = await training_games.check_recent_games(session, payload.username, repertoires)
    await session.commit()
    return result


@router.get("/threats")
async def threat_set(
    username: str = Query(..., min_length=1, max_length=64),
    seed: int | None = None,
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Ten of the player's own big mistakes: missed ones that are due first, then new ones."""
    pool = await threats.cached_threat_pool(session, username)
    answers = (
        await session.execute(
            select(TrainingEvent.kind, TrainingEvent.detail, TrainingEvent.created_at).where(
                TrainingEvent.username == username,
                TrainingEvent.kind.in_(("threat_spotted", "threat_missed")),
            )
        )
    ).all()
    resting, due = threats.schedule(
        [
            (int(detail["position_id"]), kind == "threat_spotted", created_at)
            for kind, detail, created_at in answers
            if detail and "position_id" in detail
        ],
        datetime.now(UTC),
    )
    served = await _served_recently(session, username, "threat_shown")
    picked = threats.pick_set(pool, exclude=resting, due=due, served=served, seed=seed)
    # The punishment stays on the server until the move is played: the page
    # only learns it from the answer it is scored with.
    questions = [
        {key: value for key, value in item.items() if key not in ("reply_uci", "reply_san")}
        for item in picked
    ]
    return {"questions": questions, "pool": len(pool), "due": len(due)}


async def _served_recently(session: AsyncSession, username: str, kind: str) -> set[int]:
    """Positions put on the board lately: they wait their turn rather than coming straight back."""
    now = datetime.now(UTC)
    rows = (
        await session.execute(
            select(TrainingEvent.detail, TrainingEvent.created_at).where(
                TrainingEvent.username == username,
                TrainingEvent.kind == kind,
                TrainingEvent.created_at >= now - threats.SERVED_REST,
            )
        )
    ).all()
    return threats.served_recently(
        [([detail["position_id"]], created_at) for detail, created_at in rows if detail and "position_id" in detail],
        now,
    )


class ShownIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    position_id: int


async def _record_shown(session: AsyncSession, payload: ShownIn, kind: str, pool: list[dict]) -> dict:
    """Remember one position the page put on the board (no XP).

    Asking for a set used to record all ten of its positions as shown, in the
    GET itself. Anything that read the endpoint therefore used up the player's
    newest positions for `SERVED_REST` without a person seeing one: the smoke
    script, a timing check with curl, a test session. On 2026-12-12 that was
    244 of saint_uwe's Blunder Check positions and 43 of Punish it, with no
    answer since November, and the next Punish it set came from October games
    while the week's own waited. Reading a set records nothing now; the page
    says which position it is showing, as it shows it, so a set left after
    three positions keeps the other seven for next time too. Once a day per
    position, and only for a position in the player's pool.
    """
    if not any(entry["position_id"] == payload.position_id for entry in pool):
        return {"recorded": False}
    day = datetime.now(UTC).date().isoformat()
    await training.award(
        session, payload.username, kind, detail={"position_id": payload.position_id},
        request_id=f"shown:{kind}:{payload.position_id}:{day}",
    )
    await session.commit()
    return {"recorded": True}


@router.post("/threats/shown")
async def threat_shown(payload: ShownIn, session: AsyncSession = Depends(get_db)) -> dict:
    """A Blunder Check position is on the player's board."""
    pool = await threats.cached_threat_pool(session, payload.username)
    return await _record_shown(session, payload, "threat_shown", pool)


@router.post("/punish/shown")
async def punish_shown(payload: ShownIn, session: AsyncSession = Depends(get_db)) -> dict:
    """A Punish it position is on the player's board."""
    pool = await threats.cached_punish_pool(session, payload.username)
    return await _record_shown(session, payload, "punish_shown", pool)


@router.get("/threats/overview")
async def threats_overview(
    username: str = Query(..., min_length=1, max_length=64),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """What Blunder Check has to ask, how much of it has been asked, and what it cannot see yet."""
    threat_pool = await threats.cached_threat_pool(session, username)
    punish_pool = await threats.cached_punish_pool(session, username)
    rows = (
        await session.execute(
            select(TrainingEvent.kind, TrainingEvent.detail).where(
                TrainingEvent.username == username,
                TrainingEvent.kind.in_(("threat_spotted", "threat_missed", "punish_found", "punish_missed")),
            )
        )
    ).all()
    asked = {"threats": set(), "punish": set()}
    for kind, detail in rows:
        if detail and "position_id" in detail:
            asked["threats" if kind.startswith("threat") else "punish"].add(int(detail["position_id"]))

    def games(pool: list[dict]) -> int:
        return len({item["game_url"] for item in pool})

    return {
        "threats": {"pool": len(threat_pool), "games": games(threat_pool), "asked": len(asked["threats"])},
        "punish": {"pool": len(punish_pool), "games": games(punish_pool), "asked": len(asked["punish"])},
        "recent_unanalysed": await threats.recent_unanalysed_games(session, username=username),
    }


class ThreatAnswerIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    position_id: int
    played_uci: str = Field(max_length=6)
    request_id: str = Field(min_length=1, max_length=80)
    tz: str | None = Field(default=None, max_length=64)
    goal: int = training.DEFAULT_DAILY_GOAL
    # How many hints were taken before the move (0-2); kept on the event so a
    # find with the piece pointed out is not read as a cold one later.
    hinted: int = Field(default=0, ge=0, le=2)


@router.get("/threats/hint")
async def threat_hint(
    username: str = Query(..., min_length=1, max_length=64),
    position_id: int = Query(...),
    level: int = Query(1, ge=1, le=2),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """A hint toward the punishment: its kind, then the piece. Never the move."""
    pool = await threats.cached_threat_pool(session, username)
    item = next((entry for entry in pool if entry["position_id"] == position_id), None)
    if item is None:
        raise HTTPException(status_code=409, detail="That position is no longer in your Blunder Check.")
    return threats.hint_for(item["fen"], item["reply_uci"], level)


@router.post("/threats/attempt", include_in_schema=False)
@router.post("/threats/answer")
async def threat_answer(payload: ThreatAnswerIn, session: AsyncSession = Depends(get_db)) -> dict:
    """Score one answer against the pool, never against what the page says."""
    pool = await threats.cached_threat_pool(session, payload.username)
    item = next((entry for entry in pool if entry["position_id"] == payload.position_id), None)
    if item is None:
        raise HTTPException(status_code=409, detail="That position is no longer in your Blunder Check.")
    accepted_san = await training.accepted_trainer_move_san(
        session, position_id=payload.position_id, fen=item["fen"],
        expected_uci=item["reply_uci"], expected_san=item["reply_san"], played_uci=payload.played_uci,
    )
    correct = accepted_san is not None
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    xp = await training.award(
        session, payload.username, "threat_spotted" if correct else "threat_missed",
        detail={"position_id": payload.position_id, "kind": item["kind"], "hinted": payload.hinted},
        request_id=f"threat:{payload.request_id}",
    )
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {
        "correct": correct,
        "reply_uci": payload.played_uci if correct else item["reply_uci"],
        "reply_san": accepted_san if correct else item["reply_san"],
        "better_san": item["better_san"],
        "xp_gained": xp,
        **_progress_delta(before, after),
        "profile": after,
    }



@router.get("/progress")
async def training_progress(
    username: str = Query(..., min_length=1, max_length=64),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Big mistakes, forcing blunders and opening results over the latest games."""
    floor = await player_rating_floor(session, username)
    suffix = f"{username}:{floor}"

    async def compute(db: AsyncSession) -> dict:
        return await progress.build_progress(db, username=username, min_user_rating=floor)

    return await stale_while_revalidate(
        session,
        fresh_base=f"improvement:progress:{suffix}",
        last_key=f"training:progresslast:{suffix}",
        compute=compute,
        fresh_ttl=1_800.0,
    )


@router.get("/clock")
async def training_clock(
    username: str = Query(..., min_length=1, max_length=64),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """How the player spends their clock, and when their big mistakes happen."""
    floor = await player_rating_floor(session, username)
    suffix = f"{username}:{floor}"

    async def compute(db: AsyncSession) -> dict:
        return await clock.build_clock(db, username=username, min_user_rating=floor)

    return await stale_while_revalidate(
        session,
        fresh_base=f"improvement:clock:{suffix}",
        last_key=f"training:clocklast:{suffix}",
        compute=compute,
        fresh_ttl=1_800.0,
    )


@router.get("/habits")
async def training_habits(
    username: str = Query(..., min_length=1, max_length=64),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """What the player does wrong over the board, and the sitting going on now."""
    floor = await player_rating_floor(session, username)
    suffix = f"{username}:{floor}"

    async def compute(db: AsyncSession) -> dict:
        return await habits.build_habits(db, username=username, min_user_rating=floor)

    report = await stale_while_revalidate(
        session,
        fresh_base=f"improvement:habits:{suffix}",
        last_key=f"training:habitslast:{suffix}",
        compute=compute,
        fresh_ttl=1_800.0,
    )
    # The sitting is read live: it changes while the player is at the board.
    return {**report, "sitting": await habits.current_sitting(session, username=username)}


class ChallengeCheckIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    tz: str | None = Field(default=None, max_length=64)
    goal: int = training.DEFAULT_DAILY_GOAL


@router.post("/challenges/check")
async def check_challenges(payload: ChallengeCheckIn, session: AsyncSession = Depends(get_db)) -> dict:
    """This week's real-game challenges, paying any the imported games have finished."""
    repertoires = await _both_repertoires(session, payload.username)
    board = await challenges.challenge_board(
        session, payload.username, repertoires, tz=payload.tz,
    )
    if not any(item["done"] and not item["claimed"] for item in board["items"]):
        return {**board, "xp_gained": 0, "paid": []}
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    xp, paid = await challenges.award_completed_challenges(session, payload.username, board)
    if not xp:
        return {**board, "xp_gained": 0, "paid": []}
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {**board, "xp_gained": xp, "paid": paid, **_progress_delta(before, after), "profile": after}


@router.get("/rating-goal")
async def get_rating_goal(
    username: str = Query(..., min_length=1, max_length=64),
    time_class: Literal["rapid", "blitz"] = Query("rapid"),
    # Omitted: the next hundred at least a hundred points up.
    goal: int | None = Query(None, ge=400, le=3200),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Where the player's rating is, its pace, and their score against players at the goal."""
    return await rating_goal.build_rating_goal(session, username=username, time_class=time_class, goal=goal)


@router.get("/week")
async def week_scoresheet(
    username: str = Query(..., min_length=1, max_length=64),
    tz: str | None = Query(None, max_length=64),
    weeks_back: int = Query(1, ge=0, le=12),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """A week of real games as a scoresheet: 0 is this week, 1 last week."""
    repertoires = await _both_repertoires(session, username)
    return await week_recap.build_week_recap(
        session, username, repertoires, tz=tz, weeks_back=weeks_back,
    )


@router.get("/punish")
async def punish_set(
    username: str = Query(..., min_length=1, max_length=64),
    seed: int | None = None,
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Ten opponents' mistakes the player handed back: missed ones that are due first."""
    pool = await threats.cached_punish_pool(session, username)
    answers = (
        await session.execute(
            select(TrainingEvent.kind, TrainingEvent.detail, TrainingEvent.created_at).where(
                TrainingEvent.username == username,
                TrainingEvent.kind.in_(("punish_found", "punish_missed")),
            )
        )
    ).all()
    resting, due = threats.schedule(
        [
            (int(detail["position_id"]), kind == "punish_found", created_at)
            for kind, detail, created_at in answers
            if detail and "position_id" in detail
        ],
        datetime.now(UTC),
    )
    served = await _served_recently(session, username, "punish_shown")
    picked = threats.pick_set(pool, exclude=resting, due=due, served=served, seed=seed)
    # The answer stays on the server until the move is played.
    questions = [
        {key: value for key, value in item.items() if key not in ("answer_uci", "answer_san")}
        for item in picked
    ]
    return {"questions": questions, "pool": len(pool), "due": len(due)}


@router.get("/punish/hint")
async def punish_hint(
    username: str = Query(..., min_length=1, max_length=64),
    position_id: int = Query(...),
    level: int = Query(1, ge=1, le=2),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """A hint toward the move that keeps the gift: its kind, then the piece."""
    pool = await threats.cached_punish_pool(session, username)
    item = next((entry for entry in pool if entry["position_id"] == position_id), None)
    if item is None:
        raise HTTPException(status_code=409, detail="That position is no longer in Punish it.")
    return threats.hint_for(item["fen"], item["answer_uci"], level)


@router.post("/punish/attempt", include_in_schema=False)
@router.post("/punish/answer")
async def punish_answer(payload: ThreatAnswerIn, session: AsyncSession = Depends(get_db)) -> dict:
    """Score one Punish it answer against the pool."""
    pool = await threats.cached_punish_pool(session, payload.username)
    item = next((entry for entry in pool if entry["position_id"] == payload.position_id), None)
    if item is None:
        raise HTTPException(status_code=409, detail="That position is no longer in Punish it.")
    accepted_san = await training.accepted_trainer_move_san(
        session, position_id=payload.position_id, fen=item["fen"],
        expected_uci=item["answer_uci"], expected_san=item["answer_san"], played_uci=payload.played_uci,
    )
    correct = accepted_san is not None
    before = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    xp = await training.award(
        session, payload.username, "punish_found" if correct else "punish_missed",
        detail={"position_id": payload.position_id, "kind": item["kind"], "hinted": payload.hinted},
        request_id=f"punish:{payload.request_id}",
    )
    await training.settle_quests(session, payload.username, tz=payload.tz)
    await session.commit()
    after = await training.profile(session, payload.username, tz=payload.tz, goal=payload.goal)
    return {
        "correct": correct,
        "answer_uci": payload.played_uci if correct else item["answer_uci"],
        "answer_san": accepted_san if correct else item["answer_san"],
        "your_move_san": item["your_move_san"],
        "xp_gained": xp,
        **_progress_delta(before, after),
        "profile": after,
    }
