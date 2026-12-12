// Pages Function：把 /api/* 请求交给仓库里已有的 Worker 逻辑处理
import worker from '../../src/index.js';

export async function onRequest(context) {
  return worker.fetch(context.request, context.env);
}
