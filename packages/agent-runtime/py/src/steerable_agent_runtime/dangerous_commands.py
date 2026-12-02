"""Lexical dangerous-command classifier for approval gating.

Modeled on OpenAI Codex ``is_dangerous_command``: commands that perform
irreversible deletion, repository history/worktree resets, or privilege
escalation must always require fresh human confirmation — even when running
inside a workspace sandbox or when the session switched to ``full`` access.
"""

from __future__ import annotations

import re
import shlex
from typing import Any

__all__ = [
    "DANGEROUS_INSPECTED_SHELL_TOOLS",
    "DANGEROUS_INSPECTED_SNIPPET_TOOLS",
    "classify_dangerous_command_text",
    "classify_dangerous_prompt",
]

MAX_DANGEROUS_WRAPPER_DEPTH = 8

DANGEROUS_INSPECTED_SHELL_TOOLS = frozenset(
    {"bash", "shell", "local_exec_shell", "pwsh", "local_run_script"}
)
DANGEROUS_INSPECTED_SNIPPET_TOOLS = frozenset({"local_run_snippet", "run_code"})

_POSIX_SHELL_NAMES = frozenset({"sh", "bash", "zsh", "dash", "ksh", "ash", "fish"})
_POWERSHELL_NAMES = frozenset({"pwsh", "powershell"})
_CMD_NAMES = frozenset({"cmd"})

_SNIPPET_RMTREE_RE = re.compile(r"\bshutil\.rmtree\s*\(")
_SNIPPET_NODE_RM_FORCE_RE = re.compile(
    r"\bfsp?\.(?:rm|rmSync|rmdir|rmdirSync)\s*\([^)]*recursive\s*:\s*true[^)]*force\s*:\s*true"
    r"|\bfsp?\.(?:rm|rmSync|rmdir|rmdirSync)\s*\([^)]*force\s*:\s*true[^)]*recursive\s*:\s*true",
    re.DOTALL,
)
_SNIPPET_SHELL_DANGER_RE = re.compile(
    r"(?:\brm\s+-(?:[a-zA-Z]*f[a-zA-Z]*|-force)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-zA-Z]*f|\bsudo\s+\S)"
)


def _executable_basename(raw: str) -> str:
    token = raw.strip()
    if not token:
        return ""
    # Handle both POSIX and Windows separators + drive prefixes + .exe/.cmd suffixes.
    name = re.split(r"[/\\]", token)[-1]
    if len(name) >= 2 and name[1] == ":" and name[0].isalpha():
        name = name[2:]
    lower = name.lower()
    for suffix in (".exe", ".cmd", ".bat", ".com"):
        if lower.endswith(suffix):
            lower = lower[: -len(suffix)]
            break
    return lower


