"use client";

// "List for sale": one price, sent to every marketplace that network allows.
// The visitor's wallet signs; ChainScope only builds the listing and passes
// the signed result to the marketplace. Nothing is stored.

import { useEffect, useMemo, useState } from "react";
import NftThumb from "@/components/NftThumb";
import { CHAIN_LABEL, Chain } from "@/lib/address";
import { api, Holding, money, SellOptions, SellPlace, XamanPayload, XamanStatus } from "@/lib/api";
import XamanSign from "@/components/XamanSign";
import * as evm from "@/lib/evm";

const EVM_CHAINS = new Set(["ethereum", "base", "arbitrum", "optimism", "polygon", "robinhood"]);
const DURATIONS = [{ d: 1, l: "1 day" }, { d: 7, l: "7 days" }, { d: 30, l: "30 days" }, { d: 90, l: "3 months" }, { d: 180, l: "6 months" }];

let optionsCache: Promise<SellOptions> | null = null;
const loadOptions = () => (optionsCache ??= api.sellOptions().catch((e) => { optionsCache = null; throw e; }));

type Step = "form" | "review" | "working" | "done";

export default function ListForSale({ nft, onClose, onListed }: { nft: Holding; onClose: () => void; onListed?: () => void }) {
  const [, , contract = "", tokenId = ""] = nft.key.split(":");
  const isEvm = EVM_CHAINS.has(nft.chain);
  const isXrp = nft.chain === "xrp";
  const [xaman, setXaman] = useState<XamanPayload | null>(null);
  const [opts, setOpts] = useState<SellOptions | null>(null);
  const [prep, setPrep] = useState<evm.Prepared | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [price, setPrice] = useState("");
  const [days, setDays] = useState(30);
  const [route, setRoute] = useState("open");
  const [step, setStep] = useState<Step>("form");
  const [status, setStatus] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<{ place: string; url: string | null }[]>([]);

  useEffect(() => {
    loadOptions().then(setOpts).catch((e) => setLoadErr(e.message));
    if (isEvm) api.sellPrepare(nft.chain, contract, tokenId).then(setPrep).catch((e) => setLoadErr(e.message));
  }, [nft.chain, contract, tokenId, isEvm]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && step !== "working") onClose(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose, step]);

  const net = opts?.networks[nft.chain];
  const routes = net?.routes;
  const places: SellPlace[] = routes ? routes.find((r) => r.id === route)?.places ?? [] : net?.places ?? [];
  const direct = places.filter((p) => p.mode === "direct");
  const links = places.filter((p) => p.mode === "link");
  const symbol = isXrp ? "XRP" : prep?.payment_symbol ?? nft.floor?.currency ?? "";
  const decimals = isXrp ? 6 : prep?.payment_decimals ?? 18;

  let units: bigint | null = null;
  let priceErr: string | null = null;
  if (price.trim()) {
    try { units = evm.toUnits(price, decimals); if (units <= 0n) priceErr = "Enter a price above zero."; }
    catch (e) { priceErr = (e as Error).message; }
  }
  const split = useMemo(() => (prep && units && units > 0n ? evm.splitPrice(units, prep.fees)
    : isXrp && units && units > 0n ? { seller: units, parts: [] } : null), [prep, units, isXrp]);
  // USD estimate from the collection floor, when it's priced in the same coin
  const perCoin = nft.floor?.usd && Number(nft.floor.amount) > 0 && symbol.replace(/^W/, "") === nft.floor.currency.replace(/^W/, "")
    ? Number(nft.floor.usd) / Number(nft.floor.amount) : null;
  const usdOf = (v: number) => (perCoin ? money(String(v * perCoin)) : null);
  const floorAmt = nft.floor ? Number(nft.floor.amount) : null;
  const priceNum = Number(price) || 0;
  const lowVsFloor = floorAmt && priceNum > 0 && priceNum < floorAmt * 0.5;

  async function listXrp() {
    setStep("working"); setErr(null); setStatus("Asking Xaman for a sign request…");
    try {
      setXaman(await api.xamanList(contract, price.trim(), days));
    } catch (e) {
      setErr((e as Error).message); setStep("review");
    }
  }
  function xamanDone(r: XamanStatus | Error) {
    setXaman(null);
    if (r instanceof Error) { setErr(r.message); setStep("review"); return; }
    if (!r.signed) { setErr(r.expired ? "The Xaman request expired. Try again." : "You declined it in Xaman. Nothing was listed."); setStep("review"); return; }
    if (r.result && r.result !== "tesSUCCESS") {
      setErr(r.result === "tecNO_PERMISSION" || r.result === "tecNO_ENTRY"
        ? "The XRP Ledger refused it: the Xaman account you signed with doesn't hold this NFT."
        : `The XRP Ledger refused it (${r.result}).`);
      setStep("review"); return;
    }
    setResult([{ place: "XRP Ledger (every XRP marketplace)", url: `https://xrpscan.com/nft/${contract}` }]);
    setStep("done");
    onListed?.();
  }

  async function listNow() {
    if (isXrp) return listXrp();
    if (!prep || !units) return;
    setStep("working"); setErr(null);
    try {
      setStatus("Connecting your wallet…");
      const me = await evm.connect();
      setStatus(`Switching your wallet to ${CHAIN_LABEL[nft.chain as Chain] ?? nft.chain}…`);
      await evm.switchChain(prep.chain_id);
      setStatus("Checking that this wallet holds the NFT…");
      if (!(await evm.ownsToken(contract, tokenId, me, prep.item_type))) {
        throw new Error(`The connected wallet (${me.slice(0, 6)}…${me.slice(-4)}) doesn't hold this NFT. Switch to the account that does, then try again.`);
      }
      if (!(await evm.isApproved(contract, me, prep.conduit))) {
        setStatus("One-time step: approve OpenSea's marketplace contract for this collection in your wallet (small network fee)…");
        const tx = await evm.approve(contract, me, prep.conduit);
        setStatus("Waiting for the approval to confirm…");
        await evm.waitForTx(tx);
      }
      const counter = await evm.seaportCounter(prep.seaport, me);
      const { typed, parameters } = evm.buildListing({ prep, offerer: me, contract, tokenId, price: units, days, counter });
      setStatus("Sign the listing in your wallet (free, no network fee)…");
      const sig = await evm.signTyped(me, typed);
      setStatus("Sending it to OpenSea…");
      await api.sellSubmit(nft.chain, parameters, sig);
      setResult([{ place: "OpenSea", url: prep.opensea_url }]);
      setStep("done");
      onListed?.();
    } catch (e) {
      setErr(evm.walletError(e));
      setStep("review");
    }
  }

  const title = nft.name ?? prep?.name ?? nft.asset;
  return (
    <div className="modal-back" onClick={() => step !== "working" && onClose()}>
      <div className="modal panel" role="dialog" aria-modal="true" aria-label={`List ${title} for sale`} onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <h2>{step === "done" ? "Listed" : step === "form" ? "List for sale" : "Check and confirm"}</h2>
          {step !== "working" && <button type="button" className="btn ghost-x" aria-label="Close" onClick={onClose}>✕</button>}
        </div>

        <div className="sell-nft">
          <NftThumb src={nft.image ?? prep?.image ?? null} name={title} spam={false} size="fill" />
          <div style={{ minWidth: 0 }}>
            <strong style={{ overflowWrap: "anywhere" }}>{title}</strong>
            <div className="sub">
              <span className={`chip ${nft.chain}`}>{CHAIN_LABEL[nft.chain as Chain] ?? nft.chain}</span>
              {nft.floor && <> Floor {Number(nft.floor.amount).toLocaleString(undefined, { maximumFractionDigits: 4 })} {nft.floor.currency}
                {nft.floor.usd && <> ({money(nft.floor.usd)})</>}</>}
            </div>
          </div>
        </div>

        {loadErr && <p className="warn">{loadErr}</p>}
        {!opts && !loadErr && <p className="muted">Checking where this can be listed…</p>}

        {opts && step === "form" && (
          <>
            {routes && (
              <div className="sell-routes" role="radiogroup" aria-label="Where to list">
                {routes.map((r) => (
                  <label key={r.id} className={`sell-route${route === r.id ? " on" : ""}`}>
                    <input type="radio" name="route" checked={route === r.id} onChange={() => setRoute(r.id)} />
                    {r.label}
                  </label>
                ))}
              </div>
            )}
            {net?.note && <p className="muted small">{net.note}</p>}

            <ul className="sell-places">
              {places.map((p) => (
                <li key={p.name} className={p.mode}>
                  <span className="mark" aria-hidden>{p.mode === "direct" ? "✓" : p.mode === "link" ? "↗" : "…"}</span>
                  <span><strong>{p.name}</strong>{p.note && <span className="muted"> · {p.note}</span>}</span>
                </li>
              ))}
            </ul>

            {direct.length > 0 && (isEvm || isXrp) && (
              <>
                <label className="sell-field">
                  <span>Price</span>
                  <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
                    <input inputMode="decimal" autoComplete="off" placeholder={floorAmt ? String(floorAmt) : "0.00"} value={price}
                      onChange={(e) => setPrice(e.target.value.replace(",", "."))} style={{ flex: 1, minWidth: 0 }} />
                    <span className="chip plain">{symbol || "…"}</span>
                  </div>
                  {priceErr ? <span className="warn small">{priceErr}</span>
                    : priceNum > 0 && usdOf(priceNum) && <span className="muted small">≈ {usdOf(priceNum)}</span>}
                </label>
                <label className="sell-field">
                  <span>Listing lasts</span>
                  <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                    {DURATIONS.map((d) => <option key={d.d} value={d.d}>{d.l}</option>)}
                  </select>
                </label>
                {split && isXrp && (
                  <p className="muted small">The XRP Ledger takes the collection&apos;s royalty, if it has one, when it sells.</p>
                )}
                {split && prep && (
                  <p className="muted small">
                    You receive <strong className="num" style={{ color: "var(--ink)" }}>{evm.fromUnits(split.seller, decimals)} {symbol}</strong>
                    {prep.fee_bps_total > 0 && <> after {(prep.fee_bps_total / 100).toLocaleString()}% in marketplace and creator fees</>}.
                  </p>
                )}
                {lowVsFloor && <p className="warn small">That&apos;s less than half the floor price. Double-check the number.</p>}
                <button type="button" className="btn primary" disabled={(!prep && !isXrp) || !units || !!priceErr} onClick={() => setStep("review")}>Review listing</button>
              </>
            )}
            {direct.length === 0 && links.length > 0 && (
              <div className="row" style={{ gap: 8 }}>
                {links.map((p) => <a key={p.name} className="btn primary" href={p.url} target="_blank" rel="noreferrer">List on {p.name} ↗</a>)}
              </div>
            )}
            {direct.length === 0 && links.length === 0 && (
              <p className="muted small">Listing {CHAIN_LABEL[nft.chain as Chain] ?? nft.chain} NFTs from ChainScope isn&apos;t turned on yet.</p>
            )}
          </>
        )}

        {(step === "review" || step === "working") && (prep || isXrp) && units && split && (
          <>
            <div className="sell-review">
              <div><span className="muted">Price</span><strong className="num">{price} {symbol}</strong>{usdOf(priceNum) && <span className="muted">≈ {usdOf(priceNum)}</span>}</div>
              {!isXrp && <div><span className="muted">You receive</span><strong className="num">{evm.fromUnits(split.seller, decimals)} {symbol}</strong></div>}
              <div><span className="muted">Goes to</span><strong>{direct.map((p) => p.name).join(", ")}</strong></div>
              <div><span className="muted">Ends</span><strong>{new Date(Date.now() + days * 86400000).toLocaleDateString()}</strong></div>
            </div>
            <p className="muted small">
              Anyone can buy it at this price until it ends or you cancel. Your wallet will show the exact listing
              before you sign. ChainScope never sees your keys.
            </p>
            {lowVsFloor && <p className="warn small">This is less than half the floor price.</p>}
            {err && <p className="warn">{err}</p>}
            {step === "working" && xaman
              ? <XamanSign payload={xaman} onResult={xamanDone} />
              : step === "working"
              ? <p className="sell-status" aria-live="polite">{status}</p>
              : (
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn" onClick={() => { setErr(null); setStep("form"); }}>Back</button>
                  <button type="button" className="btn primary" onClick={listNow}>{isXrp ? "Sign in Xaman" : "Approve in wallet"}</button>
                </div>
              )}
          </>
        )}

        {step === "done" && (
          <>
            <p>{isXrp ? "It's live on the XRP Ledger, so every XRP marketplace can show it." : "It's live. Sites that pull in OpenSea listings will pick it up shortly."}</p>
            <ul className="sell-places">
              {result.map((r) => (
                <li key={r.place} className="direct"><span className="mark" aria-hidden>✓</span>
                  <span><strong>{r.place}</strong>{r.url && <> · <a href={r.url} target="_blank" rel="noreferrer">View</a></>}</span></li>
              ))}
            </ul>
            <p className="muted small">To take it down later, use Cancel listing in the Listings tab.</p>
            <button type="button" className="btn" onClick={onClose}>Done</button>
          </>
        )}
      </div>
    </div>
  );
}
