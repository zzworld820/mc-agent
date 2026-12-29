"""Fixed-batch inference only. Sampling, episode boundaries and GAE stay on CPU."""
import torch


class GraphSampler:
    @torch.no_grad()
    def __init__(self, net, *example):
        # The graph reads the live policy's parameters, updated in place by Adam.
        # Never capture the random action draw or retain a replay buffer in PPO.
        self.net = net
        self.inputs = tuple(x.cuda() for x in example)
        stream = torch.cuda.Stream()
        stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(stream):
            for _ in range(5):
                net(*self.inputs)
        torch.cuda.current_stream().wait_stream(stream)
        self.graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(self.graph, stream=stream):
            self.outputs = net(*self.inputs)

    @torch.no_grad()
    def __call__(self, *inputs):
        for target, source in zip(self.inputs, inputs, strict=True):
            if source.shape != target.shape or source.dtype != target.dtype:
                raise ValueError("Unexpected PvE inference input")
            target.copy_(source, non_blocking=True)
        self.graph.replay()
        # Each iteration needs fresh storage for old values and recurrent state.
        return tuple(x.cpu() for x in self.outputs)
