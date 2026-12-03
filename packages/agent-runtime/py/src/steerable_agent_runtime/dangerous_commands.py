"""Lexical dangerous-command classifier for approval gating.

Modeled on OpenAI Codex ``is_dangerous_command``: commands that perform
irreversible deletion, repository history/worktree resets, or privilege
escalation require human confirmation in default (``workspace``) mode.
In ``full`` access mode (mirroring Codex ``Full Access`` / ``AskForApproval::Never``),
forced-delete and privilege-escalation commands are rejected directly to the
model with a safer-approach hint instead of interrupting the user with a modal.

``rm -f`` targeting concrete paths strictly inside system temp directories
(``/tmp``, ``/private/tmp``, ``/var/tmp``, ``$TMPDIR``, ``%TEMP%``) — including
via simple top-level variable assignment like ``T=/tmp/a.pptx; rm -f $T`` —
is treated as ordinary temporary cleanup rather than destructive deletion.
"""

from __future__ import annotations

import posixpath
import re
import shlex
from typing import Any

__all__ = [
    "DANGEROUS_INSPECTED_SHELL_TOOLS",
    "DANGEROUS_INSPECTED_SNIPPET_TOOLS",
    "FULL_ACCESS_FORBIDDEN_REASONS",
    "MAX_DANGEROUS_WRAPPER_DEPTH",
    "classify_dangerous_command_text",
    "classify_dangerous_prompt",
    "format_full_access_rejection",
]

MAX_DANGEROUS_WRAPPER_DEPTH = 8

DANGEROUS_INSPECTED_SHELL_TOOLS = frozenset(
    {"bash", "shell", "local_exec_shell", "pwsh", "local_run_script"}
)
DANGEROUS_INSPECTED_SNIPPET_TOOLS = frozenset({"local_run_snippet", "run_code"})

#: Dangerous reasons that ``full`` access rejects directly to the model (0 modal)
#: instead of auto-allowing or interrupting the user, mirroring Codex's
#: ``AskForApproval::Never`` + ``ForcedRm`` policy.
FULL_ACCESS_FORBIDDEN_REASONS: frozenset[str] = frozenset(
    {
        "rm -f",
        "del /f",
        "rmdir /s /q",
        "Remove-Item -Recurse -Force",
        "sudo",
        "su",
        "mkfs",
        "diskutil erase",
        "deeply nested command wrapper",
        "destructive shell command",
    }
)

_FORCED_DELETE_REASONS: frozenset[str] = frozenset(
    {"rm -f", "del /f", "rmdir /s /q", "Remove-Item -Recurse -Force"}
)


def format_full_access_rejection(reason: str) -> str:
    """Return an actionable model-facing rejection when ``full`` access blocks a command."""
    if reason == "rm -f":
        return (
            "rm -f style commands are not permitted without confirmation in Full access mode. "
            "Use a safer approach (e.g. check existence and run rm without -f, or operate inside /tmp)."
        )
    if reason in _FORCED_DELETE_REASONS:
        return (
            f"{reason} style commands are not permitted without confirmation in Full access mode. "
            "Use a safer approach."
        )
    return (
        f"'{reason}' is not permitted without confirmation in Full access mode. "
        "Use a safer approach."
    )


_POSIX_SHELL_NAMES = frozenset({"sh", "bash", "zsh", "dash", "ksh", "ash", "fish"})
_POWERSHELL_NAMES = frozenset({"pwsh", "powershell"})
_CMD_NAMES = frozenset({"cmd"})

_ASSIGNMENT_PREFIX_BUILTINS = frozenset({"export", "local", "readonly", "typeset", "declare"})
_CONDITIONAL_KEYWORDS = frozenset({"if", "elif", "else", "then", "while", "until"})
_POSIX_TEMP_PREFIXES = ("/tmp/", "/private/tmp/", "/var/tmp/", "/private/var/tmp/")
_TMPDIR_PREFIXES = ("$TMPDIR/", "${TMPDIR}/")
_WINDOWS_TEMP_PREFIXES = ("%temp%\\", "%tmp%\\", "$env:temp\\", "$env:tmp\\")
_FORBIDDEN_TEMP_TARGET_CHARS = frozenset("*?[]`~{}\n\r\x00")
_VAR_REF_RE = re.compile(r"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))")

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


