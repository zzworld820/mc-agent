"""High-throughput rollout and PPO update acceleration for MaskablePPO.

Two model-agnostic optimizations:
1. PreloadedRolloutBuffer: transfers the rollout buffer to CUDA/MPS once per rollout
   instead of copying every minibatch across epochs.
2. Hybrid rollout execution: keeps a synchronized CPU shadow policy strictly for
   per-step rollout inference while keeping the real optimizer, policy weights and
   large-batch PPO updates on CUDA/MPS. Checkpoints remain 100% standard MaskablePPO.
"""

import copy
from typing import Generator, Optional

import numpy as np
import torch as th
from gymnasium import spaces
from sb3_contrib import MaskablePPO
from sb3_contrib.common.maskable.buffers import (
    MaskableDictRolloutBuffer,
    MaskableRolloutBuffer,
    MaskableRolloutBufferSamples,
)
from sb3_contrib.common.maskable.utils import get_action_masks, is_masking_supported
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.utils import obs_as_tensor
from stable_baselines3.common.vec_env import VecEnv


class PreloadedRolloutBuffer(MaskableRolloutBuffer):
    """Moves flattened rollout tensors to the training device once per rollout."""

    _gpu_cache: Optional[tuple[th.Tensor, ...]] = None

    def reset(self) -> None:
        self._gpu_cache = None
        super().reset()

    def get(self, batch_size: Optional[int] = None) -> Generator[MaskableRolloutBufferSamples, None, None]:
        if self.device.type == "cpu":
            yield from super().get(batch_size)
            return
        assert self.full, ""
        total = self.buffer_size * self.n_envs
        if not self.generator_ready:
            for tensor in (
                "observations",
                "actions",
                "values",
                "log_probs",
                "advantages",
                "returns",
                "action_masks",
            ):
                self.__dict__[tensor] = self.swap_and_flatten(self.__dict__[tensor])
            self._gpu_cache = (
                th.as_tensor(self.observations, device=self.device),
                th.as_tensor(self.actions, device=self.device),
                th.as_tensor(self.values.reshape(-1), device=self.device),
                th.as_tensor(self.log_probs.reshape(-1), device=self.device),
                th.as_tensor(self.advantages.reshape(-1), device=self.device),
                th.as_tensor(self.returns.reshape(-1), device=self.device),
                th.as_tensor(self.action_masks.reshape(-1, self.mask_dims), device=self.device),
            )
            self.generator_ready = True

        if batch_size is None:
            batch_size = total

        indices = th.randperm(total, device=self.device)
        obs, acts, vals, logp, adv, ret, masks = self._gpu_cache
        start_idx = 0
        while start_idx < total:
            batch_inds = indices[start_idx : start_idx + batch_size]
            yield MaskableRolloutBufferSamples(
                obs[batch_inds],
                acts[batch_inds],
                vals[batch_inds],
                logp[batch_inds],
                adv[batch_inds],
                ret[batch_inds],
                masks[batch_inds],
            )
            start_idx += batch_size


class HybridMaskablePPO(MaskablePPO):
    """CPU rollout inference + GPU/MPS large-batch PPO updates without altering checkpoints."""

    _hybrid_policy = None

    def _excluded_save_params(self) -> list[str]:
        return super()._excluded_save_params() + ["_hybrid_policy"]

    def sync_rollout_policy(self) -> None:
        actor = self._hybrid_policy
        if actor is None:
            return
        with th.no_grad():
            for dst, src in zip(actor.parameters(), self.policy.parameters(), strict=True):
                dst.copy_(src.detach(), non_blocking=False)
            for dst, src in zip(actor.buffers(), self.policy.buffers(), strict=True):
                dst.copy_(src.detach(), non_blocking=False)
        actor.set_training_mode(False)

    def collect_rollouts(
        self,
        env: VecEnv,
        callback: BaseCallback,
        rollout_buffer: MaskableRolloutBuffer,
        n_rollout_steps: int,
        use_masking: bool = True,
    ) -> bool:
        actor = self._hybrid_policy
        if actor is None or self.device.type == "cpu":
            return super().collect_rollouts(env, callback, rollout_buffer, n_rollout_steps, use_masking)

        assert isinstance(
            rollout_buffer, (MaskableRolloutBuffer, MaskableDictRolloutBuffer)
        ), "RolloutBuffer doesn't support action masking"
        assert self._last_obs is not None, "No previous observation was provided"

        cpu = th.device("cpu")
        self.policy.set_training_mode(False)
        self.sync_rollout_policy()
        n_steps = 0
        action_masks = None
        rollout_buffer.reset()

        if use_masking and not is_masking_supported(env):
            raise ValueError("Environment does not support action masking. Consider using ActionMasker wrapper")

        callback.on_rollout_start()
        # Callbacks (e.g. exploration adjustment) do not modify weights, but re-sync if weights changed.
        while n_steps < n_rollout_steps:
            with th.no_grad():
                obs_tensor = obs_as_tensor(self._last_obs, cpu)  # type: ignore[arg-type]
                if use_masking:
                    action_masks = get_action_masks(env)
                actions, values, log_probs = actor(obs_tensor, action_masks=action_masks)

            actions = actions.numpy()
            new_obs, rewards, dones, infos = env.step(actions)

            self.num_timesteps += env.num_envs

            callback.update_locals(locals())
            if not callback.on_step():
                return False

            self._update_info_buffer(infos, dones)
            n_steps += 1

            if isinstance(self.action_space, spaces.Discrete):
                actions = actions.reshape(-1, 1)

            for idx, done in enumerate(dones):
                if (
                    done
                    and infos[idx].get("terminal_observation") is not None
                    and infos[idx].get("TimeLimit.truncated", False)
                ):
                    terminal_obs = actor.obs_to_tensor(infos[idx]["terminal_observation"])[0]
                    with th.no_grad():
                        terminal_value = actor.predict_values(terminal_obs)[0]
                    rewards[idx] += self.gamma * float(terminal_value.item())

            rollout_buffer.add(
                self._last_obs,
                actions,
                rewards,
                self._last_episode_starts,
                values,
                log_probs,
                action_masks=action_masks,
            )
            self._last_obs = new_obs  # type: ignore[assignment]
            self._last_episode_starts = dones

        with th.no_grad():
            values = actor.predict_values(obs_as_tensor(new_obs, cpu))  # type: ignore[arg-type]

        rollout_buffer.compute_returns_and_advantage(last_values=values, dones=dones)
        callback.on_rollout_end()
        return True


def optimize(model: MaskablePPO, hybrid: bool = False) -> MaskablePPO:
    """Attach GPU buffer preloading and optional CPU-rollout / GPU-update hybrid mode."""
    if isinstance(model.rollout_buffer, MaskableRolloutBuffer) and not isinstance(
        model.rollout_buffer, MaskableDictRolloutBuffer
    ):
        model.rollout_buffer.__class__ = PreloadedRolloutBuffer
        model.rollout_buffer._gpu_cache = None

    if hybrid and model.device.type != "cpu":
        # Avoid duplicating Adam state on CPU; the shadow policy only runs no_grad inference.
        saved_opt = getattr(model.policy, "optimizer", None)
        model.policy.optimizer = None
        try:
            actor = copy.deepcopy(model.policy).to("cpu")
        finally:
            model.policy.optimizer = saved_opt
        actor.set_training_mode(False)
        model.__class__ = HybridMaskablePPO
        model._hybrid_policy = actor
        model.mg_compute = "hybrid"
    else:
        model.mg_compute = "direct"
    return model