def _extract_subshells(script: str) -> list[str]:
    """Extract inner text of ``$(...)`` and `` `...` `` substitutions outside single quotes."""
    results: list[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(script)
    while i < n:
        ch = script[i]
        if ch == "\\" and not in_single and i + 1 < n:
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            i += 1
            continue
        if not in_single and ch == "$" and i + 1 < n and script[i + 1] == "(":
            depth = 1
            j = i + 2
            sub_single = False
            sub_double = False
            while j < n and depth > 0:
                c = script[j]
                if c == "\\" and not sub_single and j + 1 < n:
                    j += 2
                    continue
                if c == "'" and not sub_double:
                    sub_single = not sub_single
                elif c == '"' and not sub_single:
                    sub_double = not sub_double
                elif not sub_single and not sub_double:
                    if c == "(":
                        depth += 1
                    elif c == ")":
                        depth -= 1
                j += 1
            if depth == 0:
                results.append(script[i + 2 : j - 1])
                i = j
                continue
        if not in_single and ch == "`":
            j = i + 1
            while j < n:
                if script[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if script[j] == "`":
                    results.append(script[i + 1 : j])
                    j += 1
                    break
                j += 1
            i = j
            continue
        i += 1
    return results


def _split_shell_clauses(script: str) -> list[str]:
    """Split a shell script on top-level ``;``, ``|``, ``&&``, ``||``, ``&``, and newlines."""
    clauses: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    paren_depth = 0
    i = 0
    n = len(script)
    while i < n:
        ch = script[i]
        if ch == "\\" and not in_single and i + 1 < n:
            buf.append(ch)
            buf.append(script[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue
        if not in_single and not in_double:
            if ch == "(":
                paren_depth += 1
                buf.append(ch)
                i += 1
                continue
            if ch == ")" and paren_depth > 0:
                paren_depth -= 1
                buf.append(ch)
                i += 1
                continue
            if paren_depth == 0:
                if ch in (";", "\n", "\r"):
                    piece = "".join(buf).strip()
                    if piece:
                        clauses.append(piece)
                    buf = []
                    i += 1
                    continue
                if ch in ("|", "&"):
                    piece = "".join(buf).strip()
                    if piece:
                        clauses.append(piece)
                    buf = []
                    if i + 1 < n and script[i + 1] == ch:
                        i += 2
                    else:
                        i += 1
                    continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        clauses.append(tail)
    return clauses


def _strip_leading_assignments_and_keywords(tokens: list[str]) -> list[str]:
    idx = 0
    shell_keywords = {"then", "do", "else", "elif", "if", "while", "until", "!"}
    while idx < len(tokens):
        tok = tokens[idx]
        if tok in shell_keywords:
            idx += 1
            continue
        # VAR=val prefix assignment
        if "=" in tok and not tok.startswith("-") and tok.split("=", 1)[0].isidentifier():
            idx += 1
            continue
        break
    return tokens[idx:]


def _rm_has_force_flag(args: list[str]) -> bool:
    for arg in args:
        if arg == "--":
            break
        if arg == "--force":
            return True
        if arg.startswith("-") and not arg.startswith("--") and "f" in arg[1:]:
            return True
    return False


def _git_dangerous_reason(args: list[str]) -> str | None:
    # Skip top-level git flags like -C <dir>, --no-pager, -c k=v
    idx = 0
    while idx < len(args):
        tok = args[idx]
        if tok in ("-C", "-c", "--git-dir", "--work-tree") and idx + 1 < len(args):
            idx += 2
            continue
        if tok.startswith("-"):
            idx += 1
            continue
        break
    if idx >= len(args):
        return None
    sub = args[idx]
    rest = args[idx + 1 :]
    if sub == "reset" and any(a == "--hard" for a in rest):
        return "git reset --hard"
    if sub == "clean":
        for a in rest:
            if a == "--":
                break
            if a == "--force" or (a.startswith("-") and not a.startswith("--") and "f" in a[1:]):
                return "git clean -f"
    if sub == "checkout" and rest in ([".",], ["--", "."]):
        return "git checkout -- ."
    if sub == "restore" and "." in rest and "--staged" not in rest:
        return "git restore ."
    return None


def _windows_delete_reason(exe: str, args: list[str]) -> str | None:
    lower_args = [a.lower() for a in args]
    if exe in ("del", "erase"):
        has_force = any(a == "/f" or a.startswith("/f") for a in lower_args)
        has_quiet_or_sub = any(
            a in ("/s", "/q") or a.startswith(("/s", "/q")) for a in lower_args
        )
        if has_force and has_quiet_or_sub:
            return "del /f"
    if exe in ("rd", "rmdir"):
        has_s = any(a == "/s" or a.startswith("/s") for a in lower_args)
        has_q = any(a == "/q" or a.startswith("/q") for a in lower_args)
        if has_s and has_q:
            return "rmdir /s /q"
    if exe in ("remove-item", "ri"):
        has_force = any(a in ("-force", "-f") for a in lower_args)
        has_recurse = any(a in ("-recurse", "-r") for a in lower_args)
        if has_force and has_recurse:
            return "Remove-Item -Recurse -Force"
    return None


def _classify_argv(tokens: list[str], depth: int) -> str | None:
    if depth > MAX_DANGEROUS_WRAPPER_DEPTH:
        return "deeply nested command wrapper"
    cleaned = _strip_leading_assignments_and_keywords(tokens)
    if not cleaned:
        return None
    exe = _executable_basename(cleaned[0])
    args = cleaned[1:]

    if exe == "sudo":
        return "sudo"
    if exe == "su" and (not args or args[0] == "-" or not args[0].startswith("-c")):
        return "su"
    if exe == "su" and len(args) >= 2 and args[0] == "-c":
        return "su"

    if exe == "env":
        idx = 0
        while idx < len(args):
            a = args[idx]
            if a == "--":
                idx += 1
                break
            if a in ("-i", "--ignore-environment") or (
                "=" in a and not a.startswith("-") and a.split("=", 1)[0]
            ):
                idx += 1
                continue
            break
        return _classify_argv(args[idx:], depth + 1)

    if exe == "trap":
        idx = 0
        if idx < len(args) and args[idx] == "--":
            idx += 1
        if idx < len(args) and not args[idx].startswith("-"):
            return _classify_script(args[idx], depth + 1)
        return None

    if exe in _POSIX_SHELL_NAMES:
        for i, a in enumerate(args):
            if a == "--":
                break
            if a.startswith("-") and not a.startswith("--") and "c" in a[1:]:
                if i + 1 < len(args):
                    return _classify_script(args[i + 1], depth + 1)
                break
        return None

    if exe in _POWERSHELL_NAMES:
        for i, a in enumerate(args):
            low = a.lower()
            if low in ("-c", "-command") and i + 1 < len(args):
                return _classify_script(args[i + 1], depth + 1)
        return None

    if exe in _CMD_NAMES:
        for i, a in enumerate(args):
            if a.lower() in ("/c", "/k") and i + 1 < len(args):
                return _classify_script(" ".join(args[i + 1 :]), depth + 1)
        return None

    if exe == "rm" and _rm_has_force_flag(args):
        return "rm -f"

    if exe == "git":
        git_reason = _git_dangerous_reason(args)
        if git_reason is not None:
            return git_reason

    win_reason = _windows_delete_reason(exe, args)
    if win_reason is not None:
        return win_reason

    if exe == "mkfs" or exe.startswith("mkfs."):
        return "mkfs"
    if exe == "diskutil" and any(
        a.lower() in ("erasedisk", "erasevolume", "partitiondisk") for a in args
    ):
        return "diskutil erase"

    return None


def _classify_script(script: str, depth: int) -> str | None:
    if depth > MAX_DANGEROUS_WRAPPER_DEPTH:
        return "deeply nested command wrapper"
    text = script.strip()
    if not text:
        return None

    for sub in _extract_subshells(text):
        sub_hit = _classify_script(sub, depth + 1)
        if sub_hit is not None:
            return sub_hit

    for clause in _split_shell_clauses(text):
        stripped = clause.strip()
        if stripped.startswith("(") and stripped.endswith(")"):
            inner_hit = _classify_script(stripped[1:-1], depth + 1)
            if inner_hit is not None:
                return inner_hit
            continue
        try:
            tokens = shlex.split(stripped, posix=True)
        except ValueError:
            # Unbalanced quotes: fall back to whitespace split for obvious matches.
            tokens = stripped.split()
        hit = _classify_argv(tokens, depth)
        if hit is not None:
            return hit
    return None


def classify_dangerous_command_text(command: str) -> str | None:
    """Return a concise dangerous-action label when ``command`` requires human confirmation."""
    if not isinstance(command, str) or not command.strip():
        return None
    return _classify_script(command, 0)


def _classify_snippet_code(code: str) -> str | None:
    if not isinstance(code, str) or not code.strip():
        return None
    non_comment_lines = [
        line
        for line in code.splitlines()
        if line.strip() and not line.lstrip().startswith(("#", "//"))
    ]
    joined = "\n".join(non_comment_lines)
    if _SNIPPET_RMTREE_RE.search(joined):
        return "shutil.rmtree"
    if _SNIPPET_NODE_RM_FORCE_RE.search(joined):
        return "fs.rm(recursive, force)"
    match = _SNIPPET_SHELL_DANGER_RE.search(joined)
    if match:
        return classify_dangerous_command_text(match.group(0)) or "destructive shell command"
    return None


def classify_dangerous_prompt(tool_name: str, arguments: dict[str, Any] | None) -> str | None:
    """Return a concise reason when a tool call must require fresh human confirmation.

    Returns ``None`` for ordinary calls that workspace sandboxing or ``full``
    access may auto-approve.
    """
    args = arguments if isinstance(arguments, dict) else {}
    if tool_name in DANGEROUS_INSPECTED_SHELL_TOOLS:
        raw_cmd = args.get("command") or args.get("cmd")
        if isinstance(raw_cmd, str):
            return classify_dangerous_command_text(raw_cmd)
        return None
    if tool_name in DANGEROUS_INSPECTED_SNIPPET_TOOLS:
        raw_code = args.get("code")
        if isinstance(raw_code, str):
            return _classify_snippet_code(raw_code)
        return None
    return None
