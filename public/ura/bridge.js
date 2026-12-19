/* ============================================================
 * Ura 游戏 ↔ 小手机 桥接层
 * 在游戏脚本之前加载：把游戏内部的 LW_API_* 配置固定成标记值，
 * 并把发往标记地址的模型请求转给父窗口（小手机）代理。
 * ============================================================ */
(function () {
  'use strict';

  var MARK = 'https://ura-bridge.local';
  var origSet = Storage.prototype.setItem;
  var origRemove = Storage.prototype.removeItem;
  var origGet = Storage.prototype.getItem;

  function isBridgeKey(key) {
    return typeof key === 'string' && key.indexOf('LW_API_') === 0;
  }

  // 游戏设置页会改写/清空 LW_API_*，这里拦下来，保证永远读到自己桥接的标记值
  Storage.prototype.setItem = function (key, value) {
    if (this === window.localStorage && isBridgeKey(key)) return;
    return origSet.call(this, key, value);
  };
  Storage.prototype.removeItem = function (key) {
    if (this === window.localStorage && isBridgeKey(key)) return;
    return origRemove.call(this, key);
  };

  try {
    origSet.call(window.localStorage, 'LW_API_URL', MARK);
    origSet.call(window.localStorage, 'LW_API_KEY', 'phone-bridge');
    origSet.call(window.localStorage, 'LW_API_MODEL', 'phone-bridge');
  } catch (e) { /* 隐私模式下 localStorage 不可用，桥接照常走 fetch 拦截 */ }

  function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(function (part) {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      }).join('');
    }
    return '';
  }

  function parseAborted() {
    try { return new DOMException('Aborted', 'AbortError'); }
    catch (e) { var err = new Error('Aborted'); err.name = 'AbortError'; return err; }
  }

  var realFetch = window.fetch.bind(window);

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('ura-bridge.local') === -1) {
      return realFetch(input, init);
    }

    var options = init || {};
    var body = options.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    body = body && typeof body === 'object' ? body : {};

    var systemParts = [];
    if (typeof body.system === 'string' && body.system) systemParts.push(body.system);
    var messages = [];
    if (Array.isArray(body.messages)) {
      body.messages.forEach(function (m) {
        if (!m || typeof m !== 'object') return;
        if (m.role === 'system') {
          var sysText = textOf(m.content);
          if (sysText) systemParts.push(sysText);
        } else {
          messages.push({ role: m.role, content: textOf(m.content) });
        }
      });
    }

    var bridge = window.parent && window.parent.__URA_BRIDGE__;
    var signal = options.signal;

    return new Promise(function (resolve, reject) {
      if (!bridge || typeof bridge.callAI !== 'function') {
        reject(new Error('小手机桥接未就绪，请重新打开这个玩法'));
        return;
      }
      if (signal && signal.aborted) {
        reject(parseAborted());
        return;
      }
      var onAbort = null;
      if (signal) {
        onAbort = function () { reject(parseAborted()); };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve().then(function () {
        return bridge.callAI({
          systemPrompt: systemParts.join('\n\n'),
          messages: messages,
          maxTokens: body.max_tokens,
          temperature: body.temperature,
        });
      }).then(function (text) {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        var data = JSON.stringify({
          choices: [{ message: { role: 'assistant', content: text == null ? '' : String(text) } }],
        });
        resolve(new Response(data, { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }, function (err) {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  };
})();
