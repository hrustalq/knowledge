#!/usr/bin/env python3
"""Format a release note: trim trailing whitespace and the trailing blank lines.

Formatting only — reads one Markdown file named on the command line and
writes the cleaned text to stdout. It never touches the network and never
rewrites the file in place.
"""

import sys


def format_note(text):
    lines = [line.rstrip() for line in text.replace("\r\n", "\n").split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines) + "\n"


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: format.py <release-note.md>\n")
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        sys.stdout.write(format_note(handle.read()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
