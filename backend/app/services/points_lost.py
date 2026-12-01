"""Where a player's games are actually lost, and whether openings are the reason.

Most players who feel they are losing in the opening are not, and learning
openings is the most expensive thing a player short of time can study. On the
first real corpus the first ten moves were 26% of the player's moves and 19% of
the winning chances they gave away; the middlegame was 71%, and seven tenths
of everything lost came from about one move in ten. This measures that for any
player so the answer is theirs, not a rule of thumb.

Loss is counted in *winning chances* (expected score, the curve Lichess uses
for accuracy), not centipawns. A pawn dropped at +8 changes nothing and a pawn
dropped at 0.0 changes a lot; summing centipawns counts them the same and makes
won endgames look like the player's weakest phase.

Measurements follow the drill queries exactly: trusted Stockfish 19 rows only,
scores capped at DECISIVE_CP with mates folded above it, and one measurement
per decision from the closest-matched, deepest pair of searches no further
apart than MAX_PAIR_DEPTH_GAP.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Mapping
from dataclasses import dataclass, field
from functools import lru_cache
from math import exp
from operator import itemgetter

from sqlalchemy import Integer, Text, bindparam, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.engine_contract import MAX_PAIR_DEPTH_GAP, MIN_TRUSTED_DEPTH
from app.models.identity import Username
from app.models.position import Position, compute_position_material
from app.schemas.improvement import (
    LossKindOut,
    OpeningFixOut,
    OutOfOpeningOut,
    PhaseLossOut,
    PointsLostOut,
)

# Plies 1-20 are the opening, the same line `classify_pattern` and the Opening
# Quiz draw; after that, 13 points of pieces or fewer is an endgame, as in the
# coverage query.
OPENING_PLIES = 20
ENDGAME_MATERIAL = 13
# A move giving away this much expected score is a big error.
BIG_ERROR = 0.10
# A decision losing less than a pawn is a small slip, whatever its kind.
KIND_MIN_LOSS_CP = 100
# Neither side of the opening question is answered on fewer decisions.
MIN_PHASE_DECISIONS = 200
# The opening's share of loss against its share of moves.
LIGHTER_RATIO = 0.85
HEAVIER_RATIO = 1.15
# An opening fix is a move played at least this often, losing this much on average.
FIX_MIN_OCCURRENCES = 3
FIX_MIN_LOSS_CP = 100
FIX_LIMIT = 3
STUDY_FIX_MIN_OCCURRENCES = 2
STUDY_FIX_MIN_LOSS_CP = 80
STUDY_FIX_LIMIT = 30
STUDY_FIXES_PER_OPENING = 3

_KIND_LABELS = {
    "left_capturable": "Left something the opponent could take",
    "allowed_check": "Allowed a check that hurt",
    "missed_forcing": "Missed a capture or check of your own",
    "quiet": "Quiet moves that went wrong",
    "small": "Small slips, under a pawn each",
}

_USER_GAMES = """
user_games AS MATERIALIZED (
    SELECT g.id, g.user_color, g.opening_name, g.user_result
    FROM games g
    WHERE g.username = :username
      AND (:color = 'both' OR g.user_color = :color)
      AND CASE WHEN g.user_color = 'white' THEN g.white_rating ELSE g.black_rating END >= :min_user_rating
      AND (
          (:time_class = 'rapid_blitz' AND g.time_class IN ('rapid', 'blitz'))
          OR g.time_class = :time_class
      )
)"""

# Read the requested games in ply order and keep each game local to its index
# range on PostgreSQL. SQLite has no lateral joins.
_GAME_PLIES_POSTGRES = """
    SELECT ug.id AS game_id, ug.user_color, plies.*
    FROM user_games ug
    CROSS JOIN LATERAL (
        SELECT gp.ply, gp.position_id AS child_id, gp.move_uci, gp.move_san,
               LAG(gp.ply) OVER game_order AS parent_ply,
               LAG(gp.position_id) OVER game_order AS parent_id,
               LAG(CASE WHEN gp.ply < :opening_plies THEN gp.move_uci END) OVER game_order
                   AS previous_move_uci
        FROM game_positions gp
        WHERE gp.game_id = ug.id
        WINDOW game_order AS (ORDER BY gp.ply)
    ) plies
