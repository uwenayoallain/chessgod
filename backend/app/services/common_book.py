from __future__ import annotations

import csv
import os
import threading
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile

import chess
import orjson

from app.utils.fen import normalize_fen


BOOK_TSV_FILES = ("a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv")
type BookIndex = dict[str, dict[str, str]]
type _BookBranch = dict[str, tuple[chess.Move, _BookBranch]]


def _book_data_dir() -> Path:
    return Path(__file__).resolve().parent.parent / "data" / "openings"


def _extract_san_moves(pgn_line: str) -> list[str]:
    tokens = pgn_line.strip().split()
    moves: list[str] = []

    for token in tokens:
        stripped = token.strip()
        if not stripped:
            continue
        if stripped in {"1-0", "0-1", "1/2-1/2", "*"}:
            continue
        if stripped[0].isdigit() and "." in stripped:
            if stripped.endswith("..."):
                continue
            parts = stripped.split(".")
            san = parts[-1].strip()
            if san:
                moves.append(san)
            continue
        moves.append(stripped)

    return moves


def _build_book_index() -> BookIndex:
    book_index: BookIndex = {}
    data_dir = _book_data_dir()
    board = chess.Board()
    root: _BookBranch = {}
    path: list[tuple[str, _BookBranch]] = []

    for filename in BOOK_TSV_FILES:
        file_path = data_dir / filename
        if not file_path.exists():
            continue

        with file_path.open("r", encoding="utf-8") as handle:
            reader = csv.DictReader(handle, delimiter="\t")
            for row in reader:
                pgn_line = (row.get("pgn") or "").strip()
                if not pgn_line:
                    continue

                moves = _extract_san_moves(pgn_line)
                shared = 0
                for san, (previous_san, _) in zip(moves, path):
                    if san != previous_san:
                        break
                    shared += 1
                while len(path) > shared:
                    path.pop()
                    board.pop()

                branch = path[-1][1] if path else root
                for san in moves[shared:]:
                    edge = branch.get(san)
                    if edge is None:
                        try:
                            move = board.parse_san(san)
                        except ValueError:
                            break
                        # Visit rows in file order to preserve the first SAN
                        # seen for a move, including across transpositions.
                        parent_fen = normalize_fen(board.fen())
                        book_index.setdefault(parent_fen, {}).setdefault(move.uci(), san)
                        edge = branch[san] = (move, {})
                    move, branch = edge
                    board.push(move)
                    path.append((san, branch))

    return book_index


def _book_fingerprint() -> list[list[str | int]]:
    directory = _book_data_dir()
    fingerprint: list[list[str | int]] = []
    for name in BOOK_TSV_FILES:
        try:
            stat = (directory / name).stat()
        except FileNotFoundError:
            continue
        fingerprint.append([name, stat.st_size, stat.st_mtime_ns])
    return fingerprint


def _book_cache_path() -> Path:
    cache_home = os.environ.get("XDG_CACHE_HOME")
    directory = Path(cache_home) if cache_home else Path.home() / ".cache"
    return directory / "chessgod" / "common-book-v1.json"


def _write_book_cache(path: Path, fingerprint: list[list[str | int]], index: BookIndex) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    payload = orjson.dumps([fingerprint, index])
    with NamedTemporaryFile(dir=path.parent, delete=False) as file:
        partial = Path(file.name)
        try:
            file.write(payload)
            file.close()
            partial.replace(path)
        finally:
            partial.unlink(missing_ok=True)


@lru_cache(maxsize=1)
def _cached_book_index() -> BookIndex:
    try:
        path = _book_cache_path()
        fingerprint = _book_fingerprint()
    except (OSError, RuntimeError):
        return _build_book_index()
    try:
        stored_fingerprint, index = orjson.loads(path.read_bytes())
        if stored_fingerprint == fingerprint and isinstance(index, dict):
            return index
    except (OSError, TypeError, ValueError):
        pass

    index = _build_book_index()
    try:
        if _book_fingerprint() == fingerprint:
            _write_book_cache(path, fingerprint, index)
    except OSError:
        pass
    return index


# Share one load between startup warm-up and early requests.
_build_lock = threading.Lock()


def load_common_book_index() -> BookIndex:
    with _build_lock:
        return _cached_book_index()


def get_common_book_moves(fen: str) -> list[dict[str, str | None]]:
    moves = load_common_book_index().get(normalize_fen(fen), {})
    return [{"uci": uci, "san": san} for uci, san in sorted(moves.items())]


def is_common_book_move(
    fen: str, move_uci: str | None, move_san: str | None = None
) -> bool:
    moves = load_common_book_index().get(normalize_fen(fen), {})
    if move_uci and move_uci in moves:
        return True
    if move_san and move_san in moves.values():
        return True
    return False


def common_book_move_keys(fen: str) -> tuple[frozenset[str], frozenset[str]]:
    """Return (uci set, san set) of book moves for a position, computed once so
    callers checking many candidate moves for the same FEN avoid re-normalising
    the FEN and re-scanning the values on every move."""
    moves = load_common_book_index().get(normalize_fen(fen), {})
    return frozenset(moves.keys()), frozenset(moves.values())
