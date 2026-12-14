const explanations={
  AI_TIMEOUT:'等待模型服务超时', AI_HTTP:'模型服务返回错误', AI_NETWORK:'网络连接失败',
  AI_ENDPOINT:'接口地址校验失败', AI_PROTOCOL:'接口协议不匹配', AI_DNS:'域名解析失败',
  AI_TLS:'TLS 校验失败', AI_RESPONSE:'服务返回的数据缺少可交付正文或格式异常',
  AI_OUTPUT_LIMIT:'模型达到输出上限，未返回最终正文',
  AI_RESPONSE_SIZE:'服务返回的数据超出大小限制', VAULT_REPLY_STORAGE:'收到回答后，本机保存失败',
  VAULT_CALL_UNCONFIRMED:'调用结果待核实',
};

export function modelReceiptSummary(receipt){
  if(!receipt)return '';
  return [
    receipt.code && ((explanations[receipt.code] || '调用失败')+' ('+receipt.code+')'),
    receipt.httpStatus && 'HTTP '+receipt.httpStatus,
    receipt.providerErrorCode, receipt.finishReason && '结束原因 '+receipt.finishReason,
    receipt.providerTraceId && '服务商日志号 '+receipt.providerTraceId,
    receipt.providerRequestId && '服务商响应号 '+receipt.providerRequestId,
    receipt.clientSessionId && '客户端会话 '+receipt.clientSessionId,
  ].filter(Boolean).join(' · ');
}