"""

_GAME_PLIES_SQLITE = """
    SELECT gp.game_id, gp.ply, gp.position_id AS child_id, ug.user_color,
           gp.move_uci, gp.move_san,
           LAG(gp.ply) OVER game_order AS parent_ply,
           LAG(gp.position_id) OVER game_order AS parent_id,
           LAG(CASE WHEN gp.ply < :opening_plies THEN gp.move_uci END) OVER game_order
               AS previous_move_uci
    FROM user_games ug
    JOIN game_positions gp ON gp.game_id = ug.id
    WINDOW game_order AS (PARTITION BY gp.game_id ORDER BY gp.ply)
"""

# Rank evaluations per decision. Fetch game metadata after ranking and carry
# the suggested move's UCI only for opening fixes to keep the sort rows narrow.
_PAIR_COLUMNS = """
    d.game_id, d.ply, d.parent_id, d.move_uci, d.move_san, d.previous_move_uci,
    parent.eval_cp AS before_cp, child.eval_cp AS after_cp,
    CASE WHEN d.ply <= :opening_plies THEN parent.best_move_uci END AS best_move_uci,
    parent.best_move_san, child.best_move_san AS reply_san
"""
_PAIR_SOURCE = """
    FROM scoped_moves d
    JOIN position_evals child ON child.position_id = d.child_id
    JOIN position_evals parent ON parent.position_id = d.parent_id
    WHERE parent.eval_depth IS NULL OR child.eval_depth IS NULL
       OR ABS(parent.eval_depth - child.eval_depth) <= :max_pair_depth_gap
"""
_PAIR_ORDER = """
             parent.terminal_priority + child.terminal_priority DESC,
             COALESCE(ABS(parent.eval_depth - child.eval_depth), 0),
             COALESCE(parent.eval_depth, 0) + COALESCE(child.eval_depth, 0) DESC
"""

_SCORED_DECISIONS_POSTGRES = f"""
    SELECT DISTINCT ON (d.game_id, d.ply) {_PAIR_COLUMNS}
    {_PAIR_SOURCE}
    ORDER BY d.game_id, d.ply, {_PAIR_ORDER}
"""

_SCORED_DECISIONS_SQLITE = f"""
    SELECT * FROM (
        SELECT {_PAIR_COLUMNS},
               ROW_NUMBER() OVER (PARTITION BY d.game_id, d.ply ORDER BY {_PAIR_ORDER}) AS eval_rank
        {_PAIR_SOURCE}
    ) ranked
    WHERE eval_rank = 1
"""

_DECISIONS_SQL = """
WITH
""" + _USER_GAMES + """,
position_evals AS MATERIALIZED (
    SELECT ar.position_id,
           CASE
               WHEN ar.eval_cp > 1500 THEN 1500
               WHEN ar.eval_cp < -1500 THEN -1500
               WHEN ar.eval_cp IS NOT NULL THEN ar.eval_cp
               WHEN ar.eval_mate > 0
                   THEN 2000 - (CASE WHEN ar.eval_mate > 20 THEN 20 ELSE ar.eval_mate END) * 10
               ELSE -2000 + (CASE WHEN ar.eval_mate < -20 THEN 20 ELSE -ar.eval_mate END) * 10
           END AS eval_cp,
           ar.best_move_uci, ar.best_move_san, 0 AS terminal_priority, ar.depth AS eval_depth
    FROM analysis_results ar
    WHERE ar.multipv_rank = 1
      AND ar.engine = 'stockfish-19'
      AND ar.engine_version = '19'
      AND ar.depth >= :min_depth
      AND (ar.eval_cp IS NOT NULL OR ar.eval_mate IS NOT NULL)
    UNION ALL
    SELECT position_id, white_result * 2000, NULL, NULL, 1, NULL
    FROM position_outcomes
),
game_plies AS (__GAME_PLIES__),
scoped_moves AS MATERIALIZED (
    SELECT game_id, ply, child_id,
           CASE WHEN parent_ply = ply - 1 THEN parent_id END AS parent_id,
           CASE WHEN ply <= :opening_plies THEN move_uci END AS move_uci,
           CASE WHEN ply <= :opening_plies THEN move_san END AS move_san,
           previous_move_uci
    FROM game_plies
    WHERE move_uci IS NOT NULL
      AND CASE user_color WHEN 'white' THEN ply % 2 = 1
                          WHEN 'black' THEN ply % 2 = 0 ELSE FALSE END
),
scored_decisions AS (__SCORED_DECISIONS__),
totals AS (
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN ply <= :opening_plies THEN 1 ELSE 0 END) AS opening
    FROM scoped_moves
)
SELECT d.game_id, d.ply, ug.user_color, d.before_cp, d.after_cp, d.reply_san, d.best_move_san,
       d.parent_id, d.move_uci, d.move_san, d.best_move_uci, d.previous_move_uci,
       CASE WHEN d.ply <= :opening_plies THEN ug.opening_name END AS opening_name,
       p.non_pawn_material,
       CASE WHEN p.non_pawn_material IS NULL THEN p.fen END AS material_fen,
       totals.total, totals.opening
