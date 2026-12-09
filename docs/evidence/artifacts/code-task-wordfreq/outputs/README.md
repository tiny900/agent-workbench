# wordfreq

A small command line tool that counts the most frequent words in a text file.

## Files

| File | Purpose |
| --- | --- |
| `wordfreq.py` | The tool itself (no third party dependencies). |
| `test_wordfreq.py` | `unittest` test suite for the tool. |

## Usage

```bash
python3 outputs/wordfreq.py <file> [--top N] [--min-count N] [--encoding ENC] \
                             [--stopwords FILE] [--json]
```

* `file` — the text file to analyse; `-` reads from standard input.
* `--top N` / `-n N` — how many of the most frequent words to print (default `10`).
* `--min-count N` / `-m N` — skip words occurring fewer than `N` times (default `1`).
* `--encoding ENC` / `-e ENC` — input encoding (default `utf-8`).
* `--stopwords FILE` / `-s FILE` — ignore the stopwords listed in `FILE`; repeat
  the option to load several files.
* `--json` — print the result as JSON instead of plain text.

Examples:

```bash
python3 outputs/wordfreq.py README.md --top 10
cat notes.txt | python3 outputs/wordfreq.py - --top 5
python3 outputs/wordfreq.py README.md --top 5 --json
python3 outputs/wordfreq.py README.md --stopwords stopwords.txt
```

Exit codes: `0` success, `1` a file could not be read, `2` invalid arguments.

## Output

Plain text prints one word per line, count first, sorted by descending count
(ties are broken alphabetically so the output is deterministic):

```
      5  the
      3  end
      2  world
```

With `--json` the same results are printed as an array of objects:

```json
[
  {
    "word": "the",
    "count": 5
  },
  {
    "word": "end",
    "count": 3
  }
]
```

## Stopword files

One stopword per line. Blank lines and lines starting with `#` are ignored,
and several words may share a line when they are separated by whitespace,
commas or semicolons:

```
# english stopwords
the
a, an
and; or
```

Entries are trimmed of surrounding punctuation and matched case-insensitively
against whole words only — `the` does not remove `theatre`.

## Tokenisation rules

* Words are maximal runs of letters or digits; punctuation, whitespace and
  underscores separate words.
* Counting is case insensitive (`str.casefold`), so `Word`, `word` and `WORD`
  are the same word.
* CJK ideographs are counted one character at a time, because Chinese word
  segmentation is out of scope for a small command line tool.

## Tests

```bash
python3 outputs/test_wordfreq.py           # verbose
python3 -m unittest discover -s outputs    # also works
```

The suite covers tokenisation, case folding, counting, top-N ordering and tie
breaking, the `--top` / `--min-count` options, reading from stdin, empty files,
invalid arguments and missing files (through both the API and the real command
line), plus the new features: JSON output (parseable, honours `--top`, keeps
non-ASCII words, empty array for empty input) and stopword files (comments and
blank lines skipped, case-insensitive matching, whole-word matching, repeated
`--stopwords` options, missing stopword file).
