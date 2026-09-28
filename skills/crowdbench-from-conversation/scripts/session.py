#!/usr/bin/env python3
"""Read Claude Code session transcripts to turn a conversation into a CrowdBench case.

Read-only: never modifies transcripts or the repository. Standard library only.

usage:
  session.py list    [--project DIR] [--limit N]
  session.py extract SESSION [--project DIR] [--max-chars N]

SESSION is a session id, a path to a .jsonl transcript, or "current"
(the most recently modified session of the project, i.e. usually this one).
"""
import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROJECTS = Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude")) / "projects"
GIT_COMMIT = re.compile(r"(^|&&|;|\|\|)\s*git(\s+-[Cc]\s+\S+)*\s+commit\b")
TEST_HINT = re.compile(
    r"\b((npm|yarn|pnpm|bun)( run)? test\w*|npx (vitest|jest|mocha|playwright)|vitest|jest|pytest|tox|nox|"
    r"node --test|go test|cargo test|mvn( \S+)* (test|verify)|gradlew?( \S+)* test|rspec|phpunit|make (test|check)|"
    r"php artisan test|dotnet test|mix test|swift test)\b"
)


def git(cwd, *args):
    try:
        out = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, timeout=30)
        return out.stdout.strip() if out.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def project_root(path):
    root = git(path, "rev-parse", "--show-toplevel")
    return Path(root or path).resolve()


def slug(path):
    return re.sub(r"[^A-Za-z0-9]", "-", str(path))


def session_files(project):
    """Transcripts of the project, including sessions started in its subdirectories."""
    s = slug(project)
    if not PROJECTS.is_dir():
        return []
    dirs = [d for d in PROJECTS.iterdir() if d.is_dir() and (d.name == s or d.name.startswith(s + "-"))]
    files = [f for d in dirs for f in d.glob("*.jsonl")]
    return sorted(files, key=lambda f: f.stat().st_mtime, reverse=True)


