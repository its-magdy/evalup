"""common_driver.ts's twin: one call of a scripts/_common.py function in a
process of its own. Usage: python common_driver.py <function> '<JSON args>'.
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))), "scripts"))

import _common  # noqa: E402


def main():
    fn, raw = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "[]"
    args = json.loads(raw)
    if fn == "die":
        _common.die(args[0])
    elif fn == "write_output":
        _common.write_output(args[0], args[1])
    elif fn == "load_text":
        text = _common.load_text(args[0])
        _common.write_output(None, f"{text}\n")
    elif fn == "load_json":
        _common.load_json(args[0])
    elif fn == "require_range":
        _common.require_range(args[0], args[1], args[2], args[3])
    elif fn == "version":
        ap = _common.add_version_flag(argparse.ArgumentParser(prog="x"))
        ap.parse_args(args)
    elif fn == "env":
        _common.write_output(
            None, f"{os.environ.get('EVALUP_DRIVER_SECRET')}\n")
    else:
        raise SystemExit(f"unknown function {fn}")


if __name__ == "__main__":
    main()
