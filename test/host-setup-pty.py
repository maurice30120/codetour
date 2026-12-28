#!/usr/bin/env python3
"""Answer the `codetour host setup` approval in a real pseudo-terminal.

The approval only runs when standard input is a terminal, which no ordinary
test runner provides: this helper allocates one with `pty.fork()`, waits for
the approval question and types the answer, exactly like
`agent-picker-pty.py` does for the agent picker. The CLI, its environment and
the workspace come from the caller.

Usage: python3 test/host-setup-pty.py <node> <cli.js> <host> <answer>
"""
import os
import pty
import select
import signal
import sys
import time

node, cli, host, answer = sys.argv[1:5]
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, [node, cli, "host", "setup", host])
output = bytearray()
status = None
answer_sent = False
try:
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if ready:
            try:
                output.extend(os.read(fd, 65536))
            except OSError:
                pass
        if b"[y/N]" in output and not answer_sent:
            os.write(fd, (answer + "\n").encode())
            answer_sent = True
        done, result = os.waitpid(pid, os.WNOHANG)
        if done:
            status = os.waitstatus_to_exitcode(result)
            break
    # A run that exits without ever asking is a legitimate outcome (nothing
    # writable, so no approval is needed); a run still waiting at the deadline
    # is a failure.
    if status is None:
        raise SystemExit("The host setup did not exit: " + output[-3000:].decode(errors="replace"))
    sys.stdout.write(output.decode(errors="replace"))
    sys.exit(status)
finally:
    if status is None:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
