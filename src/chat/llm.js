// 大模型调用层：只做一件事——把 messages（和可选的工具清单）发给大模型，拿回它的回答。
// 用的是 OpenAI 兼容的 /chat/completions 接口，所以 DeepSeek、通义千问、Kimi、
// OpenAI、本地 Ollama 等都能直接换，只要改 .env 里的 LLM_BASE_URL / LLM_MODEL。
import { createLogger } from '../logger.js';

const log = createLogger('llm');

export function isDeepSeekFlash(config) {
  return config.model === 'deepseek-flash' && new URL(config.baseUrl).hostname === 'api.deepseek.com';
}

/**
 * @param {object} llmConfig  config.llm
 * @param {object[]} messages 对话消息（system / user / assistant / tool）
 * @param {object[]} [tools]  可选：工具清单。带上它，大模型就可能不直接说话，而是要求“调用某个工具”
 * @returns {Promise<{ text: string, toolCalls: object[], message: object }>}
 *   text：大模型说的话；toolCalls：它要求调用的工具（没有就是空数组）；
 *   message：原始的 assistant 消息，Agent 循环需要把它原样放回对话里
 */
export async function chatCompletion(llmConfig, messages, tools) {
  const url = `${llmConfig.baseUrl.replace(/\/$/, '')}/chat/completions`;

  const body = {
    model: llmConfig.model,
    messages,
    temperature: 0.8, // 稍高一点，聊天更有“人味”
    max_tokens: 4096,
  };
  // 聊天记忆只存可见文本，跨任务回调不保留模型推理内容。
  if (isDeepSeekFlash(llmConfig)) {
    body.thinking = { type: llmConfig.thinking === false || llmConfig.effort==='off' ? 'disabled' : 'enabled' };
    if (body.thinking.type === 'enabled') {
      delete body.temperature;
      body.reasoning_effort = ['low','high','max'].includes(llmConfig.effort) ? llmConfig.effort : 'high';
      body.max_tokens = {low:4096,high:8192,max:16384}[body.reasoning_effort];
    }
  }
  if (tools?.length) body.tools = tools;
  if (llmConfig.json && isDeepSeekFlash(llmConfig)) body.response_format={type:'json_object'};

  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${llmConfig.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(llmConfig.timeoutMs),...(llmConfig.signal?[llmConfig.signal]:[])]),
  });

  if (!response.ok) {
    // 只在终端输出脱敏后的服务端诊断，避免原文进入 Web 广播。
    let error;
    try { error = (await response.json())?.error; } catch {}
    const fallback = {401:'请核对密钥',402:'请检查账户余额',429:'请求受限，请稍后重试'};
    const detail = [error?.code, error?.param, typeof error === 'string' ? error : error?.message]
      .filter(v => typeof v === 'string' || typeof v === 'number').join(' ')
      .replaceAll(llmConfig.apiKey, '[已隐藏]')
      .replace(/(?:sk-|Bearer\s+)[^\s"',]+/gi, '[已隐藏]')
      .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 320);
    if (detail) console.error('[llm] 接口诊断', detail);
    const hint = fallback[response.status] || (detail ? '请查看终端接口诊断' : '接口未提供错误详情');
    throw new Error(`大模型接口返回 ${response.status}（模型 ${body.model}，工具 ${tools?.length ?? 0} 个）${hint}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  const message = choice?.message;
  const usage = data.usage ?? {};
  const finishReason = choice?.finish_reason ?? 'unknown';
  log.info(`effort=${body.reasoning_effort??body.thinking?.type??'default'} finish_reason=${finishReason} completion_tokens=${usage.completion_tokens ?? '-'} reasoning_tokens=${usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? '-'} tools=${message?.tool_calls?.length ?? 0}`);
  return {
    finishReason, usage,
    text: message?.content?.trim() ?? '',
    toolCalls: message?.tool_calls ?? [],
    message,
  };
}