FROM totals
LEFT JOIN scored_decisions d ON TRUE
LEFT JOIN user_games ug ON ug.id = d.game_id
LEFT JOIN positions p ON p.id = CASE WHEN d.ply > :opening_plies THEN d.parent_id END
"""


_AFTER_OPENING_SQL = """
WITH
""" + _USER_GAMES + """,
opening_games AS MATERIALIZED (
    SELECT ug.user_color, ug.user_result, gp.position_id
    FROM user_games ug
    JOIN game_positions gp ON gp.game_id = ug.id AND gp.ply = :opening_plies
),
evals AS (
    SELECT ar.position_id,
           CASE
               WHEN ar.eval_cp > 1500 THEN 1500
               WHEN ar.eval_cp < -1500 THEN -1500
               WHEN ar.eval_cp IS NOT NULL THEN ar.eval_cp
               WHEN ar.eval_mate > 0 THEN 2000
               ELSE -2000
           END AS eval_cp,
           ROW_NUMBER() OVER (PARTITION BY ar.position_id ORDER BY ar.depth DESC) AS rank
    FROM (SELECT DISTINCT position_id FROM opening_games) positions
    JOIN analysis_results ar ON ar.position_id = positions.position_id
    WHERE ar.multipv_rank = 1
      AND ar.engine = 'stockfish-19'
      AND ar.engine_version = '19'
      AND ar.depth >= :min_depth
      AND (ar.eval_cp IS NOT NULL OR ar.eval_mate IS NOT NULL)
)
SELECT og.user_color, og.user_result, e.eval_cp
FROM opening_games og
JOIN evals e ON e.position_id = og.position_id AND e.rank = 1
"""

# A pawn down after move 10 is an opening that went wrong.
WORSE_CP = -100
LEVEL_CP = 50


def out_of_opening(rows) -> list[OutOfOpeningOut]:
    """Per colour: where the opening leaves the player, and what that costs them."""
    by_color: dict[str, list[tuple[int, float]]] = {"white": [], "black": []}
    for color, result, eval_cp in rows:
        sign = 1 if color == "white" else -1
        score = {"win": 1.0, "draw": 0.5}.get(result, 0.0)
        by_color.setdefault(color, []).append((sign * int(eval_cp), score))
    out = []
    for color in ("white", "black"):
        games = by_color.get(color) or []
        if not games:
            continue
        worse = [score for cp, score in games if cp <= WORSE_CP]
        level = [score for cp, score in games if abs(cp) < LEVEL_CP]
        out.append(OutOfOpeningOut(
            color=color,
            games=len(games),
            average_cp=round(sum(cp for cp, _ in games) / len(games)),
            worse_share=round(len(worse) / len(games), 4),
            score_when_worse=round(sum(worse) / len(worse), 4) if worse else None,
            score_when_level=round(sum(level) / len(level), 4) if level else None,
        ))
    return out


@lru_cache(maxsize=4096)
def expected_score(cp: int) -> float:
    """The mover's expected score at `cp`, on the curve Lichess uses for accuracy."""

    return 1.0 / (1.0 + exp(-0.00368208 * cp))


