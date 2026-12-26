"""Shared semantic embedding for ground, feet and head. Layout comes from the Node ABI."""

import torch
from stable_baselines3.common.torch_layers import BaseFeaturesExtractor


class TerrainEncoder(BaseFeaturesExtractor):
    def __init__(self, observation_space, grid, categories):
        offset, cells, stride, width = (grid[k] for k in ("offset", "cells", "stride", "width"))
        if observation_space.shape != (offset + cells * stride,):
            raise ValueError("Observation grid mismatch")
        super().__init__(observation_space, offset + cells * (stride - 3 + 3 * width))
        self.offset, self.cells, self.stride = offset, cells, stride
        self.scale = grid["scale"]
        self.embedding = torch.nn.Embedding(categories, width)
        torch.nn.init.normal_(self.embedding.weight, std=0.1)

    def forward(self, obs):
        grid = obs[:, self.offset:].reshape(-1, self.cells, self.stride)
        ids = torch.round(grid[:, :, :3] * self.scale).long().clamp(0, self.embedding.num_embeddings - 1)
        blocks = self.embedding(ids).flatten(start_dim=2)
        tiles = torch.cat((blocks, grid[:, :, 3:]), dim=2)
        return torch.cat((obs[:, :self.offset], tiles.flatten(start_dim=1)), dim=1)
