"use client";

// Shows a Xaman sign request: a QR code to scan on a computer, or a button
// that opens the Xaman app on a phone. Xaman signs and submits it to the XRP
// Ledger; this waits for the answer (Xaman's live status socket, with a slow
// check as a fallback) and reports back.

import { useEffect, useRef } from "react";
import { api, XamanPayload, XamanStatus } from "@/lib/api";

export default function XamanSign({ payload, onResult, compact = false }:
  { payload: XamanPayload; onResult: (s: XamanStatus | Error) => void; compact?: boolean }) {
  const done = useRef(false);
  const cb = useRef(onResult);
  cb.current = onResult;

  useEffect(() => {
    done.current = false;
    let ws: WebSocket | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    const finish = async () => {
      if (done.current) return;
      try {
        const s = await api.xamanStatus(payload.uuid);
        if (!s.resolved && !s.expired) return;
        done.current = true;
        cb.current(s);
      } catch (e) { /* try again on the next tick */ }
    };
    try {
      if (payload.ws) {
        ws = new WebSocket(payload.ws);
        ws.onmessage = (m) => {
          try {
            const d = JSON.parse(String(m.data));
            if ("signed" in d || d.expired || d.expires_in_seconds === 0) finish();
          } catch { /* ignore */ }
        };
      }
    } catch { ws = null; }
    poll = setInterval(finish, 8000);          // fallback in case the socket drops
    const stop = setTimeout(() => {
      if (!done.current) { done.current = true; cb.current(new Error("The Xaman request expired. Try again.")); }
    }, 11 * 60_000);
    return () => { ws?.close(); if (poll) clearInterval(poll); clearTimeout(stop); };
  }, [payload.uuid, payload.ws]);

  const phone = typeof navigator !== "undefined" && /android|iphone|ipad|mobile/i.test(navigator.userAgent);
  return (
    <div className="xaman">
      {!phone && payload.qr && !compact && <img src={payload.qr} alt="QR code to scan with the Xaman app" width={180} height={180} />}
      <span className="muted small">
        {phone ? "Open Xaman, check the details, and slide to sign." : "Scan with the Xaman app, check the details, and slide to sign."}
      </span>
      {payload.link && <a className="btn primary" href={payload.link} target="_blank" rel="noreferrer">Open in Xaman</a>}
      <span className="sell-status" aria-live="polite">Waiting for Xaman…</span>
    </div>
  );
}