def _is_capture(san: str | None) -> bool:
    return bool(san) and "x" in san


def _is_check(san: str | None) -> bool:
    return bool(san) and ("+" in san or "#" in san)


def loss_kind(loss_cp: int, reply_san: str | None, best_san: str | None) -> str:
    """Which forcing move gave the chances away, in the drill classifier's order.

    The same board facts `classify_pattern` reads: the opponent's best reply
    captures (hanging material), or checks (king safety), else the player's own
    best move was a capture or check they did not play.
    """

    if loss_cp < KIND_MIN_LOSS_CP:
        return "small"
    if _is_capture(reply_san):
        return "left_capturable"
    if _is_check(reply_san):
        return "allowed_check"
    if _is_capture(best_san) or _is_check(best_san):
        return "missed_forcing"
    return "quiet"


def _phase(ply: int, non_pawn_material: int | None) -> str:
    if ply <= OPENING_PLIES:
        return "opening"
    if non_pawn_material is not None and non_pawn_material <= ENDGAME_MATERIAL:
        return "endgame"
    return "middlegame"


@dataclass
class _Fix:
    occurrences: int = 0
    loss_cp: int = 0
    lost: float = 0.0
    played_san: str = ""
    best: Counter = field(default_factory=Counter)
    previous: Counter = field(default_factory=Counter)
    openings: Counter = field(default_factory=Counter)

    def record(
        self,
        loss_cp: int,
        chance: float,
        played_san: str,
        best_move_uci: str | None,
        best_move_san: str | None,
        previous_move_uci: str | None,
        opening_name: str | None,
    ) -> None:
        self.occurrences += 1
        self.loss_cp += loss_cp
        self.lost += chance
        self.played_san = played_san
        if best_move_uci:
            self.best[best_move_uci, best_move_san] += 1
        self.previous[previous_move_uci] += 1
        if opening_name:
            self.openings[opening_name] += 1


_FixKey = tuple[int, str, str | None, str | None]


@dataclass
class StudyOpeningFixes:
    """Collect fixes for the named opening groups the guide will display."""

    groups: Mapping[tuple[str, str], str]
    rows: list[OpeningFixOut] = field(default_factory=list)


def _rank_fixes(
    fixes: dict[_FixKey, _Fix], *, min_occurrences: int, min_loss_cp: int,
) -> list[tuple[_FixKey, _Fix]]:
    return sorted(
        (
            (key, fix)
            for key, fix in fixes.items()
            if fix.occurrences >= min_occurrences
            and fix.loss_cp >= min_loss_cp * fix.occurrences
            and fix.best
            and fix.best.most_common(1)[0][0][0] != key[1]
        ),
        key=lambda item: item[1].lost,
        reverse=True,
    )


def _choose_study_fixes(
    fixes: dict[_FixKey, _Fix], groups: Mapping[tuple[str, str], str],
) -> list[tuple[_FixKey, _Fix]]:
    ranked = _rank_fixes(
        fixes, min_occurrences=STUDY_FIX_MIN_OCCURRENCES, min_loss_cp=STUDY_FIX_MIN_LOSS_CP,
    )
    count: Counter[str] = Counter()
    by_slot: list[list[tuple[_FixKey, _Fix]]] = [[] for _ in range(STUDY_FIXES_PER_OPENING)]
    for key, fix in ranked:
        _, _, color, name = key
        group = groups.get((color or "", name or ""))
        if group is not None and count[group] < STUDY_FIXES_PER_OPENING:
            by_slot[count[group]].append((key, fix))
            count[group] += 1
    # Give each opening its strongest example before filling the second and third slots.
    return [candidate for slot in by_slot for candidate in slot][:STUDY_FIX_LIMIT]


