"use client";

import { useState } from "react";
import { CHAIN_LABEL, type Chain } from "@/lib/address";
import { api, money, type Holding, type Listing, type Listings, type XamanPayload, type XamanStatus } from "@/lib/api";
import XamanSign from "./XamanSign";
import ListForSale from "./ListForSale";
import * as evm from "@/lib/evm";
import NftThumb from "./NftThumb";

// NFTs this portfolio (or the selected wallet) has listed for sale, across
// marketplaces: OpenSea for Ethereum, its layer 2s and Robinhood Chain;
// Magic Eden for Solana.

function price(amount: string | null, currency: string) {
  if (amount == null) return "–";
  const n = Number(amount);
  const shown = n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 })
    : n.toLocaleString(undefined, { maximumFractionDigits: n < 1 ? 4 : 2 });
  return `${shown} ${currency}`;
}

function expires(iso: string | null) {
  if (!iso) return "No end date";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "Ending now";
  const h = ms / 3_600_000;
  if (h < 1) return `Ends in ${Math.max(1, Math.round(ms / 60_000))}m`;
  if (h < 48) return `Ends in ${Math.round(h)}h`;
  return `Ends ${new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// Cancel button under one listing. OpenSea (Seaport) listings are cancelled
// on-chain from the seller's own wallet, so nobody can buy them afterwards;
// other marketplaces open their own page to cancel there.
function CancelListing({ l, onDone }: { l: Listing; onDone: (key: string) => void }) {
  const [stage, setStage] = useState<"idle" | "confirm" | "working" | "done">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  const [xaman, setXaman] = useState<XamanPayload | null>(null);
  const id = `${l.marketplace}:${l.key}:${l.url}`;
  const c = l.cancel;
  const chainId = evm.CHAIN_IDS[l.chain];

  if (!c || (c.kind === "seaport" && !chainId)) {
    return <a className="li-cancel" href={l.url} target="_blank" rel="noreferrer noopener">Cancel on {l.marketplace} ↗</a>;
  }
  if (stage === "done") return <span className="li-cancel done">Cancelled</span>;

  async function runXaman() {
    if (!c || c.kind !== "xaman") return;
    setStage("working"); setMsg("Asking Xaman for a sign request…");
    try { setXaman(await api.xamanCancel(c.offer, l.owner)); setMsg(null); }
    catch (e) { setMsg((e as Error).message); setStage("confirm"); }
  }
  function xamanDone(r: XamanStatus | Error) {
    setXaman(null);
    if (r instanceof Error) { setMsg(r.message); setStage("confirm"); return; }
    if (!r.signed) { setMsg(r.expired ? "The Xaman request expired. Try again." : "You declined it in Xaman. Nothing changed."); setStage("confirm"); return; }
    if (r.result && r.result !== "tesSUCCESS") { setMsg(`The XRP Ledger refused it (${r.result}).`); setStage("confirm"); return; }
    setStage("done"); setMsg(null); onDone(id);
  }

  async function run() {
    if (!c || c.kind !== "seaport") return;
    setStage("working"); setMsg("Connecting your wallet…");
    try {
      const me = await evm.connect();
      if (me !== c.parameters.offerer.toLowerCase()) {
        throw new Error(`Connect the wallet that made this listing (${c.parameters.offerer.slice(0, 6)}…${c.parameters.offerer.slice(-4)}).`);
      }
      setMsg("Switching network…");
      await evm.switchChain(chainId);
      setMsg("Confirm the cancel in your wallet (small network fee)…");
      const tx = await evm.cancelListing(me, c.seaport, c.parameters);
      setMsg("Waiting for it to confirm…");
      await evm.waitForTx(tx);
      setStage("done"); setMsg(null);
      onDone(id);
    } catch (e) {
      setMsg(evm.walletError(e)); setStage("confirm");
    }
  }

  return (
    <div className="li-cancel-box">
      {stage === "idle" && <button type="button" className="li-cancel" onClick={() => setStage("confirm")}>Cancel listing</button>}
      {stage === "confirm" && (
        <>
          <span>Cancel this {l.marketplace} listing? It costs a small network fee{c.kind === "xaman" ? " and you sign it in Xaman" : ""}, and once confirmed nobody can buy it at this price.</span>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="li-cancel" onClick={() => { setStage("idle"); setMsg(null); }}>Keep it</button>
            <button type="button" className="li-cancel danger" onClick={c.kind === "xaman" ? runXaman : run}>Yes, cancel</button>
          </div>
        </>
      )}
      {xaman && <XamanSign payload={xaman} onResult={xamanDone} />}
      {msg && <span className={stage === "working" ? "sell-status" : "warn"} aria-live="polite">{msg}</span>}
    </div>
  );
}

// NFTs in the wallet that aren't listed anywhere yet, each with "List for sale"
function ReadyToList({ holdings, listed, onListed }: { holdings: Holding[]; listed: Listings | null; onListed: () => void }) {
  const [selling, setSelling] = useState<Holding | null>(null);
  const [all, setAll] = useState(false);
  const [chain, setChain] = useState("all");
  const taken = new Set((listed?.listings ?? []).map((l) => l.key.toLowerCase()));
  const unlisted = holdings
    .filter((h) => h.nft && !h.spam && !h.compressed && Number(h.quantity) > 0 && !taken.has(h.key.toLowerCase()))
    .sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0) || (a.name ?? "").localeCompare(b.name ?? "", undefined, { numeric: true }));
  if (!unlisted.length) return null;
  const chains = [...new Set(unlisted.map((h) => h.chain))];
  const pick = chain === "all" ? unlisted : unlisted.filter((h) => h.chain === chain);
  const shown = all ? pick : pick.slice(0, 12);
  return (
    <div style={{ display: "grid", gap: 10, paddingTop: 14, borderTop: "1px solid var(--line)" }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "grid", gap: 2 }}>
          <h2 style={{ margin: 0 }}>Not listed yet</h2>
          <span style={{ color: "var(--muted)", fontSize: 13 }}>{unlisted.length} NFT{unlisted.length === 1 ? "" : "s"} you could list. Most valuable first.</span>
        </div>
        {chains.length > 1 && (
          <select value={chain} onChange={(e) => { setChain(e.target.value); setAll(false); }} aria-label="Network" style={{ padding: "6px 10px", fontSize: 13 }}>
            <option value="all">All networks</option>
            {chains.map((c) => <option key={c} value={c}>{CHAIN_LABEL[c as Chain] ?? c}</option>)}
          </select>
        )}
      </div>
      <div className="gal-grid">
        {shown.map((h) => (
          <div key={h.key} className="gal-tile">
            <NftThumb src={h.image} name={h.name ?? h.asset} spam={h.spam} size="fill" />
            <span className="nm" title={h.name ?? h.asset}>{h.name ?? h.asset}</span>
            <span className="sub">{h.value ? `Floor ${money(h.value)}` : "No floor price"}</span>
            <button type="button" className="sell" onClick={() => setSelling(h)}>List for sale</button>
          </div>
        ))}
      </div>
      {pick.length > 12 && (
        <button type="button" className="btn" style={{ justifySelf: "start", padding: "6px 12px", fontSize: 13 }} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${pick.length}`}
        </button>
      )}
      {selling && <ListForSale nft={selling} onClose={() => setSelling(null)} onListed={onListed} />}
    </div>
  );
}

