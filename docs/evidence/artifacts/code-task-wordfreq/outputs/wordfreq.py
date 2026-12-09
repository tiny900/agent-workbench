#!/usr/bin/env python3
"""wordfreq - count the most frequent words in a text file.

Words are maximal runs of letters/digits; punctuation, whitespace and
underscores act as separators, and words are compared case-insensitively
(str.casefold).  CJK ideographs are counted one character at a time, since
a Chinese word segmenter is out of scope for a small command line tool.

Examples
--------
    python3 outputs/wordfreq.py README.md --top 10
    cat notes.txt | python3 outputs/wordfreq.py - --top 5
    python3 outputs/wordfreq.py README.md --top 5 --json
    python3 outputs/wordfreq.py README.md --stopwords stopwords.txt
"""

from __future__ import annotations

import argparse
import json
import re
import string
import sys
from collections import Counter
from typing import Iterable, List, Optional, Sequence, Set, Tuple

__all__ = [
    "tokenize",
    "count_words",
    "top_words",
    "load_stopwords",
    "read_text",
    "format_json",
    "main",
]

# Code point ranges of CJK ideographs (and Japanese kanji).  Characters in
# these ranges are counted individually.
_CJK_RANGES = (
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
    (0x20000, 0x2A6DF),
    (0x2A700, 0x2EBEF),
    (0x2F800, 0x2FA1F),
)

# Stopword files may hold one word per line or several words separated by
# whitespace, commas or semicolons.
_STOPWORD_SEPARATORS = " \t\r\n\f\v,;"
_STOPWORD_SPLIT_RE = re.compile("[" + re.escape(_STOPWORD_SEPARATORS) + "]+")

# Characters trimmed from both ends of a stopword entry.
_STOPWORD_TRIM = string.punctuation + " \t\r\n\f\v" + "\"'“”‘’—–…"


def _is_cjk(char: str) -> bool:
    """Return True when *char* is a CJK ideograph."""
    code = ord(char)
    return any(low <= code <= high for low, high in _CJK_RANGES)


def tokenize(text: str) -> List[str]:
    """Split *text* into words.

    Letters and digits form words; everything else (punctuation, whitespace,
    underscores) separates them.  CJK ideographs are returned one per token.
    The original casing is preserved.
    """
    tokens: List[str] = []
    buffer: List[str] = []
    for char in text:
        if _is_cjk(char):
            if buffer:
                tokens.append("".join(buffer))
                buffer = []
            tokens.append(char)
        elif char.isalnum():
            buffer.append(char)
        else:
            if buffer:
                tokens.append("".join(buffer))
                buffer = []
    if buffer:
        tokens.append("".join(buffer))
    return tokens


def count_words(
    text: str, stopwords: Optional[Iterable[str]] = None
) -> Counter:
    """Return a Counter of case-folded words in *text*.

    Words listed in *stopwords* are left out of the counter entirely.
    """
    excluded = {word.casefold() for word in stopwords} if stopwords else set()
    return Counter(
        token.casefold() for token in tokenize(text) if token.casefold() not in excluded
    )


def top_words(
    counts: Counter, top: int = 10, min_count: int = 1
) -> List[Tuple[str, int]]:
    """Return the most frequent ``(word, count)`` pairs.

    Sorted by descending count, then alphabetically for a deterministic
    order when several words share the same count.  Words occurring fewer
    than ``min_count`` times are dropped.
    """
    items = [(word, count) for word, count in counts.items() if count >= min_count]
    items.sort(key=lambda pair: (-pair[1], pair[0]))
    return items[:top]


def load_stopwords(paths: Sequence[str], encoding: str = "utf-8") -> Set[str]:
    """Read stopword lists from *paths* and return them case-folded.

    Every file holds one stopword per line; blank lines and lines starting
    with ``#`` are ignored, and several words may share a line when they are
    separated by whitespace, commas or semicolons.
    """
    stopwords: Set[str] = set()
    for path in paths:
        text = read_text(path, encoding)
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            for piece in _STOPWORD_SPLIT_RE.split(line):
                piece = piece.strip(_STOPWORD_TRIM)
                if piece:
                    stopwords.add(piece.casefold())
    return stopwords


def read_text(path: str, encoding: str = "utf-8") -> str:
    """Read *path* as text; ``-`` reads standard input."""
    if path == "-":
        data = sys.stdin.buffer.read()
    else:
        with open(path, "rb") as handle:
            data = handle.read()
    return data.decode(encoding, errors="replace")


def format_json(results: Sequence[Tuple[str, int]]) -> str:
    """Render ``(word, count)`` pairs as a JSON array of objects."""
    payload = [{"word": word, "count": count} for word, count in results]
    try:
        return json.dumps(payload, ensure_ascii=False, indent=2)
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return json.dumps(payload, ensure_ascii=True, indent=2)


def _positive_int(value: str) -> int:
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("%r is not an integer" % value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be >= 1")
    return number


def _non_negative_int(value: str) -> int:
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("%r is not an integer" % value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be >= 0")
    return number


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wordfreq",
        description="Count the most frequent words in a text file.",
        epilog="example: wordfreq README.md --top 10",
    )
    parser.add_argument(
        "file",
        help="text file to analyse ('-' for standard input)",
    )
    parser.add_argument(
        "-n",
        "--top",
        type=_positive_int,
        default=10,
        metavar="N",
        help="number of most frequent words to show (default: 10)",
    )
    parser.add_argument(
        "-m",
        "--min-count",
        type=_non_negative_int,
        default=1,
        metavar="N",
        help="ignore words occurring fewer than N times (default: 1)",
    )
    parser.add_argument(
        "-e",
        "--encoding",
        default="utf-8",
        metavar="ENC",
        help="input encoding (default: utf-8)",
    )
    parser.add_argument(
        "-s",
        "--stopwords",
        action="append",
        default=[],
        metavar="FILE",
        help="file with stopwords to ignore; repeat for several files",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="print the results as JSON instead of plain text",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point. Returns the process exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        text = read_text(args.file, args.encoding)
    except OSError as exc:
        sys.stderr.write(
            "wordfreq: cannot read %s: %s\n" % (args.file, exc.strerror or exc)
        )
        return 1
    except LookupError:
        sys.stderr.write("wordfreq: unknown encoding %s\n" % args.encoding)
        return 1

    stopwords: Set[str] = set()
    for path in args.stopwords:
        try:
            stopwords.update(load_stopwords([path], args.encoding))
        except OSError as exc:
            sys.stderr.write(
                "wordfreq: cannot read %s: %s\n" % (path, exc.strerror or exc)
            )
            return 1
        except LookupError:
            sys.stderr.write("wordfreq: unknown encoding %s\n" % args.encoding)
            return 1

    counts = count_words(text, stopwords)
    results = top_words(counts, args.top, args.min_count)

    if args.json:
        try:
            sys.stdout.write(format_json(results) + "\n")
        except UnicodeEncodeError:  # pragma: no cover - depends on the locale
            sys.stdout.write(
                json.dumps(
                    [{"word": w, "count": c} for w, c in results],
                    ensure_ascii=True,
                    indent=2,
                )
                + "\n"
            )
    else:
        for word, count in results:
            sys.stdout.write("%7d  %s\n" % (count, word))
    return 0


if __name__ == "__main__":
    sys.exit(main())
