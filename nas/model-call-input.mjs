export const localModelInputProperties = {
  messages: {
    type: 'array', minItems: 1, maxItems: 100,
    description: '完整对话，按原顺序传递。与 prompt 二选一。可给首条 system，最后一条须为 user。',
    items: {
      type: 'object', additionalProperties: false, required: ['role', 'content'],
      properties: {
        role: { type: 'string', enum: ['system', 'user', 'assistant'] },
        content: { type: 'string', minLength: 1, maxLength: 64000 },
      },
    },
  },
  seed: {
    type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$', maxLength: 19,
    description: '本机推理的十进制种子，0 至 9223372036854775807。配对实验在两臂传同一字符串。',
  },
};

export function modelCallInput({ prompt, messages, seed }) {
  if (messages === undefined) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) {
      throw Error('请输入 1 至 16000 字的问题，或提供完整的 messages。');
    }
  } else {
    if (prompt !== undefined || !Array.isArray(messages) || messages.length < 1 || messages.length > 100) {
      throw Error('prompt 和 messages 二选一。messages 最多 100 条。');
    }
    for (const [index, row] of messages.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 2 ||
          !(index === 0 ? ['system', 'user'] : ['user', 'assistant']).includes(row.role) ||
          typeof row.content !== 'string' || !row.content.trim()) {
        throw Error('对话消息需要有效的 role 和 content。');
      }
    }
    if (messages.at(-1).role !== 'user' || new TextEncoder().encode(JSON.stringify(messages)).length > 100000) {
      throw Error('对话必须以 user 消息结尾，且序列化后最多 100000 字节。');
    }
  }
  if (seed !== undefined && (typeof seed !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(seed) ||
      BigInt(seed) > 0x7fffffffffffffffn)) throw Error('种子须为 63 位非负整数的十进制字符串。');
  return { prompt, messages, seed };
}
