"""Ensure ~/.config/fresh/config.json binds normal-mode Esc to herdr_float_escape.

Idempotent and JSONC-safe: only inserts the keybinding line when the action is
missing, leaving comments, trailing commas and the rest of the file untouched.
Run in WSL (deploy.ps1 pipes this file to python3 via stdin).
"""
import os
import re

PATH = os.path.expanduser("~/.config/fresh/config.json")
ENTRY = '    { "key": "escape", "modifiers": [], "action": "herdr_float_escape", "when": "normal" },'


def main():
    if os.path.exists(PATH):
        with open(PATH, "r", encoding="utf-8") as f:
            text = f.read()
    else:
        os.makedirs(os.path.dirname(PATH), exist_ok=True)
        text = '{\n  "version": 2,\n  "keybindings": [\n  ]\n}\n'

    if "herdr_float_escape" in text:
        print("Fresh config: Esc binding already present")
        return

    m = re.search(r'"keybindings"\s*:\s*\[', text)
    if m:
        text = text[: m.end()] + "\n" + ENTRY + text[m.end():]
    else:
        i = text.find("{")
        if i < 0:
            raise SystemExit("Fresh config: cannot find root object")
        text = text[: i + 1] + '\n  "keybindings": [\n' + ENTRY + "\n  ]," + text[i + 1 :]

    with open(PATH, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    print("Fresh config: added Esc binding")


if __name__ == "__main__":
    main()