export default function ListingsPanel({ data, loading, error, onRefresh, scanning = false, holdings = [] }:
  { data: Listings | null; loading: boolean; error: string | null; onRefresh: () => void; scanning?: boolean; holdings?: Holding[] }) {
  const [gone, setGone] = useState<Set<string>>(new Set());
  const markets = data ? [...new Set(data.listings.map((l) => l.marketplace))] : [];
  const cancelled = (id: string) => {
    setGone((g) => new Set(g).add(id));
    setTimeout(onRefresh, 20_000);   // marketplaces take a few seconds to notice
  };
  return (
    <section className="panel" style={{ display: "grid", gap: 14 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "grid", gap: 2 }}>
          <h2 style={{ margin: 0 }}>Listings</h2>
          <span style={{ color: "var(--muted)", fontSize: 13 }}>
            {data ? <>{data.count} listed{Number(data.total_usd) > 0 && <> · asking <strong className="num">{money(data.total_usd)}</strong> in total</>}
              {data.checked_at && <> · checked {new Date(data.checked_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</>}</> : "Checking marketplaces…"}
          </span>
        </div>
        <button className="btn" disabled={loading} onClick={onRefresh}>{loading ? "Checking…" : "Check again"}</button>
      </div>

      {error && <p className="loss" style={{ margin: 0 }}>{error}</p>}
      {scanning && <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>The scan is still running: names, pictures and floor prices fill in when it finishes.</p>}

      {data && data.sources.some((s) => !s.ok) && (
        <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
          Couldn&apos;t check: {data.sources.filter((s) => !s.ok).map((s) => s.name).join(", ")}. Listings there may be missing.
        </p>
      )}

      {data && data.count === 0 && !loading && (
        <p style={{ margin: 0, color: "var(--muted)" }}>Nothing listed right now on the marketplaces checked. Pick an NFT below to list it.</p>
      )}

      {data && data.count > 0 && (
        <div className="listings">
          {data.listings.filter((l) => !gone.has(`${l.marketplace}:${l.key}:${l.url}`)).map((l) => (
            <div key={`${l.marketplace}:${l.key}:${l.url}`} className="listing-card">
            <a href={l.url} target="_blank" rel="noreferrer noopener" className="listing">
              <NftThumb src={l.image} name={l.name} size="fill" link={false} />
              <div className="li-body">
                <div className="li-name" title={l.name}>{l.name}</div>
                <div className="row" style={{ gap: 6 }}>
                  <span className={`chip ${l.chain}`}>{CHAIN_LABEL[l.chain as Chain] ?? l.chain}</span>
                  <span className="chip plain">{l.marketplace}</span>
                </div>
                <div className="li-price">
                  <strong className="num">{price(l.price, l.currency)}</strong>
                  {l.price_usd && <span className="num" style={{ color: "var(--muted)" }}> · {money(l.price_usd)}</span>}
                </div>
                <div className="li-meta">
                  {l.floor?.usd
                    ? <span>Floor {money(l.floor.usd)}{l.vs_floor_pct != null &&
                        <span className={l.vs_floor_pct >= 0 ? "gain" : "loss"}> ({l.vs_floor_pct >= 0 ? "+" : ""}{l.vs_floor_pct}%)</span>}</span>
                    : <span>No floor price</span>}
                  {l.paid_usd && <span>Paid {money(l.paid_usd)}</span>}
                  <span>{expires(l.expires_at)}</span>
                  {l.quantity > 1 && <span>×{l.quantity}</span>}
                </div>
              </div>
            </a>
            <CancelListing l={l} onDone={cancelled} />
            </div>
          ))}
        </div>
      )}

      <ReadyToList holdings={holdings} listed={data} onListed={onRefresh} />

      <p style={{ margin: 0, fontSize: 12, color: "var(--muted)" }}>
        {markets.length > 0 && <>Found on {markets.join(", ")}. </>}
        Checks OpenSea for Ethereum, Base, Arbitrum, Optimism, Polygon and Robinhood Chain; Magic Eden, Tensor and the other
        Solana marketplaces Helius recognises plus SolOnChain (solonchain.io) for Solana; Exclusivo (exclusivo.one) for NFTs on Solana, Ethereum, Base, Polygon
        and Robinhood Chain; and the XRP Ledger itself, which covers every XRP marketplace.
        Prices are what each NFT is listed at; tap one to open it.
      </p>
    </section>
  );
}
