#!/usr/bin/env python3
"""Accuracy, tactical soundness, and board-fact auditor for ChessGod study courses and playbooks.

Runs two complementary checks across every built-in course and playbook:
1. Structural & chess-fact checks via python-chess:
   - Move legality, PGN parsing, comment coverage, em-dash bans.
   - Playbook tabiya FEN legality, course_preset_id/course_chapters validity, color alignment.
   - Tabiya material: two bishops on one square colour, more promoted pieces than missing
     pawns allow, or a "<piece> endgame" label on a board where one side lacks that piece.
   - Course chapter start FENs are legal positions.
   - Arrow ([%cal]) and highlight ([%csl]) coordinate validity.
   - Piece-on-square prose claims ("knight on c6", "bishop on b5", etc.) verified against
     the actual board state immediately before and after each move.
2. Stockfish 19 WASM engine check (via scripts/engine/audit_courses_sf19.mjs):
   - Evaluates every unique position before and after every player move (`side == "you"`).
   - Flags recommended moves with centipawn loss above threshold or missed/allowed mates.
   - Flags opponent blunders from a still-open position that nothing explains. A course may
     show a bad move on purpose (a trap, a gambit, a sideline to refute), so a blunder is
     reported only when the player's reply that punishes it carries no comment.
   - Flags an opening playbook whose tabiya is already lost for the playbook's own side.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import chess  # noqa: E402
from app.services.study_courses import BUILTIN_COURSE_PRESETS, parse_pgn_chapters  # noqa: E402
from app.services.study_curriculum import PLAYBOOKS  # noqa: E402

PIECE_WORD_TO_TYPE = {
    "pawn": chess.PAWN,
    "knight": chess.KNIGHT,
    "bishop": chess.BISHOP,
    "rook": chess.ROOK,
    "queen": chess.QUEEN,
    "king": chess.KING,
}

# Matches concrete present-tense claims like "the knight on c6" or "bishop on b5"
# while ignoring hypothetical/future contexts preceded by "to", "lands on", "wants", "reaches", etc.
PIECE_ON_SQ_RE = re.compile(
    r"(?<!\bto\s)(?<!\bfor\s)(?<!\binto\s)"
    r"\b(?:the\s+|your\s+|white'?s\s+|black'?s\s+|his\s+|her\s+|enemy\s+)?"
    r"(pawn|knight|bishop|rook|queen|king)\s+on\s+([a-h][1-8])\b",
    re.IGNORECASE,
)

HYPOTHETICAL_PREFIX_RE = re.compile(
    r"\b(?:put|puts|putting|place|places|placing|land|lands|landing|reach|reaches|reaching|"
    r"aim|aims|aiming|plant|plants|planting|trade|trades|trading|wants?|would|could|should|"
    r"might|may|if|later|next|eventually|keep|keeps|keeping|prevents?|stops?|denies?|deny|"
    r"forbids?|forbid|eyes?|eyeing|re-?routes?|rerouting|heads?|heading|drops?|dropping|"
    r"jumps?|jumping|hops?|hopping|sits?|goes?|going|comes?|coming|gets?|getting|had|was|were|"
    r"no|not|without|instead\s+of|rather\s+than)\s+(?:a\s+|an\s+|the\s+|your\s+|white'?s\s+|black'?s\s+|enemy\s+|another\s+)?$",
    re.IGNORECASE,
)

SQUARE_RE = re.compile(r"^[a-h][1-8]$")

STARTING_COUNTS = {chess.KNIGHT: 2, chess.BISHOP: 2, chess.ROOK: 2, chess.QUEEN: 1}
ENDGAME_LABEL_RE = re.compile(r"\b(pawn|knight|bishop|rook|queen)\s+endgame", re.IGNORECASE)
# An opening tabiya already this bad for the side the playbook teaches is a wrong position.
OPENING_TABIYA_FLOOR_CP = -80
# An opponent move losing this much from a position not yet decided is a blunder.
OPPONENT_BLUNDER_CP = 200
# Positions searched per engine run; the cache is saved after each.
CHUNK_POSITIONS = 150
DECIDED_CP = 300


def material_issues(board: chess.Board) -> list[str]:
    """What about the pieces on this board no game could have produced, or almost none."""
    problems = []
    for color in (chess.WHITE, chess.BLACK):
        name = "White" if color == chess.WHITE else "Black"
        bishops = board.pieces(chess.BISHOP, color)
        light = sum(1 for sq in bishops if (chess.square_file(sq) + chess.square_rank(sq)) % 2 == 1)
        dark = len(bishops) - light
        if light > 1 or dark > 1:
            # Possible only by promoting to a bishop: in a study position it is a typo.
            problems.append(f"{name} has two bishops on {'light' if light > 1 else 'dark'} squares")
        promoted = sum(
            max(0, len(board.pieces(piece, color)) - start) for piece, start in STARTING_COUNTS.items()
        )
        missing_pawns = 8 - len(board.pieces(chess.PAWN, color))
        if promoted > missing_pawns:
            problems.append(f"{name} has {promoted} extra pieces but only {missing_pawns} pawns gone")
    return problems


def label_material_issues(board: chess.Board, label: str) -> list[str]:
    """A "rook endgame" label on a board where a side has no rook, and so on."""
    problems = []
    for match in ENDGAME_LABEL_RE.finditer(label):
        piece = PIECE_WORD_TO_TYPE[match.group(1).lower()]
        for color in (chess.WHITE, chess.BLACK):
            if not board.pieces(piece, color):
                problems.append(
                    f"label says '{match.group(0)}' but {'White' if color else 'Black'} has no {match.group(1).lower()}"
                )
    return problems


def eval_to_mover_cp(info: dict[str, Any] | None, mover_is_white: bool) -> int | None:
    if not info or info.get("error"):
        return None
    mate = info.get("evalMate")
    if mate is not None:
        # Convert forced mate to a large centipawn score from White's view.
        white_cp = (10000 - min(abs(int(mate)), 99) * 50) * (1 if int(mate) > 0 else -1)
    else:
        cp = info.get("evalCp")
        if cp is None:
            return None
        white_cp = int(cp)
    return white_cp if mover_is_white else -white_cp


def check_playbooks() -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    presets = BUILTIN_COURSE_PRESETS
    parsed_counts = {}
    for cid, c in presets.items():
        parsed = parse_pgn_chapters(c["pgn"], c["color"])
        parsed_counts[cid] = len(parsed)

    for pb in PLAYBOOKS:
        # Em-dash scan across all text fields
        texts = [
            pb.title,
            pb.subtitle,
            pb.summary,
            pb.tabiya_label or "",
            *pb.core_ideas,
            *pb.white_plans,
            *pb.black_plans,
            *pb.key_breaks,
            *pb.piece_guide,
            *pb.checklist,
            *pb.common_traps,
        ]
        for t in texts:
            if "\u2014" in t:
                issues.append({"kind": "em_dash", "scope": f"playbook:{pb.id}", "detail": t[:80]})

        if pb.tabiya_fen:
            try:
                board = chess.Board(pb.tabiya_fen)
                if not board.is_valid():
                    issues.append({"kind": "invalid_fen", "scope": f"playbook:{pb.id}", "detail": pb.tabiya_fen})
                for problem in material_issues(board):
                    issues.append({"kind": "impossible_material", "scope": f"playbook:{pb.id}", "detail": problem})
                label = f"{pb.tabiya_label or ''} {pb.structure_name or ''}"
                for problem in label_material_issues(board, label):
                    issues.append({"kind": "label_material", "scope": f"playbook:{pb.id}", "detail": problem})
            except Exception as exc:
                issues.append({"kind": "invalid_fen", "scope": f"playbook:{pb.id}", "detail": str(exc)})

        cid = pb.course_preset_id
        if cid:
            if cid not in presets:
                issues.append({"kind": "missing_course", "scope": f"playbook:{pb.id}", "detail": cid})
            else:
                course = presets[cid]
                if pb.color in ("white", "black") and course["color"] != pb.color:
                    issues.append(
                        {
                            "kind": "color_mismatch",
                            "scope": f"playbook:{pb.id}",
                            "detail": f"playbook={pb.color} vs course={cid} ({course['color']})",
                        }
                    )
                chapters = getattr(pb, "course_chapters", ()) or ()
                max_ch = parsed_counts[cid]
                for ch_idx in chapters:
                    if not (1 <= ch_idx <= max_ch):
                        issues.append(
                            {
                                "kind": "bad_chapter_index",
                                "scope": f"playbook:{pb.id}",
                                "detail": f"chapter {ch_idx} out of range 1..{max_ch} for {cid}",
                            }
                        )
    return issues


def collect_courses_and_fact_checks() -> tuple[
    list[dict[str, Any]], list[dict[str, Any]], list[str], list[dict[str, Any]]
]:
    moves_to_eval: list[dict[str, Any]] = []
    opponent_moves: list[dict[str, Any]] = []
    fact_issues: list[dict[str, Any]] = []
    fens_needed: set[str] = set()

    for cid, preset in BUILTIN_COURSE_PRESETS.items():
        color = preset["color"]
        if "\u2014" in preset["pgn"] or "\u2014" in preset["title"] or "\u2014" in preset.get("description", ""):
            fact_issues.append({"kind": "em_dash", "scope": f"course:{cid}", "detail": "em dash found in course"})

        chapters = parse_pgn_chapters(preset["pgn"], color)
        for ch_idx, ch in enumerate(chapters, start=1):
            start_board = chess.Board(ch["start_fen"])
            if not start_board.is_valid():
                fact_issues.append({"kind": "invalid_start_fen", "scope": f"{cid} / ch{ch_idx}", "detail": ch["start_fen"]})
            for problem in material_issues(start_board):
                fact_issues.append({"kind": "impossible_material", "scope": f"{cid} / ch{ch_idx}", "detail": problem})
            for line_idx, line in enumerate(ch["lines"], start=1):
                loc_base = f"{cid} / ch{ch_idx} ({ch['title']}) / line{line_idx} ({line['title']})"
                for m_idx, mv in enumerate(line["moves"]):
                    fen_before = mv["fen"]
                    uci = mv["uci"]
                    san = mv["san"]
                    comment = mv.get("comment") or ""
                    side = mv["side"]
                    loc = f"{loc_base} / ply{m_idx + 1} {san}"

                    board_before = chess.Board(fen_before)
                    move_obj = chess.Move.from_uci(uci)
                    if move_obj not in board_before.legal_moves:
                        fact_issues.append({"kind": "illegal_move", "scope": loc, "detail": f"uci={uci}"})
                        continue
                    board_after = board_before.copy()
                    board_after.push(move_obj)
                    fen_after = board_after.fen()

                    # Validate arrows & highlights
                    for arrow in mv.get("arrows") or []:
                        frm, to = arrow.get("from", ""), arrow.get("to", "")
                        if not (SQUARE_RE.match(frm) and SQUARE_RE.match(to)) or frm == to:
                            fact_issues.append({"kind": "bad_arrow", "scope": loc, "detail": str(arrow)})
                    for hl in mv.get("highlights") or []:
                        sq = hl.get("square", "")
                        if not SQUARE_RE.match(sq):
                            fact_issues.append({"kind": "bad_highlight", "scope": loc, "detail": str(hl)})

                    # Validate concrete piece-on-square claims against before/after boards
                    if comment:
                        for match in PIECE_ON_SQ_RE.finditer(comment):
                            prefix = comment[max(0, match.start() - 40) : match.start()]
                            if HYPOTHETICAL_PREFIX_RE.search(prefix):
                                continue
                            piece_word = match.group(1).lower()
                            sq_name = match.group(2).lower()
                            expected_type = PIECE_WORD_TO_TYPE[piece_word]
                            sq = chess.parse_square(sq_name)
                            p_before = board_before.piece_at(sq)
                            p_after = board_after.piece_at(sq)
                            has_before = p_before is not None and p_before.piece_type == expected_type
                            has_after = p_after is not None and p_after.piece_type == expected_type
                            if not (has_before or has_after):
                                fact_issues.append(
                                    {
                                        "kind": "piece_square_mismatch",
                                        "scope": loc,
                                        "claim": f"{piece_word} on {sq_name}",
                                        "before": p_before.symbol() if p_before else ".",
                                        "after": p_after.symbol() if p_after else ".",
                                        "comment": comment,
                                    }
                                )

                    if side == "opponent":
                        reply = line["moves"][m_idx + 1] if m_idx + 1 < len(line["moves"]) else None
                        fens_needed.add(fen_before)
                        fens_needed.add(fen_after)
                        opponent_moves.append(
                            {
                                "course_id": cid,
                                "chapter": ch_idx,
                                "line_title": line["title"],
                                "ply": m_idx + 1,
                                "san": san,
                                "uci": uci,
                                "fen_before": fen_before,
                                "fen_after": fen_after,
                                "mover_is_white": board_before.turn == chess.WHITE,
                                "reply_san": reply["san"] if reply else None,
                                # The lesson that names the blunder: its own comment or the punishing reply's.
                                "explained": bool(comment or (reply and reply.get("comment"))),
                            }
                        )

                    if side == "you":
                        fens_needed.add(fen_before)
                        fens_needed.add(fen_after)
                        moves_to_eval.append(
                            {
                                "course_id": cid,
                                "chapter": ch_idx,
                                "chapter_title": ch["title"],
                                "line_title": line["title"],
                                "ply": m_idx + 1,
                                "san": san,
                                "uci": uci,
                                "fen_before": fen_before,
                                "fen_after": fen_after,
                                "mover_is_white": board_before.turn == chess.WHITE,
                                "comment": comment,
                            }
                        )

    for pb in PLAYBOOKS:
        if pb.tabiya_fen:
            try:
                fens_needed.add(chess.Board(pb.tabiya_fen).fen())
            except ValueError:
                pass

    return moves_to_eval, fact_issues, sorted(fens_needed), opponent_moves


def run_sf19_batch(
    fens: list[str],
    depth: int,
    workers: int,
    cache_path: Path | None = None,
) -> dict[str, Any]:
    cached: dict[str, Any] = {}
    if cache_path and cache_path.exists():
        try:
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
            if raw.get("depth") == depth and isinstance(raw.get("results"), dict):
                cached = raw["results"]
        except Exception:
            cached = {}

    missing = [fen for fen in fens if fen not in cached or cached[fen].get("error")]
    if not missing:
        return cached

    script = ROOT / "scripts" / "engine" / "audit_courses_sf19.mjs"
    out_file = (cache_path.with_suffix(".batch.json") if cache_path else Path("/tmp/sf19-audit-batch.json"))
    merged = dict(cached)
    # Searched in chunks, and the cache is saved after each one: a deep run over the
    # whole curriculum takes the best part of an hour on this laptop, and one that was
    # stopped part way lost everything it had searched.
    for start in range(0, len(missing), CHUNK_POSITIONS):
        chunk = missing[start:start + CHUNK_POSITIONS]
        payload = json.dumps({"fens": chunk, "depth": depth, "workers": workers, "outputPath": str(out_file)})
        proc = subprocess.run(
            ["node", str(script)],
            input=payload,
            text=True,
            capture_output=True,
            check=True,
        )
        if proc.stderr.strip():
            print(proc.stderr.strip(), file=sys.stderr)
        merged.update(json.loads(out_file.read_text(encoding="utf-8"))["results"])
        try:
            out_file.unlink()
        except OSError:
            pass
        if cache_path:
            cache_path.write_text(json.dumps({"depth": depth, "results": merged}), encoding="utf-8")
        print(f"[sf19-audit] {min(start + CHUNK_POSITIONS, len(missing))}/{len(missing)} searched", file=sys.stderr)
    return merged


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit built-in ChessGod study courses and playbooks.")
    parser.add_argument("--depth", type=int, default=15, help="Stockfish 19 search depth (default: 15)")
    parser.add_argument("--workers", type=int, default=4, help="Parallel Stockfish 19 workers (default: 4)")
    parser.add_argument("--threshold", type=int, default=75, help="Flag player moves with cp_loss >= threshold")
    parser.add_argument("--skip-engine", action="store_true", help="Run only structural and board-fact checks")
    parser.add_argument("--cache", type=str, default="/tmp/chessgod-sf19-course-cache.json", help="FEN eval cache file")
    parser.add_argument("--json-out", type=str, default="", help="Optional path to write full JSON report")
    args = parser.parse_args()

    t0 = time.monotonic()
    pb_issues = check_playbooks()
    moves_to_eval, fact_issues, unique_fens, opponent_moves = collect_courses_and_fact_checks()

    print(
        f"Auditing {len(BUILTIN_COURSE_PRESETS)} courses ({len(moves_to_eval)} player moves, "
        f"{len(unique_fens)} unique FENs) and {len(PLAYBOOKS)} playbooks..."
    )

    engine_flags: list[dict[str, Any]] = []
    engine_errors = 0
    if not args.skip_engine:
        t_eng = time.monotonic()
        cache_path = Path(args.cache) if args.cache else None
        evals = run_sf19_batch(unique_fens, depth=args.depth, workers=args.workers, cache_path=cache_path)
        elapsed_eng = time.monotonic() - t_eng
        print(f"Stockfish 19 evaluated {len(unique_fens)} FENs at depth {args.depth} in {elapsed_eng:.1f}s.")

        for item in moves_to_eval:
            before = evals.get(item["fen_before"])
            after = evals.get(item["fen_after"])
            if not before or not after or before.get("error") or after.get("error"):
                engine_errors += 1
                continue
            best_uci = before.get("bestMoveUci")
            if best_uci == item["uci"]:
                cp_loss = 0
            else:
                best_cp = eval_to_mover_cp(before, item["mover_is_white"])
                after_cp = eval_to_mover_cp(after, item["mover_is_white"])
                if best_cp is None or after_cp is None:
                    continue
                cp_loss = max(0, best_cp - after_cp)

            if cp_loss >= args.threshold:
                board_b = chess.Board(item["fen_before"])
                best_san = board_b.san(chess.Move.from_uci(best_uci)) if best_uci else "?"
                engine_flags.append(
                    {
                        **item,
                        "cp_loss": cp_loss,
                        "best_uci": best_uci,
                        "best_san": best_san,
                        "best_eval_cp": eval_to_mover_cp(before, item["mover_is_white"]),
                        "after_eval_cp": eval_to_mover_cp(after, item["mover_is_white"]),
                    }
                )
        engine_flags.sort(key=lambda r: (-r["cp_loss"], r["course_id"], r["chapter"], r["ply"]))

        # Bad opponent moves are allowed: traps, gambits and sidelines are the lesson.
        # What is not allowed is one nobody explains, in a position still in the balance.
        for item in opponent_moves:
            before = evals.get(item["fen_before"])
            after = evals.get(item["fen_after"])
            if item["explained"] or not before or not after or before.get("bestMoveUci") == item["uci"]:
                continue
            best_cp = eval_to_mover_cp(before, item["mover_is_white"])
            after_cp = eval_to_mover_cp(after, item["mover_is_white"])
            if best_cp is None or after_cp is None or abs(best_cp) >= DECIDED_CP:
                continue
            if best_cp - after_cp >= OPPONENT_BLUNDER_CP:
                fact_issues.append({
                    "kind": "unexplained_opponent_blunder",
                    "scope": f"{item['course_id']} / ch{item['chapter']} ({item['line_title']}) / ply{item['ply']} {item['san']}",
                    "detail": f"loses {best_cp - after_cp} cp ({best_cp:+d} -> {after_cp:+d}); reply {item['reply_san']} has no comment",
                })

        for pb in PLAYBOOKS:
            if not pb.tabiya_fen or pb.category != "opening" or pb.color not in ("white", "black"):
                continue
            try:
                info = evals.get(chess.Board(pb.tabiya_fen).fen())
            except ValueError:
                continue  # Reported as invalid_fen by check_playbooks.
            cp = eval_to_mover_cp(info, pb.color == "white")
            if cp is not None and cp < OPENING_TABIYA_FLOOR_CP:
                pb_issues.append({
                    "kind": "lost_tabiya",
                    "scope": f"playbook:{pb.id}",
                    "detail": f"{cp:+d} cp for {pb.color} before the lesson starts: {pb.tabiya_fen}",
                })

    report = {
        "courses": len(BUILTIN_COURSE_PRESETS),
        "playbooks": len(PLAYBOOKS),
        "player_moves_checked": len(moves_to_eval),
        "unique_fens": len(unique_fens),
        "depth": None if args.skip_engine else args.depth,
        "threshold_cp": args.threshold,
        "elapsed_s": round(time.monotonic() - t0, 2),
        "playbook_issues": pb_issues,
        "fact_issues": fact_issues,
        "engine_errors": engine_errors,
        "engine_flags": engine_flags,
    }

    if args.json_out:
        Path(args.json_out).write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(f"\n=== SUMMARY ({report['elapsed_s']}s) ===")
    print(f"Playbook issues:        {len(pb_issues)}")
    print(f"Board/prose fact flags: {len(fact_issues)}")
    if not args.skip_engine:
        print(f"Engine errors:          {engine_errors}")
        print(f"Moves >= {args.threshold} cp loss:   {len(engine_flags)}")

    if pb_issues:
        print("\n--- Playbook Issues ---")
        for issue in pb_issues:
            print(" ", issue)

    if fact_issues:
        print("\n--- Board / Prose Fact Flags ---")
        for issue in fact_issues:
            print(" ", issue)

    if engine_flags:
        print(f"\n--- Top Engine Flags (>= {args.threshold} cp loss) ---")
        for f in engine_flags[:40]:
            print(
                f"  [-{f['cp_loss']:4} cp] {f['course_id']} ch{f['chapter']} ({f['line_title']}) "
                f"ply {f['ply']}: played {f['san']} (after {f['after_eval_cp']:+d}), "
                f"SF19 best {f['best_san']} ({f['best_eval_cp']:+d}) | {f['comment'][:90]}"
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
