#!/usr/bin/env python3
"""Unit tests for wordfreq.py.

Run with:
    python3 outputs/test_wordfreq.py
    python3 -m unittest discover -s outputs -v
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import wordfreq  # noqa: E402


class TokenizeTests(unittest.TestCase):
    def test_splits_on_whitespace(self):
        self.assertEqual(wordfreq.tokenize("hello world"), ["hello", "world"])

    def test_strips_punctuation(self):
        self.assertEqual(
            wordfreq.tokenize("Hello, world! (again);"), ["Hello", "world", "again"]
        )

    def test_keeps_digits_inside_words(self):
        self.assertEqual(wordfreq.tokenize("covid19 h1n1"), ["covid19", "h1n1"])

    def test_underscore_is_a_separator(self):
        self.assertEqual(wordfreq.tokenize("snake_case"), ["snake", "case"])

    def test_empty_and_punctuation_only(self):
        self.assertEqual(wordfreq.tokenize(""), [])
        self.assertEqual(wordfreq.tokenize("...!?,;"), [])

    def test_cjk_characters_are_counted_individually(self):
        self.assertEqual(wordfreq.tokenize("你好世界"), ["你", "好", "世", "界"])

    def test_mixed_scripts(self):
        self.assertEqual(
            wordfreq.tokenize("Python 3.12 很快"), ["Python", "3", "12", "很", "快"]
        )


class CountWordsTests(unittest.TestCase):
    def test_counts_are_case_insensitive(self):
        counts = wordfreq.count_words("Word word WORD")
        self.assertEqual(counts["word"], 3)
        self.assertEqual(len(counts), 1)

    def test_punctuation_does_not_create_words(self):
        counts = wordfreq.count_words("a, b. a! a?")
        self.assertEqual(counts["a"], 3)
        self.assertEqual(counts["b"], 1)

    def test_counts_are_zero_for_empty_text(self):
        self.assertEqual(wordfreq.count_words(""), {})

    def test_casefold_handles_unicode(self):
        counts = wordfreq.count_words("STRASSE straße")
        self.assertEqual(counts["strasse"], 2)


class TopWordsTests(unittest.TestCase):
    def setUp(self):
        self.counts = wordfreq.count_words(
            "the cat the dog the cat and a bird the end"
        )

    def test_sorted_by_count_descending(self):
        result = wordfreq.top_words(self.counts, top=3)
        self.assertEqual(result, [("the", 4), ("cat", 2), ("a", 1)])

    def test_ties_are_broken_alphabetically(self):
        counts = wordfreq.count_words("beta alpha gamma")
        self.assertEqual(
            wordfreq.top_words(counts, top=3),
            [("alpha", 1), ("beta", 1), ("gamma", 1)],
        )

    def test_top_larger_than_vocabulary_returns_everything(self):
        self.assertEqual(len(wordfreq.top_words(self.counts, top=100)), 7)

    def test_min_count_filters_rare_words(self):
        result = wordfreq.top_words(self.counts, top=10, min_count=2)
        self.assertEqual(result, [("the", 4), ("cat", 2)])

    def test_top_zero_returns_nothing(self):
        self.assertEqual(wordfreq.top_words(self.counts, top=0), [])


class MainTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.path = os.path.join(self.tmpdir.name, "sample.txt")
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("the cat, the dog! The end.")

    def run_main(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = wordfreq.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_default_output(self):
        code, out, _ = self.run_main([self.path])
        self.assertEqual(code, 0)
        self.assertIn("the", out)
        self.assertTrue(out.splitlines()[0].split()[-1] == "the")

    def test_top_limits_the_number_of_rows(self):
        code, out, _ = self.run_main([self.path, "--top", "2"])
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 2)

    def test_output_counts_are_correct(self):
        code, out, _ = self.run_main([self.path, "--top", "1"])
        self.assertEqual(code, 0)
        self.assertEqual(out.split(), ["3", "the"])

    def test_short_option_top(self):
        _, out_all, _ = self.run_main([self.path, "--top", "10"])
        _, out_n, _ = self.run_main([self.path, "-n", "1"])
        self.assertEqual(len(out_n.strip().splitlines()), 1)
        self.assertGreater(len(out_all.strip().splitlines()), 1)

    def test_min_count_option(self):
        _, out, _ = self.run_main([self.path, "--min-count", "2"])
        self.assertEqual([line.split()[-1] for line in out.strip().splitlines()], ["the"])

    def test_missing_file_exits_with_error(self):
        missing = os.path.join(self.tmpdir.name, "nope.txt")
        code, out, err = self.run_main([missing])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("cannot read", err)

    def test_invalid_top_is_rejected(self):
        with self.assertRaises(SystemExit) as ctx:
            with redirect_stderr(io.StringIO()):
                self.run_main([self.path, "--top", "0"])
        self.assertEqual(ctx.exception.code, 2)

    def test_empty_file_produces_no_output(self):
        empty = os.path.join(self.tmpdir.name, "empty.txt")
        open(empty, "w", encoding="utf-8").close()
        code, out, _ = self.run_main([empty])
        self.assertEqual(code, 0)
        self.assertEqual(out, "")


class CommandLineTests(unittest.TestCase):
    """End to end checks through the real interpreter."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.script = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "wordfreq.py"
        )
        self.path = os.path.join(self.tmpdir.name, "sample.txt")
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("Hello hello HELLO world")

    def run_cli(self, *args, stdin=None):
        return subprocess.run(
            [sys.executable, self.script, *args],
            input=stdin,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_cli_top_flag(self):
        result = self.run_cli(self.path, "--top", "2")
        self.assertEqual(result.returncode, 0)
        lines = result.stdout.strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0].split()[-1], "hello")
        self.assertEqual(lines[0].split()[0], "3")

    def test_cli_reads_stdin(self):
        result = self.run_cli("-", "--top", "1", stdin="a b a c")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.split()[-1], "a")

    def test_cli_missing_file(self):
        result = self.run_cli(os.path.join(self.tmpdir.name, "missing.txt"))
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot read", result.stderr)


class StopwordTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.path = os.path.join(self.tmpdir.name, "stop.txt")
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("# a comment\n\nthe\nEND, and\nor;also\n")

    def test_load_stopwords_skips_comments_and_blanks(self):
        stopwords = wordfreq.load_stopwords([self.path])
        self.assertEqual(stopwords, {"the", "end", "and", "or", "also"})

    def test_load_stopwords_is_case_folded(self):
        path = os.path.join(self.tmpdir.name, "case.txt")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("The\nEND\n")
        self.assertEqual(wordfreq.load_stopwords([path]), {"the", "end"})

    def test_load_stopwords_accepts_several_files(self):
        other = os.path.join(self.tmpdir.name, "other.txt")
        with open(other, "w", encoding="utf-8") as handle:
            handle.write("extra\n")
        stopwords = wordfreq.load_stopwords([self.path, other])
        self.assertIn("extra", stopwords)
        self.assertIn("the", stopwords)

    def test_count_words_removes_stopwords(self):
        counts = wordfreq.count_words("the cat the dog", stopwords={"the"})
        self.assertNotIn("the", counts)
        self.assertEqual(counts["cat"], 1)
        self.assertEqual(counts["dog"], 1)

    def test_count_words_stopwords_are_case_insensitive(self):
        counts = wordfreq.count_words("The THE end", stopwords={"the"})
        self.assertNotIn("the", counts)
        self.assertEqual(counts["end"], 1)

    def test_count_words_without_stopwords_keeps_everything(self):
        counts = wordfreq.count_words("the the cat")
        self.assertEqual(counts["the"], 2)

    def test_count_words_stopword_does_not_match_substring(self):
        counts = wordfreq.count_words("theatre the", stopwords={"the"})
        self.assertEqual(counts["theatre"], 1)
        self.assertNotIn("the", counts)

    def test_empty_stopword_file(self):
        path = os.path.join(self.tmpdir.name, "empty.txt")
        open(path, "w", encoding="utf-8").close()
        self.assertEqual(wordfreq.load_stopwords([path]), set())


class JsonOutputTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.path = os.path.join(self.tmpdir.name, "sample.txt")
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("the cat the dog the end")

    def run_main(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = wordfreq.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_format_json_returns_valid_json(self):
        payload = json.loads(wordfreq.format_json([("the", 3), ("cat", 1)]))
        self.assertEqual(payload, [{"word": "the", "count": 3}, {"word": "cat", "count": 1}])

    def test_json_flag_output_is_parsable(self):
        code, out, _ = self.run_main([self.path, "--top", "2", "--json"])
        self.assertEqual(code, 0)
        payload = json.loads(out)
        self.assertEqual(payload[0], {"word": "the", "count": 3})
        self.assertEqual(payload[1], {"word": "cat", "count": 1})

    def test_json_output_respects_top(self):
        _, out, _ = self.run_main([self.path, "--top", "1", "--json"])
        self.assertEqual(len(json.loads(out)), 1)

    def test_json_output_for_empty_result_is_an_empty_array(self):
        empty = os.path.join(self.tmpdir.name, "empty.txt")
        open(empty, "w", encoding="utf-8").close()
        _, out, _ = self.run_main([empty, "--json"])
        self.assertEqual(json.loads(out), [])

    def test_json_output_keeps_non_ascii_words(self):
        path = os.path.join(self.tmpdir.name, "cjk.txt")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("你好 世界")
        _, out, _ = self.run_main([path, "--json"])
        payload = json.loads(out)
        self.assertEqual({item["word"] for item in payload}, {"你", "好", "世", "界"})
        self.assertTrue(all(item["count"] == 1 for item in payload))

    def test_plain_output_is_not_json(self):
        _, out, _ = self.run_main([self.path])
        with self.assertRaises(ValueError):
            json.loads(out)


class StopwordCommandLineTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.text = os.path.join(self.tmpdir.name, "sample.txt")
        with open(self.text, "w", encoding="utf-8") as handle:
            handle.write("the cat the dog the end")
        self.stop = os.path.join(self.tmpdir.name, "stop.txt")
        with open(self.stop, "w", encoding="utf-8") as handle:
            handle.write("the\n")
        self.script = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "wordfreq.py"
        )

    def run_cli(self, *args, stdin=None):
        return subprocess.run(
            [sys.executable, self.script, *args],
            input=stdin,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_stopwords_are_ignored(self):
        result = self.run_cli(self.text, "--stopwords", self.stop, "--top", "10")
        self.assertEqual(result.returncode, 0)
        words = [line.split()[-1] for line in result.stdout.strip().splitlines()]
        self.assertNotIn("the", words)
        self.assertIn("cat", words)

    def test_stopwords_can_be_repeated(self):
        other = os.path.join(self.tmpdir.name, "other.txt")
        with open(other, "w", encoding="utf-8") as handle:
            handle.write("end\n")
        result = self.run_cli(
            self.text, "--stopwords", self.stop, "--stopwords", other
        )
        words = [line.split()[-1] for line in result.stdout.strip().splitlines()]
        self.assertNotIn("the", words)
        self.assertNotIn("end", words)

    def test_stopwords_with_json(self):
        result = self.run_cli(self.text, "--stopwords", self.stop, "--json")
        payload = json.loads(result.stdout)
        self.assertNotIn("the", [item["word"] for item in payload])

    def test_missing_stopwords_file_exits_with_error(self):
        result = self.run_cli(self.text, "--stopwords", os.path.join(self.tmpdir.name, "nope.txt"))
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot read", result.stderr)

    def test_json_flag_on_the_command_line(self):
        result = self.run_cli(self.text, "--json", "--top", "1")
        self.assertEqual(result.returncode, 0)
        payload = json.loads(result.stdout)
        self.assertEqual(payload[0]["word"], "the")


if __name__ == "__main__":
    unittest.main(verbosity=2)
