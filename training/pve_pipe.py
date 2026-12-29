"""Opt-in, synchronous rollout transport for local PvE simulator processes."""
import json
import mmap
import os
import sys
import time

import numpy as np

from combat import CombatEnv

PROTOCOL = "pve-f32-v1"
MAX_FRAME = 1 << 20


class PipeArena(CombatEnv):
    mapping = None

    def call(self, **msg):
        op = msg["op"]
        if op == "spec":
            # No pipelining across the handshake: there are no binary bytes for
            # TextIOWrapper to prefetch until we send the first reset.
            spec = super().call(**msg, pipe=PROTOCOL, shared=self.mapping is not None)
            if self.mapping is not None and not spec.get("shared"):
                self.mapping.close()
                self.mapping = None
            if spec.get("pipe") != PROTOCOL:
                raise RuntimeError("Simulator did not negotiate PvE binary transport")
            self.read_fd = self.reader.fileno()
            return spec
        self.writer.write(json.dumps(msg, allow_nan=False) + "\n")
        self.writer.flush()
        return self.receive(op)

    def send_action(self, action):
        i = self.checked_action(action)
        self.writer.write(f'{{"op":"step","action":{i}}}\n')
        self.writer.flush()

    def receive_step(self):
        return self.finish_transition(self.receive("step"))

    def receive(self, op):
        deadline = time.monotonic() + (300 if op == "reset" else 30)
        # A pipe read can end anywhere, even inside the header. One request
        # at a time means an extra byte would be a protocol violation.
        data = bytearray()
        length = None
        while length is None or len(data) < length:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self.selector.select(remaining):
                raise TimeoutError(f"Arena timeout: {op}")
            chunk = os.read(self.read_fd, 8192)
            if not chunk:
                raise RuntimeError("Node arena exited during PvE frame")
            data.extend(chunk)
            if length is None and len(data) >= 4:
                header = int.from_bytes(data[:4], "little")
                length = 4 + (header & 0x7fffffff)
                if length <= 4 or length > MAX_FRAME:
                    raise ValueError("Invalid PvE frame length")
        if len(data) != length:
            raise ValueError("Unexpected bytes after PvE frame")
        return self.decode(op, data, header, length)

    def decode(self, op, data, header, length):
        if header & 0x80000000:
            meta = json.loads(data[4:length])
            if "error" in meta:
                raise RuntimeError(meta["error"])
            if op in ("step", "reset"):
                raise ValueError("Missing PvE observation")
            return meta
        n = self._obs_shape[0]
        offset = 4 + 4 * n
        end = offset + self._n_actions
        if end >= length:
            raise ValueError("Truncated PvE observation")
        meta = json.loads(data[end:length])
        meta["obs"] = np.frombuffer(data, "<f4", n, 4)
        meta["mask"] = np.frombuffer(data, np.bool_, self._n_actions, offset)
        return meta


def _frame_fd():
    if sys.platform != "darwin":
        return os.memfd_create("pve-frame")
    # Darwin POSIX shm has no memfd_create. Remove the private name before
    # spawning Node. Only the inherited descriptor keeps this slot alive.
    import secrets
    from _posixshmem import shm_open, shm_unlink
    name = "/pve-" + secrets.token_hex(8)
    fd = shm_open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    try:
        shm_unlink(name)
    except OSError:
        os.close(fd)
        raise
    return fd


class SharedArena(PipeArena):
    """One anonymous 64 KiB slot per simulator, one outstanding action."""
    def spawn_bridge(self, args, **kwargs):
        try:
            fd = _frame_fd()
        except (OSError, ImportError, AttributeError) as exc:
            print(f"PvE slot unavailable, using pipe: {exc}", file=sys.stderr)
            return super().spawn_bridge(args, **kwargs)
        try:
            try:
                os.ftruncate(fd, 65536)
                self.mapping = mmap.mmap(fd, 65536)
            except OSError as exc:
                print(f"PvE mmap failed, using pipe: {exc}", file=sys.stderr)
                return super().spawn_bridge(args, **kwargs)
            kwargs["env"]["PVE_MAP_FD"] = str(fd)
            try:
                return super().spawn_bridge(args, pass_fds=(fd,), **kwargs)
            except OSError:
                self.mapping.close()
                self.mapping = None
                raise
        finally:
            os.close(fd)

    def receive(self, op):
        if self.mapping is None:
            return super().receive(op)
        if not self.selector.select(300 if op == "reset" else 30):
            raise TimeoutError(f"Arena timeout: {op}")
        if os.read(self.read_fd, 1) != b"\x01":
            raise RuntimeError("Missing PvE shared frame notification")
        header = int.from_bytes(self.mapping[:4], "little")
        length = 4 + (header & 0x7fffffff)
        if not 4 < length <= len(self.mapping):
            raise ValueError("Invalid PvE shared frame length")
        # Terminal observations can survive an immediate reset. Keep owned
        # storage for both arrays after the next request overwrites the slot.
        return self.decode(op, bytearray(memoryview(self.mapping)[:length]), header, length)

    def close(self):
        super().close()
        if self.mapping is not None:
            self.mapping.close()
            self.mapping = None