def _opening_fix_rows(
    chosen: list[tuple[_FixKey, _Fix]], fens: dict[int, str],
) -> list[OpeningFixOut]:
    rows = []
    for (position_id, move_uci, _, _), fix in chosen:
        fen = fens.get(position_id)
        if fen is None:
            continue
        (best_uci, best_san), _ = fix.best.most_common(1)[0]
        rows.append(
            OpeningFixOut(
                position_id=position_id,
                fen=fen,
                last_move_uci=fix.previous.most_common(1)[0][0],
                side_to_move="white" if fen.split(" ")[1] == "w" else "black",
                opening_name=fix.openings.most_common(1)[0][0] if fix.openings else None,
                played_san=fix.played_san,
                played_uci=move_uci,
                best_san=best_san or best_uci,
                best_uci=best_uci,
                occurrences=fix.occurrences,
                average_loss_cp=round(fix.loss_cp / fix.occurrences),
            )
        )
    return rows


def opening_verdict(phases: list[PhaseLossOut]) -> str:
    by_phase = {phase.phase: phase for phase in phases}
    opening = by_phase.get("opening")
    later = sum(
        phase.analyzed_decisions for phase in phases if phase.phase != "opening"
    )
    if (
        opening is None
        or opening.analyzed_decisions < MIN_PHASE_DECISIONS
        or later < MIN_PHASE_DECISIONS
        or not opening.share_of_moves
    ):
        return "insufficient"
    ratio = opening.share_of_loss / opening.share_of_moves
    if ratio < LIGHTER_RATIO:
        return "lighter"
    if ratio > HEAVIER_RATIO:
        return "heavier"
    return "even"


