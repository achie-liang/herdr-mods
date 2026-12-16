// Loaded only in the WKWebView IdeReview isolated content world, before annotator.js.
(() => {
  if (window.__ideNativeReview) return;
  let sequence = 0;
  const callbacks = new Map();
  const handler = window.webkit.messageHandlers.ideNativeReview;
  window.__ideNativeReview = {
    send(message, callback) {
      const id = ++sequence;
      const timer = setTimeout(() => {
        callbacks.delete(id);
        callback({ ok: false, error: 'UI Review 未响应；标注留在当前页面' });
      }, 8000);
      callbacks.set(id, value => { clearTimeout(timer); callback(value); });
      handler.postMessage({ ...message, id, url: location.href });
      return true;
    },
    copy(nonce, text) {
      handler.postMessage({ type: 'copy', activationNonce: nonce, text, url: location.href });
    },
    dispose() { callbacks.clear(); },
  };
  window.__ideNativeReviewReply = (id, value) => {
    const callback = callbacks.get(id);
    callbacks.delete(id);
    callback?.(value);
  };
})();