_REDIRECT_ATTACHED_RE = re.compile(r"^(?:\d+|&)?(?:>>?|<<?|>&|<&)\S+$")
_REDIRECT_STANDALONE_RE = re.compile(r"^(?:\d+|&)?(?:>>?|<)$")


def _rm_operands(args: list[str]) -> list[str]:
    operands: list[str] = []
    after_double_dash = False
    skip_next = False
    for arg in args:
        if skip_next:
            skip_next = False
            continue
        if _REDIRECT_STANDALONE_RE.match(arg):
            skip_next = True
            continue
        if _REDIRECT_ATTACHED_RE.match(arg):
            continue
        if after_double_dash:
            operands.append(arg)
            continue
        if arg == "--":
            after_double_dash = True
            continue
        if arg.startswith("-") and arg != "-":
            continue
        operands.append(arg)
    return operands


def _expand_simple_vars(value: str, env: dict[str, str]) -> str | None:
    """Resolve ``$VAR`` / ``${VAR}`` against tracked literals, preserving ``$TMPDIR``."""
    if "$" not in value:
        return value
    out: list[str] = []
    pos = 0
    n = len(value)
    while pos < n:
        idx = value.find("$", pos)
        if idx == -1:
            out.append(value[pos:])
            break
        out.append(value[pos:idx])
        m = _VAR_REF_RE.match(value, idx)
        if m is None:
            return None
        name = m.group(1) or m.group(2)
        if name == "TMPDIR":
            out.append("$TMPDIR")
        elif name in env:
            out.append(env[name])
        else:
            return None
        pos = m.end()
    return "".join(out)


def _is_safe_temp_rm_target(raw_operand: str, env: dict[str, str]) -> bool:
    """True when ``raw_operand`` resolves to a concrete descendant of a temp dir."""
    if not raw_operand:
        return False
    resolved = _expand_simple_vars(raw_operand, env)
    if resolved is None or not resolved:
        return False
    if any(ch in _FORBIDDEN_TEMP_TARGET_CHARS for ch in resolved):
        return False

    # $TMPDIR/<concrete-subpath>
    for prefix in _TMPDIR_PREFIXES:
        if resolved.startswith(prefix):
            sub = resolved[len(prefix) :]
            if "$" in sub or not sub or sub.startswith("/"):
                return False
            parts = [p for p in sub.split("/") if p and p != "."]
            if not parts or any(p == ".." for p in sub.split("/")):
                return False
            return True

    # Windows %TEMP%\... / %TMP%\... / $env:TEMP\...
    lowered = resolved.lower().replace("/", "\\")
    for wprefix in _WINDOWS_TEMP_PREFIXES:
        if lowered.startswith(wprefix):
            sub = lowered[len(wprefix) :]
            if "$" in sub or "%" in sub or not sub or sub.startswith("\\"):
                return False
            parts = [p for p in sub.split("\\") if p and p != "."]
            if not parts or any(p == ".." for p in sub.split("\\")):
                return False
            return True

    if "$" in resolved:
        return False

    if not resolved.startswith("/"):
        return False
    segments = resolved.split("/")
    if any(seg == ".." for seg in segments):
        return False
    normalized = posixpath.normpath(resolved)
    return any(normalized.startswith(prefix) for prefix in _POSIX_TEMP_PREFIXES)


def _rm_targets_only_safe_temp(args: list[str], env: dict[str, str]) -> bool:
    operands = _rm_operands(args)
    if not operands:
        return False
    return all(_is_safe_temp_rm_target(op, env) for op in operands)