def entries(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not e.get("isSidechain"):  # skip subagent traffic
                yield e


def user_texts(e):
    """Human-written text of an entry, if any (skips tool results and injected meta content)."""
    if e.get("type") == "attachment":
        a = e.get("attachment") or {}
        if a.get("type") == "queued_command" and (a.get("origin") or {}).get("kind") == "human":
            return [("sent mid-turn", a.get("prompt", ""))]
        return []
    if e.get("type") != "user" or e.get("isMeta"):
        return []
    content = (e.get("message") or {}).get("content")
    if isinstance(content, str):
        texts = [content]
    else:
        texts = [b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text"]
    out = []
    for t in texts:
        t = t.strip()
        if not t or t.startswith("<local-command-stdout>") or t.startswith("<system-reminder>"):
            continue
        cmd = re.search(r"<command-name>(.*?)</command-name>", t)
        if cmd:
            args = re.search(r"<command-args>(.*?)</command-args>", t, re.S)
            t = f"{cmd.group(1)} {args.group(1).strip() if args else ''}".strip()
        out.append(("", t))
    return out


def tool_uses(e):
    if e.get("type") != "assistant":
        return []
    return [b for b in (e.get("message") or {}).get("content") or [] if isinstance(b, dict) and b.get("type") == "tool_use"]


def assistant_text(e):
    if e.get("type") != "assistant":
        return ""
    blocks = (e.get("message") or {}).get("content") or []
    return "\n".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()


def parse_ts(ts):
    return datetime.fromisoformat(ts.replace("Z", "+00:00")) if ts else None


def summary(path):
    first = None
    start = end = None
    n = 0
    branch = cwd = None
    for e in entries(path):
        ts = e.get("timestamp")
        if ts:
            start = start or ts
            end = ts
        cwd = cwd or e.get("cwd")
        branch = branch or e.get("gitBranch")
        for _, t in user_texts(e):
            n += 1
            first = first or t
    return {"id": path.stem, "path": str(path), "start": start, "end": end, "cwd": cwd, "branch": branch,
            "user_messages": n, "first": first or ""}


def resolve(session, project):
    p = Path(session).expanduser()
    if p.suffix == ".jsonl" and p.exists():
        return p
    files = session_files(project)
    if session == "current":
        if not files:
            sys.exit(f"no transcripts found for {project} under {PROJECTS}")
        return files[0]
    for f in files:
        if f.stem == session or f.stem.startswith(session):
            return f
    sys.exit(f"session {session!r} not found for {project} (try: session.py list)")


def cmd_list(args):
    files = session_files(args.project)[: args.limit]
    if not files:
        sys.exit(f"no transcripts found for {args.project} under {PROJECTS}")
    for f in files:
        s = summary(f)
        first = re.sub(r"\s+", " ", s["first"])[:110]
        print(f"{s['id'][:8]}  {(s['start'] or '?')[:16].replace('T', ' ')}  {s['user_messages']:>3} msgs  "
              f"{s['branch'] or '-':<20}  {first}")


def cmd_extract(args):
    path = resolve(args.session, args.project)
    s = summary(path)
    cwd = Path(s["cwd"] or args.project)
    out = [f"# Session {s['id']}", "",
           f"- transcript: {path}", f"- cwd: {cwd}", f"- branch at start: {s['branch']}",
           f"- started: {s['start']}", f"- ended: {s['end']}", f"- human messages: {s['user_messages']}", ""]

    # Git context
    if git(cwd, "rev-parse", "--git-dir"):
        out += ["## Git", ""]
        if s["start"] and s["branch"]:
            head = git(cwd, "rev-list", "-1", f"--before={s['start']}", s["branch"])
            if head:
                subject = git(cwd, "log", "-1", "--format=%s (%ad)", "--date=iso", head)
                out.append(f"- last commit on `{s['branch']}` before the session started: `{head}` {subject}")
        if s["start"] and s["end"]:
            until = (parse_ts(s["end"]) + timedelta(hours=2)).astimezone(timezone.utc).isoformat()
            log = git(cwd, "log", "--branches", "--tags", "--remotes", f"--since={s['start']}", f"--until={until}",
                      "--format=%H %ad %s", "--date=iso")
            out.append("- commits made during the session (+2h, all branches):")
            out += [f"  - `{l}`" for l in (log or "").splitlines()] or ["  - none"]
        dirty = git(cwd, "status", "--porcelain")
        out += [f"- working tree now: {'uncommitted changes present' if dirty else 'clean'}", ""]

    # Human messages
    out += ["## Human messages (in order)", ""]
    i = 0
    for e in entries(path):
        for tag, t in user_texts(e):
            i += 1
            if len(t) > args.max_chars:
                t = t[: args.max_chars] + f"\n… [truncated {len(t) - args.max_chars} chars]"
            ts = (e.get("timestamp") or "")[:19].replace("T", " ")
            out += [f"### {i}. {ts}{f' ({tag})' if tag else ''}", "", t, ""]

    # Agent actions
    edited, commands, skills, commits = [], [], [], []
    last_text = ""
    for e in entries(path):
        text = assistant_text(e)
        if text:
            last_text = text
        for b in tool_uses(e):
            name, inp = b.get("name"), b.get("input") or {}
            if name in ("Edit", "Write", "NotebookEdit", "MultiEdit"):
                fp = inp.get("file_path") or inp.get("notebook_path") or ""
                try:
                    fp = str(Path(fp).relative_to(cwd))
                except ValueError:
                    continue  # outside the project (memory, config…)
                if fp and fp not in edited:
                    edited.append(fp)
            elif name == "Bash":
                c = (inp.get("command") or "").strip()
                if c and GIT_COMMIT.search(c.splitlines()[0]):
                    commits.append(c.splitlines()[0][:200])
                if c and c not in commands:
                    commands.append(c)
            elif name == "Skill":
                sk = inp.get("skill") or inp.get("command")
                if sk and sk not in skills:
                    skills.append(sk)

    out += ["## Files the agent wrote or edited", ""] + ([f"- {f}" for f in edited] or ["- none"]) + [""]
    tests = [c for c in commands if TEST_HINT.search(c.splitlines()[0])]
    out += ["## Test-like commands the agent ran", ""] + ([f"- `{c.splitlines()[0][:200]}`" for c in tests[:30]] or ["- none"]) + [""]
    out += ["## Commits the agent made", ""] + ([f"- `{c}`" for c in commits] or ["- none"]) + [""]
    out += ["## Skills loaded", ""] + ([f"- {k}" for k in skills] or ["- none"]) + [""]
    out += ["## Last agent message", "", last_text[: args.max_chars] or "(none)", ""]
    print("\n".join(out))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("list", "extract"):
        p = sub.add_parser(name)
        p.add_argument("--project", default=".", help="project directory (default: current)")
        if name == "list":
            p.add_argument("--limit", type=int, default=15)
        else:
            p.add_argument("session")
            p.add_argument("--max-chars", type=int, default=4000)
    args = ap.parse_args()
    args.project = project_root(Path(args.project).resolve())
    {"list": cmd_list, "extract": cmd_extract}[args.cmd](args)


if __name__ == "__main__":
    main()
