"""通过 PTY 驱动一个只读 CLI 回合，在进程仍存活时关闭终端。"""

import errno
import json
import os
import pty
import select
import signal
import sys
import time
import tty


def wait_for_exit(pid):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return os.waitstatus_to_exitcode(status)
        time.sleep(0.02)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise RuntimeError("关闭 PTY 后进程未退出")


def read_completion(master, final_type):
    deadline = time.monotonic() + 15
    pending = b""
    while time.monotonic() < deadline:
        readable, _, _ = select.select([master], [], [], max(0, deadline - time.monotonic()))
        if not readable:
            break
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
        pending += chunk
        if len(pending) > 256 * 1024:
            raise RuntimeError("CLI 输出行超过测试上限")
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict) and event.get("type") == final_type:
                if event.get("is_error") or event.get("willRetry"):
                    raise RuntimeError("CLI 未完成只读回合")
                return
    raise RuntimeError("未收到 CLI 完成事件")


cli, prompt, *command = sys.argv[1:]
claude = cli == "claude-code"
# Claude 的 stream-json 要求非 TTY stdin，stdout 和 stderr 仍经真实 PTY。
stdin_read, stdin_write = os.pipe() if claude else (None, None)
pid, master = pty.fork()
if pid == 0:
    if claude:
        os.dup2(stdin_read, 0)
        os.close(stdin_read)
        os.close(stdin_write)
    os.execve(command[0], command, os.environ)
if claude:
    os.close(stdin_read)
try:
    tty.setraw(master)
    request = (
        {"type": "user", "message": {"role": "user", "content": prompt}}
        if claude else {"type": "prompt", "message": prompt}
    )
    os.write(stdin_write if claude else master, (json.dumps(request) + "\n").encode())
    read_completion(master, "result" if claude else "agent_end")
    child, _ = os.waitpid(pid, os.WNOHANG)
    if child:
        pid = None
        raise RuntimeError("进程在关闭 PTY 前已退出")
finally:
    os.close(master)
    try:
        if pid:
            status = wait_for_exit(pid)
    finally:
        if claude:
            os.close(stdin_write)
if status not in (0, 1, -signal.SIGHUP, 128 + signal.SIGHUP):
    raise RuntimeError(f"关闭 PTY 后出现意外退出状态 {status}")
