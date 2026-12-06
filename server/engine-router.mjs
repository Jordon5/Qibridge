// 引擎路由：按会话标识把请求分给 DSH 或 pi，向上暴露同一个 client 接口。
//
// 依据 2026-11-23 会话确定的 v1 协议：
// - 手机/网页只使用控制台统一协议，不感知上游引擎差别；
// - 后端保存真实绑定，不信任客户端传来的引擎字段或上游地址；
// - 不支持的能力明确返回 unsupported，不静默降级成另一种行为。
//
// 会话标识约定：pi 会话带 `pi:` 前缀；其余一律交给 DSH，保持既有行为不变。

export const PI_PREFIX = 'pi:';

export function engineOf(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith(PI_PREFIX) ? 'pi' : 'dsh';
}

// 把 pi 的路由标识还原成 pi 自己的会话 id
export function piSessionId(sessionId) {
  return String(sessionId).slice(PI_PREFIX.length);
}

const UNSUPPORTED = {
  // 明确的“本引擎不支持”，而不是实现缺失
  dshOnly: new Set([
    'page', 'queue', 'fork', 'attachment', 'directory', 'file', 'commands', 'skills', 'executeCommand',
    'jobs', 'jobOutput', 'killJob', 'taskBoard', 'organizeSession', 'createWorkspace', 'renameWorkspace',
    'workspaces', 'agentPresets', 'permissions', 'permission', 'interactions', 'decide', 'release',
    'answerQuestions', 'promptChild', 'interruptChild'
  ]),
  piOnly: new Set([])
};

export function unsupportedError(engine, operation) {
  const error = new Error(`引擎 ${engine} 不支持 ${operation}`);
  error.code = 'unsupported';
  error.status = 501;
  return error;
}

// dsh / pi 为已构造好的客户端；pi 可为 null 表示未启用
export function createEngineRouter({ dsh, pi = null }) {
  if (!dsh) throw new Error('dsh client is required');

  function piClient() {
    if (!pi) {
      const error = new Error('pi 引擎未启用');
      error.code = 'engine_disabled';
      error.status = 503;
      throw error;
    }
    return pi;
  }

  // 会话级操作的路由表：名称 → 需要 pi 时如何调用
  const sessionScoped = {
    history: (sessionId) => engineOf(sessionId) === 'pi' ? piClient().history(piSessionId(sessionId)) : dsh.history(sessionId),
    follow: (sessionId, onFrame, onError) => engineOf(sessionId) === 'pi' ? piClient().follow(piSessionId(sessionId), onFrame, onError) : dsh.follow(sessionId, onFrame, onError),
    prompt: (sessionId, text, mode, images) => {
      if (engineOf(sessionId) !== 'pi') return dsh.prompt(sessionId, text, mode, images);
      // pi 首版只支持文字
      if (images !== undefined && (!Array.isArray(images) || images.length)) {
        const error = new Error('pi 会话暂不支持图片或附件');
        error.code = 'unsupported'; error.status = 501; throw error;
      }
      return piClient().prompt(piSessionId(sessionId), text, mode);
    },
    cancel: (sessionId) => engineOf(sessionId) === 'pi' ? piClient().cancel(piSessionId(sessionId)) : dsh.cancel(sessionId),
    rename: (sessionId, title) => engineOf(sessionId) === 'pi' ? piClient().rename(piSessionId(sessionId), title) : dsh.rename(sessionId, title),
    selectModel: (sessionId, options) => engineOf(sessionId) === 'pi' ? piClient().selectModel(piSessionId(sessionId), options) : dsh.selectModel(sessionId, options)
  };

  const router = {
    // 会话列表合并两个引擎；pi 侧失败不能拖垮 DSH 列表
    async list(cursor) {
      const primary = await dsh.list(cursor);
      if (!pi) return primary;
      let items = [];
      try { items = (await pi.list()).items; } catch { items = []; }
      if (!items.length) return primary;
      return { ...primary, items: [...(primary?.items ?? []), ...items] };
    },

    async create(request) {
      // 新建默认走 DSH；显式 engine:'pi' 才新建 pi 会话
      if (request?.engine === 'pi') {
        const created = await piClient().create(request.cwd);
        return { sessionId: created.sessionId, id: created.id };
      }
      return dsh.create(request);
    },

    async models() {
      const base = await dsh.models();
      if (!pi) return base;
      try {
        const extra = await pi.models();
        if (!extra?.models?.length) return base;
        return { ...base, models: [...(base?.models ?? []), ...extra.models.map((model) => ({ ...model, engine: 'pi' }))] };
      } catch { return base; }
    },

    close() {
      try { dsh.close?.(); } catch {}
      try { pi?.close?.(); } catch {}
    }
  };

  // 其余方法：DSH 直接转发，pi 会话明确报 unsupported
  const dshPassthrough = [
    'page', 'queue', 'fork', 'attachment', 'directory', 'file', 'commands', 'skills', 'executeCommand',
    'jobs', 'jobOutput', 'killJob', 'taskBoard', 'organizeSession', 'createWorkspace', 'renameWorkspace',
    'workspaces', 'agentPresets', 'permissions', 'permission', 'interactions', 'decide', 'release',
    'answerQuestions', 'promptChild', 'interruptChild'
  ];
  // 全部返回 Promise：调用方统一用 await/catch，不会因同步抛错而漏掉错误处理
  for (const name of dshPassthrough) {
    router[name] = async (...args) => {
      // 第一个参数通常是 sessionId；非会话级方法直接转发
      const sessionId = typeof args[0] === 'string' ? args[0] : undefined;
      if (sessionId && sessionId.includes(':') && engineOf(sessionId) === 'pi') throw unsupportedError('pi', name);
      if (typeof dsh[name] !== 'function') throw unsupportedError('dsh', name);
      return dsh[name](...args);
    };
  }

  for (const [name, handler] of Object.entries(sessionScoped)) {
    router[name] = async (...args) => {
      const sessionId = args[0];
      if (typeof sessionId !== 'string' || !sessionId) {
        const error = new Error('缺少会话标识');
        error.code = 'invalid'; error.status = 400; throw error;
      }
      return handler(...args);
    };
  }

  for (const name of ['bindExecution', 'executionId', 'checkExecution', 'hasPendingApproval', 'hasPendingQuestion', 'pendingApprovalCount', 'answerInteraction']) {
    if (typeof dsh[name] === 'function') router[name] = (...args) => dsh[name](...args);
  }

  // 生命周期监听只来自 DSH；pi 没有等价全局通道
  router.onLifecycle = (listener) => typeof dsh.onLifecycle === 'function' ? dsh.onLifecycle(listener) : () => {};

  return router;
}
