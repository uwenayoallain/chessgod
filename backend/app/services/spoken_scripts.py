"""What the voice coach says, as distinct from what the page shows.

A comment is written to be read beside the board: short, exact, notation
where notation is clearer ("Black's back rank", "5...Qf6!"). Read aloud word
for word it sounds like someone reading the page out, which is what it was.
Each built-in comment and Playbook overview therefore has a spoken script in
`app/data/spoken_scripts.json`, written for the ear: contractions, the
student as "you", the opponent's moves said as moves rather than notation.
The script keeps every square the comment names, because the board lights
each square as the voice says it.

The trainers send the same composed text they show ("4... Nxd4. <comment>
5. Qxd4. <comment>"). `humanize` reads that back into its parts, says each
move the way a coach would ("Black takes on d4 with the knight.", "Take
back on d4 with the queen."), and swaps each comment for its script. Text
with no script (an imported study, a line written after the scripts were)
falls back to `chess_to_speech`, the plain reading.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Final, Literal

Side = Literal["white", "black"]

SCRIPTS_PATH: Final = Path(__file__).resolve().parent.parent / "data" / "spoken_scripts.json"

_PIECES: Final = {"K": "king", "Q": "queen", "R": "rook", "B": "bishop", "N": "knight"}

# "4... Nxd4." or "12. O-O-O+!" at the start of the text or of a sentence.
_MOVE_LABEL = re.compile(
    r"""
    (?:^|(?<=[.!?])\s+)
    (?P<num>\d{1,3})(?P<dots>\.\.\.|\.)\s?
    (?P<san>O-O-O|O-O
      |(?P<piece>[KQRBN])(?P<disamb>[a-h]?[1-8]?)(?P<pcap>x)?(?P<pto>[a-h][1-8])
      |(?P<pfile>[a-h])(?:x(?P<pawnto>[a-h][1-8])|(?P<prank>[1-8]))(?:=?(?P<promo>[QRBN]))?)
    (?P<check>[+#])?
    (?:!!|\?\?|!\?|\?!|!|\?)?
    \.(?=\s|$)
    """,
    re.VERBOSE,
)


@lru_cache(maxsize=1)
def scripts() -> dict[str, str]:
    """Written text to its spoken script. Empty when the file is missing, so speech still works."""
    try:
        raw = json.loads(SCRIPTS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(written).strip(): str(spoken).strip() for written, spoken in raw.items() if spoken}


def _colour(mover: Side) -> str:
    return "White" if mover == "white" else "Black"


def speak_move(match: re.Match[str], side: Side | None) -> str:
    """One move as a coach says it: an instruction for the student's side, a report for the other."""
    mover: Side = "black" if match.group("dots") == "..." else "white"
    yours = side is not None and mover == side
    who = _colour(mover)
    san = match.group("san")
    check = match.group("check")

    def finish(said: str) -> str:
        if check == "#":
            return said[:-1] + ", and that's checkmate."
        if check == "+":
            return said[:-1] + ", with check."
        return said

    if san in ("O-O", "O-O-O"):
        wing = "queenside" if san == "O-O-O" else "kingside"
        return finish(f"Castle {wing}." if yours else f"{who} castles {wing}.")

    if piece := match.group("piece"):
        name = _PIECES[piece]
        to = match.group("pto")
        # Nbd2 with knights on b1 and f3: only the notation says which one, so say it too.
        if disamb := match.group("disamb"):
            if len(disamb) == 2:
                which = f"the {name} on {disamb}"
            elif disamb.isalpha():
                which = f"the {disamb}-{name}"
            else:
                which = f"the {name} on rank {disamb}"
        else:
            which = None
        if match.group("pcap"):
            said = (
                f"Take on {to} with {which or 'the ' + name}." if yours
                else f"{who} takes on {to} with {which or 'the ' + name}."
            )
        elif which:
            said = f"{which[0].upper()}{which[1:]} to {to}." if yours else f"{who} plays {which} to {to}."
        else:
            said = f"{name.capitalize()} to {to}." if yours else f"{who} plays {name} to {to}."
        return finish(said)

    pfile = match.group("pfile")
    promo = match.group("promo")
    if to := match.group("pawnto"):
        said = (
            f"Take on {to} with the {pfile}-pawn." if yours else f"{who} takes on {to} with the {pfile}-pawn."
        )
    else:
        to = f"{pfile}{match.group('prank')}"
        said = f"Push the pawn to {to}." if yours else f"{who} pushes the pawn to {to}."
    if promo:
        said = said[:-1] + f", and it becomes a {_PIECES[promo]}."
    return finish(said)


def humanize(text: str, side: Side | None = None) -> str:
    """The words the voice should say for `text`, which is what a trainer shows on screen."""
    # Imported here: study_tts imports this module.
    from app.services.study_tts import chess_to_speech

    text = text.strip()
    table = scripts()
    if text in table:
        return table[text]

    matches = list(_MOVE_LABEL.finditer(text))
    if not matches:
        return chess_to_speech(text)

    def comment(chunk: str) -> str:
        chunk = chunk.strip()
        if not chunk:
            return ""
        return table.get(chunk) or chess_to_speech(chunk)

    parts = [comment(text[: matches[0].start()])]
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        parts.append(speak_move(match, side))
        parts.append(comment(text[match.end():end]))
    return re.sub(r"\s+", " ", " ".join(part for part in parts if part)).strip()


# --------------------------------------------------------------------------
# Checking a script against the comment it speaks
# --------------------------------------------------------------------------

_SQUARE = re.compile(r"(?<![A-Za-z0-9])[a-h][1-8](?![A-Za-z0-9])")
_FILE = re.compile(r"\b[a-h]-file\b", re.IGNORECASE)
_RANK_PHRASE = re.compile(
    r"\b(back|first|second|third|fourth|fifth|sixth|seventh|eighth|1st|2nd|3rd|[4-8]th)[ -]ranks?\b", re.IGNORECASE,
)
_NOTATION = re.compile(r"(?<![A-Za-z])(?:[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8]|O-O(?:-O)?|\d+\.\.\.)")


def script_problems(written: str, spoken: str) -> list[str]:
    """Why `spoken` cannot stand in for `written`; empty when it can.

    The board lights what the voice names, so a script names exactly the
    squares, files and ranks its comment does, and says moves in words.
    """
    from app.services.study_tts import chess_to_speech

    problems = []
    plain = chess_to_speech(written)
    if not spoken.strip():
        return ["empty"]
    if set(_SQUARE.findall(plain)) != set(_SQUARE.findall(spoken)):
        problems.append(
            f"squares differ: written {sorted(set(_SQUARE.findall(plain)))}, spoken {sorted(set(_SQUARE.findall(spoken)))}"
        )
    for pattern, what in ((_FILE, "files"), (_RANK_PHRASE, "ranks")):
        want = {match.lower().replace(" ", "-") for match in (m.group(0) for m in pattern.finditer(plain))}
        have = {match.lower().replace(" ", "-") for match in (m.group(0) for m in pattern.finditer(spoken))}
        wanted, had = {w.split("-")[0] for w in want}, {h.split("-")[0] for h in have}
        if wanted - had:
            problems.append(f"{what} the comment names are missing: {sorted(want)}")
        # The board lights what she says, so an extra file or rank lights squares
        # the page never mentions.
        if had - wanted:
            problems.append(f"{what} the comment does not name: {sorted(had - wanted)}")
    if _NOTATION.search(spoken):
        problems.append(f"notation left in: {_NOTATION.search(spoken).group(0)}")
    if "\u2014" in spoken:
        problems.append("em dash")
    if len(spoken) > len(plain) * 1.6 + 60:
        problems.append(f"too long: {len(spoken)} chars for {len(plain)}")
    return problems


if __name__ == "__main__":  # pragma: no cover - python -m app.services.spoken_scripts FILE.json
    import sys

    data = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    pairs = data.items() if isinstance(data, dict) else ((row["text"], row["script"]) for row in data)
    bad = 0
    for written, spoken in pairs:
        if found := script_problems(written, spoken):
            bad += 1
            print(f"- {written[:80]!r}\n    {'; '.join(found)}")
    print(f"{bad} problem scripts")
    raise SystemExit(1 if bad else 0)
