"""Parallel IPC to independent Node arenas. Only one optimizer and rollout buffer."""

import os
import signal
import socket
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager

from gymnasium.utils import seeding
from stable_baselines3.common.vec_env import DummyVecEnv, VecMonitor


def finish(proc):
    try:
        proc.wait(timeout=22)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()


@contextmanager
def fabric_channels(count, root):
    # One server, one inherited full-duplex socket per training station, no TCP control API.
    with ExitStack() as stack:
        pairs = [socket.socketpair() for _ in range(count)]
        fds = [child.fileno() for _, child in pairs]
        try:
            proc = subprocess.Popen(
                ["node", "training/bridge.mjs", "fabric"], cwd=root, start_new_session=True,
                stdin=subprocess.DEVNULL, pass_fds=fds,
                env={**os.environ, "MG_ARENA_FDS": ",".join(map(str, fds))},
            )
        except BaseException:
            for parent, _ in pairs:
                parent.close()
            raise
        finally:
            for _, child in pairs:
                child.close()
        stack.callback(finish, proc)
        for parent, _ in pairs:
            stack.callback(parent.close)
        yield [parent for parent, _ in pairs]


class ParallelArena(DummyVecEnv):
    """The Python workers only wait on I/O. Simulation runs in distinct Node processes."""

    def __init__(self, envs, curriculum=None, *, dispatch_first=False):
        super().__init__([lambda env=env: env for env in envs])
        self.dispatch_first = dispatch_first
        self.pool = ThreadPoolExecutor(max_workers=len(envs))
        self.curriculum = curriculum

    def reset(self):
        for i, env in enumerate(self.envs):
            if self._seeds[i] is not None:
                env.np_random, _ = seeding.np_random(self._seeds[i])
            if self.curriculum:
                self.curriculum.assign(env)
        self._reset_seeds()
        self._reset_options()
        self.reset_indices(range(self.num_envs))
        return self._obs_from_buf()

    def reset_indices(self, indices):
        work = [(i, self.pool.submit(self.envs[i].reset)) for i in indices]
        for i, future in work:
            obs, self.reset_infos[i] = future.result()
            self._save_obs(i, obs)

    def step_async(self, actions):
        if self.dispatch_first:
            # One outstanding request per independent simulator. Keep the
            # rollout order, terminal handling and parallel resets unchanged.
            for env, action in zip(self.envs, actions, strict=True):
                env.send_action(action)
            return
        self.work = [self.pool.submit(env.step, action) for env, action in zip(self.envs, actions)]

    def step_wait(self):
        completed = []
        results = ((env.receive_step() for env in self.envs) if self.dispatch_first
                   else (future.result() for future in self.work))
        for i, result in enumerate(results):
            obs, self.buf_rews[i], done, limit, info = result
            self.buf_dones[i] = done or limit
            info["TimeLimit.truncated"] = limit and not done
            self.buf_infos[i] = info
            if done or limit:
                info["terminal_observation"] = obs
                if self.curriculum:
                    self.curriculum.record(info)
                completed.append(i)
            else:
                self._save_obs(i, obs)
        if self.curriculum:
            for i in completed:
                self.curriculum.assign(self.envs[i])
        self.reset_indices(completed)
        return self._obs_from_buf(), self.buf_rews.copy(), self.buf_dones.copy(), list(self.buf_infos)

    def close(self):
        self.pool.shutdown(wait=True)
        super().close()


@contextmanager
def parallel_envs(args, env_class, root):
    with ExitStack() as stack:
        channels = [None] * args.workers
        if args.backend == "fabric":
            channels = stack.enter_context(fabric_channels(args.workers, root))
        envs = [stack.enter_context(env_class(args.backend, args.scenario, args.opponent,
                                              args.course, args.tier, channel, getattr(args,"version",4))) for channel in channels]
        vec = ParallelArena(envs, dispatch_first=getattr(args, "dispatch_first", False))
        stack.callback(vec.pool.shutdown)
        yield VecMonitor(vec), vec