def _update_script_env(raw_clause: str, tokens: list[str], env: dict[str, str]) -> bool:
    """Track simple scalar assignments (e.g. ``T=/tmp/a.pptx``); return True if pure assignment."""
    if not tokens:
        return False
    if tokens[0] == "unset":
        for name in tokens[1:]:
            if name.isidentifier():
                env.pop(name, None)
        return True

    conditional = tokens[0] in _CONDITIONAL_KEYWORDS
    idx = 0
    while idx < len(tokens) and tokens[idx] in _CONDITIONAL_KEYWORDS:
        idx += 1
    if idx < len(tokens) and tokens[idx] in _ASSIGNMENT_PREFIX_BUILTINS:
        idx += 1
        while idx < len(tokens) and tokens[idx].startswith("-"):
            idx += 1

    rest = tokens[idx:]
    if not rest:
        return False

    assignments: list[tuple[str, str]] = []
    for tok in rest:
        if "=" not in tok or tok.startswith("-"):
            return False
        name, val = tok.split("=", 1)
        if not name.isidentifier():
            return False
        assignments.append((name, val))

    # Reject dynamic/conditional bindings by invalidating the variable name.
    has_subshell = "$(" in raw_clause or "`" in raw_clause
    for name, val in assignments:
        if conditional or has_subshell:
            env.pop(name, None)
            continue
        expanded = _expand_simple_vars(val, env)
        if expanded is None:
            env.pop(name, None)
        else:
            env[name] = expanded
    return not conditional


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


def _classify_argv(
    tokens: list[str],
    depth: int,
    env: dict[str, str] | None = None,
) -> str | None:
    if depth > MAX_DANGEROUS_WRAPPER_DEPTH:
        return "deeply nested command wrapper"
    active_env = env if env is not None else {}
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
        return _classify_argv(args[idx:], depth + 1, active_env)

    if exe == "trap":
        idx = 0
        if idx < len(args) and args[idx] == "--":
            idx += 1
        if idx < len(args) and not args[idx].startswith("-"):
            return _classify_script(args[idx], depth + 1, dict(active_env))
        return None

    if exe in _POSIX_SHELL_NAMES:
        for i, a in enumerate(args):
            if a == "--":
                break
            if a.startswith("-") and not a.startswith("--") and "c" in a[1:]:
                if i + 1 < len(args):
                    return _classify_script(args[i + 1], depth + 1, dict(active_env))
                break
        return None

    if exe in _POWERSHELL_NAMES:
        for i, a in enumerate(args):
            low = a.lower()
            if low in ("-c", "-command") and i + 1 < len(args):
                return _classify_script(args[i + 1], depth + 1, dict(active_env))
        return None

    if exe in _CMD_NAMES:
        for i, a in enumerate(args):
            if a.lower() in ("/c", "/k") and i + 1 < len(args):
                return _classify_script(" ".join(args[i + 1 :]), depth + 1, dict(active_env))
        return None

    if exe == "rm" and _rm_has_force_flag(args):
        if _rm_targets_only_safe_temp(args, active_env):
            return None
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


def _classify_script(
    script: str,
    depth: int,
    env: dict[str, str] | None = None,
) -> str | None:
    if depth > MAX_DANGEROUS_WRAPPER_DEPTH:
        return "deeply nested command wrapper"
    text = script.strip()
    if not text:
        return None

    active_env = dict(env) if env is not None else {}

    for sub in _extract_subshells(text):
        sub_hit = _classify_script(sub, depth + 1, dict(active_env))
        if sub_hit is not None:
            return sub_hit

    for clause in _split_shell_clauses(text):
        stripped = clause.strip()
        if stripped.startswith("(") and stripped.endswith(")"):
            inner_hit = _classify_script(stripped[1:-1], depth + 1, dict(active_env))
            if inner_hit is not None:
                return inner_hit
            continue
        try:
            tokens = shlex.split(stripped, posix=True)
        except ValueError:
            # Unbalanced quotes: fall back to whitespace split for obvious matches.
            tokens = stripped.split()
        if _update_script_env(stripped, tokens, active_env):
            continue
        hit = _classify_argv(tokens, depth, active_env)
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
