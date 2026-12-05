import pytest

from app.services import common_book
from app.services.common_book import get_common_book_moves, is_common_book_move


STARTING_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"


def test_common_book_contains_mainline_starting_moves() -> None:
    moves = {entry["uci"] for entry in get_common_book_moves(STARTING_FEN)}

    assert "e2e4" in moves
    assert "d2d4" in moves
    assert "c2c4" in moves


def test_is_common_book_move_supports_uci_and_san() -> None:
    assert is_common_book_move(STARTING_FEN, "e2e4")
    assert is_common_book_move(STARTING_FEN, None, "e4")
    assert not is_common_book_move(STARTING_FEN, "a2a5")


@pytest.fixture
def book_files(monkeypatch, tmp_path):
    monkeypatch.setattr(common_book, "_book_data_dir", lambda: tmp_path)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    common_book._cached_book_index.cache_clear()
    data = tmp_path / "a.tsv"
    data.write_text("pgn\n1. Ng1f3 d5 2. d4 nonsense\n1. d4 d5 2. Nf3\n1. Nf3 d5 2. d4\n")
    yield data
    common_book._cached_book_index.cache_clear()


def test_reuses_book_index_until_the_tsv_fingerprint_changes(book_files, monkeypatch) -> None:
    built = common_book.load_common_book_index()
    assert built[STARTING_FEN] == {"g1f3": "Ng1f3", "d2d4": "d4"}
    original_build = common_book._build_book_index

    def unexpected_build():
        pytest.fail("The disk cache should supply the unchanged index")

    monkeypatch.setattr(common_book, "_build_book_index", unexpected_build)
    common_book._cached_book_index.cache_clear()
    assert common_book.load_common_book_index() == built

    monkeypatch.setattr(common_book, "_build_book_index", original_build)
    book_files.write_text("pgn\n1. e4 c5\n")
    common_book._cached_book_index.cache_clear()
    assert common_book.load_common_book_index()[STARTING_FEN] == {"e2e4": "e4"}


def test_book_index_builds_when_disk_cache_is_unusable(book_files) -> None:
    cache_path = common_book._book_cache_path()
    cache_path.parent.mkdir(parents=True)
    cache_path.write_bytes(b"invalid JSON")
    expected = common_book._build_book_index()
    assert common_book.load_common_book_index() == expected
    assert cache_path.read_bytes() != b"invalid JSON"

    cache_path.unlink()
    cache_path.parent.rmdir()
    cache_path.parent.write_bytes(b"cache directory unavailable")
    common_book._cached_book_index.cache_clear()
    assert common_book.load_common_book_index() == expected
