/* Explicit, text-only clipboard transfers over the approved peer connection. */
'use strict';
function bindDeskClipboard(options) {
  const { channel, isAllowed, refresh, receive } = options;
  let remote = false;
  const withinLimit = text => typeof text === 'string' && text.length > 0 && new TextEncoder().encode(text).length <= 8192;
  const active = () => channel.readyState === 'open' && isAllowed();
  function send(data) {
    if (!active() || channel.bufferedAmount > 32768) return false;
    try { channel.send(JSON.stringify(data)); return true; } catch { return false; }
  }
  channel.onopen = () => { send({ type: 'ready' }); refresh(); };
  channel.onclose = () => { remote = false; refresh(); };
  channel.onmessage = ev => {
    if (!active() || typeof ev.data !== 'string' || ev.data.length > 50000) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (!remote) { remote = true; send({ type: 'ack' }); refresh(); }
    } else if (msg.type === 'ack') {
      remote = true; refresh();
    } else if (msg.type === 'text' && remote && withinLimit(msg.text)) {
      receive(msg.text);
    }
  };
  if (channel.readyState === 'open') channel.onopen();
  return {
    ready: () => remote && active(),
    withinLimit,
    sendText: text => remote && withinLimit(text) && send({ type: 'text', text })
  };
}
