"""Mac-only batch lifetime and memory accounting for the long-running PvE worker."""
import ctypes as c
import os
import sys
import time
from contextlib import contextmanager
from functools import lru_cache

from pve_common import GIB, read, write

MIB = 1 << 20


def _lstm_sequence_cell(cell, x, state, starts):
    """Reference batched-ih cell loop, preserving per-environment episode resets."""
    import torch
    from torch.nn.functional import linear

    t, n = starts.shape
    inputs = linear(x, cell.weight_ih, cell.bias_ih).view(t, n, -1)
    keep = (1 - starts.float()).unsqueeze(-1)
    h, c = state.chunk(2, dim=-1)
    outputs = []
    for gates, valid in zip(inputs.unbind(), keep.unbind()):
        recurrent = linear(h * valid, cell.weight_hh, cell.bias_hh)
        i, f, g, o = (gates + recurrent).chunk(4, dim=-1)
        c = f.sigmoid() * (c * valid) + i.sigmoid() * g.tanh()
        h = o.sigmoid() * c.tanh()
        outputs.append(h)
    return torch.cat(outputs, 0), torch.cat((h, c), 1)


def lstm_sequence(cell, x, state, starts, splits=None):
    """Fused LSTM on power-of-2 spans between episode resets.

    Uses the original LSTMCell weights and preserves exact per-environment resets.
    Decomposing reset-free spans into power-of-2 lengths {1,2,4,8,16,32} bounds
    MPSGraph shape-cache entries to at most 6 for a fixed batch width.
    """
    import torch

    t, n = starts.shape
    x3 = x.view(t, n, -1)
    h, c = state.chunk(2, dim=-1)
    keep0 = (1.0 - starts[0].float()).unsqueeze(-1)
    h = (h * keep0).unsqueeze(0).contiguous()
    c = (c * keep0).unsqueeze(0).contiguous()
    params = (cell.weight_ih, cell.weight_hh, cell.bias_ih, cell.bias_hh)
    if splits is None:
        splits = torch.nonzero(starts[1:].any(dim=1), as_tuple=False).flatten().tolist()
    if not splits:
        y, h, c = torch._VF.lstm(x3, (h, c), params, True, 1, 0.0, False, False, False)
        return y.reshape(t * n, -1), torch.cat((h[0], c[0]), dim=1)
    outs = []
    prev = 0
    cuts = [idx + 1 for idx in splits] + [t]
    for ci, cut in enumerate(cuts):
        pos = prev
        while pos < cut:
            step = 1 << ((cut - pos).bit_length() - 1)
            y, h, c = torch._VF.lstm(x3[pos:pos + step], (h, c), params, True, 1, 0.0, False, False, False)
            outs.append(y)
            pos += step
        if ci + 1 < len(cuts):
            keep = (1.0 - starts[cut].float()).view(1, n, 1)
            h = (h * keep).contiguous()
            c = (c * keep).contiguous()
        prev = cut
    return torch.cat(outs, dim=0).reshape(t * n, -1), torch.cat((h[0], c[0]), dim=1)


@lru_cache(maxsize=1)
def _pool_api():
    objc = c.CDLL("/usr/lib/libobjc.A.dylib")
    push, pop = objc.objc_autoreleasePoolPush, objc.objc_autoreleasePoolPop
    push.argtypes, push.restype = [], c.c_void_p
    pop.argtypes, pop.restype = [c.c_void_p], None
    return push, pop


@contextmanager
def batch_pool():
    import torch
    # A CLI worker has no AppKit event loop draining autoreleased ObjC objects.
    # The token is thread-local. Never pass it to a Node or executor thread.
    push, pop = _pool_api()
    token = push()
    try:
        # Keep backward on the thread that owns this pool. PyTorch's autograd
        # worker otherwise retains autoreleased Metal objects between updates.
        with torch.autograd.set_multithreading_enabled(False):
            yield
    finally:
        pop(token)


class _Usage(c.Structure):
    # Darwin <sys/resource.h>, RUSAGE_INFO_V0, includes compressed memory.
    _fields_ = [("uuid", c.c_ubyte * 16)] + [
        (name, c.c_uint64) for name in (
            "user", "system", "pkg", "interrupt", "pageins", "wired", "resident",
            "footprint", "start", "exit"
        )
    ]


def footprint():
    info = _Usage()
    get = c.CDLL(None).proc_pid_rusage
    get.argtypes = [c.c_int, c.c_int, c.POINTER(_Usage)]
    get.restype = c.c_int
    if get(os.getpid(), 0, c.byref(info)):
        raise OSError("proc_pid_rusage failed")
    return info.footprint


class MemoryWatch:
    """Sample only after complete updates. The existing supervisor owns all restarts."""
    def __init__(self, folder):
        self.folder = folder
        self.next_sample = 0
        self.baseline = None
        self.high = 0
        self.sample = {}

    def check(self, progress, updates):
        now = time.monotonic()
        if now < self.next_sample:
            return False
        self.next_sample = now + 60
        try:
            import torch
            used = footprint()
            if self.baseline is None:
                self.baseline = used
            self.sample = dict(
                at=time.time(), pid=os.getpid(), steps=progress["steps"], updates=updates,
                footprintMiB=round(used / MIB, 1),
                mpsMiB=round(torch.mps.current_allocated_memory() / MIB, 1),
                driverMiB=round(torch.mps.driver_allocated_memory() / MIB, 1),
                growthMiB=round((used - self.baseline) / MIB, 1),
            )
            # The experiment is time-bounded. Keep at most a day of minute samples.
            path = self.folder / "memory.json"
            write(path, read(path, [])[-1439:] + [self.sample])
            return self.needs_recycle(used, self.sample["at"])
        except (AttributeError, RuntimeError, OSError, ValueError) as exc:
            self.high = 0
            print("Memory telemetry unavailable:", exc, file=sys.stderr)
            return False

    def needs_recycle(self, used, stamp):
        # A transient GPU peak or memory pressure from another app is insufficient.
        high = used >= 2 * GIB and used - self.baseline >= GIB
        self.high = self.high + 1 if high else 0
        if self.high < 3:
            return False
        path = self.folder / "memory-restarts.json"
        events = read(path, [])
        if len(events) >= 4 or (events and stamp - events[-1]["at"] < 6 * 3600):
            return False
        write(path, events + [self.sample])
        print("Mac memory limit, checkpointing for controlled restart:", self.sample)
        return True