async def build_points_lost(
    session: AsyncSession,
    *,
    username: str,
    color: str,
    time_class: str,
    min_user_rating: int,
    study_opening_fixes: StudyOpeningFixes | None = None,
) -> PointsLostOut:
    """Build the points report and optionally collect opening-specific Study Guide fixes."""
    postgres = session.bind is not None and session.bind.dialect.name == "postgresql"
    game_plies = _GAME_PLIES_POSTGRES if postgres else _GAME_PLIES_SQLITE
    scored = _SCORED_DECISIONS_POSTGRES if postgres else _SCORED_DECISIONS_SQLITE
    sql = (
        _DECISIONS_SQL.replace("__GAME_PLIES__", game_plies)
        .replace("__SCORED_DECISIONS__", scored)
    )
    params = {
        "username": username,
        "color": color,
        "time_class": time_class,
        "min_user_rating": min_user_rating,
        "min_depth": MIN_TRUSTED_DEPTH,
        "max_pair_depth_gap": MAX_PAIR_DEPTH_GAP,
        "opening_plies": OPENING_PLIES,
    }
    rows = (
        await session.execute(
            text(sql).bindparams(
                bindparam("username", type_=Username),
                bindparam("time_class", type_=Text()),
                bindparam("max_pair_depth_gap", type_=Integer()),
            ),
            params,
        )
    ).all()
    total_decisions = int(rows[0].total or 0)
    total_opening = int(rows[0].opening or 0)
    # The database already orders candidates for ranking. Sorting the returned
    # rows here avoids a second database sort that can spill for large libraries.
    rows = sorted(rows, key=itemgetter(0, 1))

    count: Counter[str] = Counter()
    lost: defaultdict[str, float] = defaultdict(float)
    kind_count: Counter[str] = Counter()
    kind_lost: defaultdict[str, float] = defaultdict(float)
    big_moves = 0
    big_lost = 0.0
    all_lost = 0.0
    fixes: defaultdict[_FixKey, _Fix] = defaultdict(_Fix)
    fixes_by_opening: defaultdict[_FixKey, _Fix] = defaultdict(_Fix)

    for (
        _, ply, user_color, before_cp, after_cp, reply_san, best_move_san, parent_id,
        move_uci, move_san, best_move_uci, previous_move_uci, opening_name, material, material_fen,
        _, _,
    ) in rows:
        if ply is None:
            continue
        sign = 1 if user_color == "white" else -1
        before = sign * before_cp
        after = sign * after_cp
        loss_cp = before - after
        chance = expected_score(before) - expected_score(after) if loss_cp > 0 else 0.0
        if material is None and material_fen is not None:
            material = compute_position_material(material_fen)
        phase = _phase(ply, material)
        count[phase] += 1
        lost[phase] += chance
        all_lost += chance
        if chance >= BIG_ERROR:
            big_moves += 1
            big_lost += chance
        if phase == "opening":
            if parent_id is not None and move_uci:
                evidence = (
                    max(0, loss_cp), chance, move_san or move_uci, best_move_uci, best_move_san,
                    previous_move_uci, opening_name,
                )
                fixes[parent_id, move_uci, None, None].record(*evidence)
                if (
                    study_opening_fixes is not None
                    and (user_color, opening_name or "") in study_opening_fixes.groups
                ):
                    fixes_by_opening[parent_id, move_uci, user_color, opening_name].record(*evidence)
        else:
            kind = loss_kind(loss_cp, reply_san, best_move_san)
            kind_count[kind] += 1
            kind_lost[kind] += chance

    analyzed = sum(count.values())
    # Each phase's loss is its average per analysed move times how many moves
    # the player made in it, so a library analysed mostly in one phase does not
    # make that phase look like the whole story. The opening's size is exact
    # (a ply count); the rest is split in the proportion analysed.
    later_analyzed = count["middlegame"] + count["endgame"]
    estimated = {
        "opening": float(total_opening),
        "middlegame": (total_decisions - total_opening) * count["middlegame"] / later_analyzed
        if later_analyzed else 0.0,
        "endgame": (total_decisions - total_opening) * count["endgame"] / later_analyzed
        if later_analyzed else 0.0,
    }
    average = {phase: lost[phase] / count[phase] if count[phase] else 0.0 for phase in estimated}
    weighted = {phase: average[phase] * estimated[phase] for phase in estimated}
    weighted_total = sum(weighted.values())
    moves_total = sum(estimated.values())
    phases = [
        PhaseLossOut(
            phase=phase,
            analyzed_decisions=count[phase],
            share_of_moves=round(estimated[phase] / moves_total, 4) if moves_total else 0.0,
            share_of_loss=round(weighted[phase] / weighted_total, 4) if weighted_total else 0.0,
            average_loss=round(average[phase], 4),
        )
        for phase in ("opening", "middlegame", "endgame")
    ]

    later_lost = sum(kind_lost.values())
    kinds = [
        LossKindOut(
            key=key,
            label=label,
            decisions=kind_count[key],
            share_of_loss=round(kind_lost[key] / later_lost, 4) if later_lost else 0.0,
        )
        for key, label in _KIND_LABELS.items()
    ]

    chosen = _rank_fixes(
        fixes, min_occurrences=FIX_MIN_OCCURRENCES, min_loss_cp=FIX_MIN_LOSS_CP,
    )[:FIX_LIMIT]
    study_chosen = (
        _choose_study_fixes(fixes_by_opening, study_opening_fixes.groups)
        if study_opening_fixes is not None else []
    )
    fix_positions = {key[0] for key, _ in chosen + study_chosen}
    fens = {}
    if fix_positions:
        fens = dict(
            (
                await session.execute(
                    select(Position.id, Position.fen).where(
                        Position.id.in_(fix_positions)
                    )
                )
            ).all()
        )
    after_opening = (
        await session.execute(
            text(_AFTER_OPENING_SQL).bindparams(
                bindparam("username", type_=Username),
                bindparam("time_class", type_=Text()),
            ),
            {key: params[key] for key in (
                "username", "color", "time_class", "min_user_rating", "opening_plies", "min_depth",
            )},
        )
    ).all()

    if study_opening_fixes is not None:
        study_opening_fixes.rows.extend(_opening_fix_rows(study_chosen, fens))

    return PointsLostOut(
        username=username,
        color=color,
        time_class=time_class,
        min_user_rating=min_user_rating,
        analyzed_decisions=analyzed,
        total_decisions=total_decisions,
        phases=phases,
        big_error_threshold=BIG_ERROR,
        big_error_share_of_moves=round(big_moves / analyzed, 4) if analyzed else 0.0,
        big_error_share_of_loss=round(big_lost / all_lost, 4) if all_lost else 0.0,
        kinds=kinds,
        opening_fixes=_opening_fix_rows(chosen, fens),
        opening_verdict=opening_verdict(phases),
        out_of_opening=out_of_opening(after_opening),
    )
