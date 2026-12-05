/** Browser stream/session logic concatenated into `CHAT_SCRIPT` inside `chat-client.ts` (keeps that file under the LOC cap). */
export const CHAT_STREAM_SCRIPT = `
  let sessionProbe = false;
  const openStream = () => {
    if (es) { es.close(); es = null; }
    if (sessionExpired) { setSseState(false); return; }
    if (!activeConv) { setSseState(false); return; }
    let maxId = 0, maxEdited = 0;
    for (const m of [...messages, ...threadMessages]) { if (m.id > maxId) maxId = m.id; if (m.editedAt && m.editedAt > maxEdited) maxEdited = m.editedAt; }
    es = new EventSource("api/web/stream?" + botQs() + "&c=" + encodeURIComponent(activeConv) + "&after=" + maxId + "&afterEdited=" + maxEdited);
    es.onopen = () => setSseState(true);
    es.onerror = () => {
      setSseState(false);
      if (sessionExpired) { es?.close(); return; }
      // EventSource never exposes the HTTP status, so a lightweight GET probes whether the session is gone:
      // a 401 shows the expiry banner (via apiGet) instead of retrying forever; any other outcome lets the
      // built-in reconnect run (including the server closing the stream at its 10-minute lifetime).
      if (sessionProbe) return;
      sessionProbe = true;
      void apiGet("api/web/conversations?" + botQs()).catch(() => {}).finally(() => { sessionProbe = false; });
    };
    es.addEventListener("messages", (ev) => {
      setSseState(true);
      const list = Array.isArray(JSON.parse(ev.data).messages) ? JSON.parse(ev.data).messages : [];
      if (list.length === 0) return;
      let hitMain = false, hitThread = false;
      for (const next of list) {
        if (!next.thread) {
          const i = messages.findIndex((m) => m.id === next.id);
          if (i >= 0) messages[i] = next; else { messages.push(next); hitMain = true; }
        } else {
          if (next.thread === activeThread) {
            const i = threadMessages.findIndex((m) => m.id === next.id);
            if (i >= 0) threadMessages[i] = next; else { threadMessages.push(next); hitThread = true; }
          }
          if (next.role === "status" || !seenThreadIds.has(next.id)) {
            seenThreadIds.add(next.id);
            bumpThreadInList(threads, next);
          }
        }
      }
      renderAllMessages(hitMain, hitThread);
      void refreshConversations();
    });
    es.addEventListener("reset", () => {
      // The ledger's watermark regressed (a backup restore replaced jabbu.db while the stream was
      // open): the rendered rows are pre-restore and the stream cursors point past the ledger.
      // Re-fetch from after=0 and re-open the stream with fresh cursors.
      if (activeConv) void selectConversation(activeConv, false);
    });
  };
`;
