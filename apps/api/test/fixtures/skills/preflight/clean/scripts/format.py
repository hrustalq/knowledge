#!/usr/bin/env python3
"""Trim trailing whitespace from a note read from standard input."""

import sys


def main():
    text = sys.stdin.read()
    lines = [line.rstrip() for line in text.replace("\r\n", "\n").split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    sys.stdout.write("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
