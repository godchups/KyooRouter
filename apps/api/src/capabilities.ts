import type { CanonicalRequest } from './canonical.js';

export interface Capabilities {
  stream: boolean;
  tools: boolean;
  parallelToolCalls: boolean;
  disableParallelToolCalls: boolean;
  toolChoiceRequired: boolean;
  toolChoiceSpecific: boolean;
  imageBase64: boolean;
  imageUrl: boolean;
  structuredJsonObject: boolean;
  structuredJsonSchema: boolean;
  strictTools: boolean;
  embeddings: boolean;
  seed: boolean;
  topK: boolean;
  stop: boolean;
  system: boolean;
}

const OPENAI_CAPS: Capabilities = {
  stream: true,
  tools: true,
  parallelToolCalls: true,
  disableParallelToolCalls: true,
  toolChoiceRequired: true,
  toolChoiceSpecific: true,
  imageBase64: true,
  imageUrl: true,
  structuredJsonObject: true,
  structuredJsonSchema: true,
  strictTools: true,
  embeddings: true,
  seed: true,
  topK: false,
  stop: true,
  system: true,
};

export const CAPABILITIES: Record<string, Capabilities> = {
  openai: OPENAI_CAPS,
  openai_compatible: { ...OPENAI_CAPS },
  anthropic: {
    stream: true,
    tools: true,
    parallelToolCalls: true,
    disableParallelToolCalls: true,
    toolChoiceRequired: true,
    toolChoiceSpecific: true,
    imageBase64: true,
    imageUrl: false,
    structuredJsonObject: false,
    structuredJsonSchema: false,
    strictTools: false,
    embeddings: false,
    seed: false,
    topK: true,
    stop: true,
    system: true,
  },
  gemini: {
    stream: true,
    tools: true,
    parallelToolCalls: true,
    disableParallelToolCalls: false,
    toolChoiceRequired: true,
    toolChoiceSpecific: true,
    imageBase64: true,
    imageUrl: false,
    structuredJsonObject: true,
    structuredJsonSchema: true,
    strictTools: false,
    embeddings: true,
    seed: true,
    topK: true,
    stop: true,
    system: true,
  },
};

export function requiredFeatures(request: CanonicalRequest): string[] {
  const features = new Set<string>();
  if (request.stream) features.add('streaming');
  if (request.system) features.add('system instruction');
  if (request.tools?.length) features.add('tool calling');
  if (request.tools?.some((tool) => tool.strict)) features.add('strict tool schemas');
  if (request.parallelToolCalls === true) features.add('parallel tool calls');
  if (request.parallelToolCalls === false) features.add('disable parallel tool calls');
  if (request.toolChoice?.mode === 'required') features.add('tool_choice=required');
  if (request.toolChoice?.mode === 'tool') features.add('tool_choice=specific tool');
  if (request.stop?.length) features.add('stop sequences');
  if (request.seed !== undefined) features.add('seed');
  if (request.topK !== undefined) features.add('top_k');
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === 'image') {
        features.add(part.url ? 'image URL input' : 'base64 image input');
      }
    }
  }
  if (request.responseFormat?.type === 'json_object') features.add('structured output: json_object');
  if (request.responseFormat?.type === 'json_schema') features.add('structured output: json_schema');
  return [...features];
}

export function missingCapabilities(request: CanonicalRequest, caps: Capabilities): string[] {
  const missing: string[] = [];
  if (request.stream && !caps.stream) missing.push('streaming');
  if (request.system && !caps.system) missing.push('system instruction');
  if (request.tools?.length && !caps.tools) missing.push('tool calling');
  if (request.tools?.some((tool) => tool.strict) && !caps.strictTools)
    missing.push('strict tool schemas');
  if (request.parallelToolCalls === true && !caps.parallelToolCalls) missing.push('parallel tool calls');
  if (request.parallelToolCalls === false && !caps.disableParallelToolCalls)
    missing.push('disable parallel tool calls');
  if (request.toolChoice?.mode === 'required' && !caps.toolChoiceRequired)
    missing.push('tool_choice=required');
  if (request.toolChoice?.mode === 'tool' && !caps.toolChoiceSpecific)
    missing.push('tool_choice=specific tool');
  if (request.stop?.length && !caps.stop) missing.push('stop sequences');
  if (request.seed !== undefined && !caps.seed) missing.push('seed');
  if (request.topK !== undefined && !caps.topK) missing.push('top_k');
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === 'image') {
        if (part.url && !caps.imageUrl) missing.push('image URL input');
        if (!part.url && !caps.imageBase64) missing.push('base64 image input');
      }
    }
  }
  if (request.responseFormat?.type === 'json_object' && !caps.structuredJsonObject)
    missing.push('structured output: json_object');
  if (request.responseFormat?.type === 'json_schema' && !caps.structuredJsonSchema)
    missing.push('structured output: json_schema');
  return [...new Set(missing)];
}
