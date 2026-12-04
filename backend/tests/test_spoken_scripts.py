"""The voice says a script written for the ear, not the comment shown on the page."""

from __future__ import annotations

import pytest

from app.services import spoken_scripts
from app.services.spoken_scripts import humanize, script_problems, scripts
from app.services.study_courses import BUILTIN_COURSE_PRESETS, parse_pgn_chapters
from app.services.study_curriculum import PLAYBOOKS
from app.services.study_tts import playbook_speech, prewarm_items


def built_in_texts() -> set[str]:
    texts = {playbook_speech(playbook) for playbook in PLAYBOOKS}
    for preset in BUILTIN_COURSE_PRESETS.values():
        for chapter in parse_pgn_chapters(preset["pgn"], preset["color"]):
            for line in chapter["lines"]:
                texts.update((move.get("comment") or "").strip() for move in line["moves"])
    texts.discard("")
    return texts


def test_every_built_in_comment_and_playbook_has_a_spoken_script():
    # A comment edited or added without its script falls back to being read
    # out word for word, which is what the player asked to stop.
    missing = sorted(built_in_texts() - set(scripts()))
    assert missing == [], f"{len(missing)} texts have no spoken script, e.g. {missing[:3]}"


def test_every_script_names_what_its_comment_names_and_reads_as_speech():
    bad = {written: problems for written, spoken in scripts().items() if (problems := script_problems(written, spoken))}
    assert bad == {}


def test_a_script_must_keep_the_squares_the_board_lights():
    assert script_problems("Recount the defenders of e1.", "Count the defenders again.")
    assert script_problems("Play 5...Qf6 here.", "Play Qf6 here.")
    assert not script_problems("Play 5...Qf6 here.", "Bring the queen to f6 here.")


@pytest.mark.parametrize(
    ("text", "side", "spoken"),
    [
        ("4... Nxd4.", "white", "Black takes on d4 with the knight."),
        ("5. Qxd4.", "white", "Take on d4 with the queen."),
        ("9... O-O.", "black", "Castle kingside."),
        ("9... O-O.", "white", "Black castles kingside."),
        ("2... Re1+.", "white", "Black plays rook to e1, with check."),
        ("8. exd5.", "white", "Take on d5 with the e-pawn."),
        ("3. e4.", "white", "Push the pawn to e4."),
        ("20. Qh7#.", "white", "Queen to h7, and that's checkmate."),
        ("40. b8=Q+.", "white", "Push the pawn to b8, and it becomes a queen, with check."),
        # Only the notation says which piece, so the voice says it too.
        ("7. Nbd2.", "white", "The b-knight to d2."),
        ("7. Nbd2.", "black", "White plays the b-knight to d2."),
        ("9. Nfxd4.", "white", "Take on d4 with the f-knight."),
        ("12... R1e2.", "black", "The rook on rank 1 to e2."),
    ],
)
def test_moves_are_said_as_a_coach_says_them(text, side, spoken):
    assert humanize(text, side) == spoken


def test_a_composed_line_swaps_each_comment_for_its_script(monkeypatch):
    monkeypatch.setattr(spoken_scripts, "scripts", lambda: {
        "Black gives up the knight.": "Black hands over the knight here.",
        "Recapture.": "And you take it back.",
    })
    text = "4... Nxd4. Black gives up the knight. 5. Qxd4. Recapture."
    assert humanize(text, "white") == (
        "Black takes on d4 with the knight. Black hands over the knight here. "
        "Take on d4 with the queen. And you take it back."
    )


def test_text_without_a_script_is_still_read(monkeypatch):
    monkeypatch.setattr(spoken_scripts, "scripts", lambda: {})
    assert humanize("5. Nf3. Develop with Nf3.", "white") == "Knight to f3. Develop with Knight to f3."


def test_each_line_is_prewarmed_for_the_side_it_is_read_for():
    sides = {preset["color"] for preset in BUILTIN_COURSE_PRESETS.values()}
    assert {side for _, side in prewarm_items()} >= sides
