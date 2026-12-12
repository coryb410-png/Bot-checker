"""List an NFT for sale from ChainScope.

ChainScope never holds keys and never signs anything. The visitor's own
wallet (MetaMask, Coinbase Wallet, Phantom…) signs in their browser; this
module only:

  • says which marketplaces each network can list on right now (/api/sell/options),
  • looks up what a Seaport listing for OpenSea needs: the collection's
    required fees, payment currency and zone (/api/sell/opensea/prepare),
  • passes the signed listing on to OpenSea with the server's OpenSea key
    (/api/sell/opensea/submit), so the key never reaches the browser.

Nothing is stored.
"""
from __future__ import annotations

import re
from decimal import Decimal

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel

from scanners.base import Http, ProviderError, env

SEAPORT = "0x0000000000000068F116a894984e2DBa4E2dF9e2"   # Seaport 1.6, same address on every network
ZERO = "0x0000000000000000000000000000000000000000"
CONDUIT_1 = ("0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000",
             "0x1e0049783f008a0085193e00003d00cd54003c71")
CONDUIT_2 = ("0x61159fefdfada89302ed55f8b9e89e2d67d8258712b3a3f89aa88525877f1d5e",
             "0x963f00d3ff000064ffcba824b800c0000000c300")

# network -> (chain id, OpenSea's name for it, default listing currency, its symbol, conduit)
EVM = {
    "ethereum": (1, "ethereum", ZERO, "ETH", CONDUIT_1),
    "base": (8453, "base", ZERO, "ETH", CONDUIT_1),
    "arbitrum": (42161, "arbitrum", ZERO, "ETH", CONDUIT_1),
    "optimism": (10, "optimism", ZERO, "ETH", CONDUIT_1),
    "polygon": (137, "polygon", "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", "WETH", CONDUIT_1),
    "robinhood": (4663, "robinhood", ZERO, "ETH", CONDUIT_2),
}
ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
TOKEN_ID = re.compile(r"^\d{1,78}$")


def _keys() -> dict[str, bool]:
    return {"opensea": bool(env("OPENSEA_API_KEY", "")), "magiceden": bool(env("MAGICEDEN_API_KEY", "")),
            "tensor": bool(env("TENSOR_API_KEY", "")),
            "xaman": bool(env("XAMAN_API_KEY", "") and env("XAMAN_API_SECRET", ""))}


def options() -> dict:
    """Per network: where a listing goes, and whether ChainScope can place it yet.
    mode: "direct" (signed here), "link" (opens that marketplace), "soon" (needs a key or more work)."""
    k = _keys()
    os_ = {"name": "OpenSea", "mode": "direct" if k["opensea"] else "soon",
           "note": "Also shows on sites that pull in OpenSea listings" if k["opensea"] else "Needs the OpenSea key"}
    out = {c: {"group": "OpenSea", "exclusive": False, "places": [os_]} for c in EVM}
    out["solana"] = {
        "note": ("Exclusivo and SolOnChain hold the NFT while it's listed, so a listing there "
                 "can't also be on Magic Eden or Tensor. Pick one route."),
        "routes": [
            {"id": "open", "label": "Magic Eden + Tensor", "places": [
                {"name": "Magic Eden", "mode": "direct" if k["magiceden"] else "soon",
                 "note": None if k["magiceden"] else "Turns on when the Magic Eden key is added"},
                {"name": "Tensor", "mode": "direct" if k["tensor"] else "soon",
                 "note": None if k["tensor"] else "Turns on when the Tensor key is added"}]},
            {"id": "exclusivo", "label": "Exclusivo", "places": [
                {"name": "Exclusivo", "mode": "link", "url": "https://exclusivo.one",
                 "note": "Opens Exclusivo to finish there"}]},
            {"id": "solonchain", "label": "SolOnChain", "places": [
                {"name": "SolOnChain", "mode": "link", "url": "https://www.solonchain.io/marketplace",
                 "note": "Opens SolOnChain to finish there"}]},
        ],
    }
    out["bitcoin"] = {"places": [{"name": "Magic Eden Ordinals", "mode": "soon",
                                  "note": "Turns on when the Magic Eden key is added"}]}
    out["xrp"] = {"places": [{"name": "XRP Ledger, signed in Xaman", "mode": "direct" if k["xaman"] else "soon",
                              "note": "Shows on every XRP marketplace (xrp.cafe, Sologenic…)" if k["xaman"]
                              else "Turns on when the Xaman keys are added"}]}
    return {"keys": k, "networks": out}


def _os() -> Http:
    key = env("OPENSEA_API_KEY", "")
    if not key:
        raise HTTPException(503, "Listing on OpenSea isn't turned on yet (the OpenSea key is missing).")
    return Http(env("OPENSEA_API_URL", "https://api.opensea.io/api/v2"), rate_per_sec=3,
                headers={"x-api-key": key, "accept": "application/json"})


def _bps(fee) -> int:
    """OpenSea gives fees as percents (2.5 = 2.5%); Seaport needs basis points."""
    return int((Decimal(str(fee)) * 100).to_integral_value())


async def prepare(chain: str, contract: str, token_id: str) -> dict:
    if chain not in EVM:
        raise HTTPException(400, "OpenSea listing works on Ethereum, Base, Arbitrum, Optimism, Polygon and Robinhood Chain.")
    if not ADDR.match(contract) or not TOKEN_ID.match(token_id):
        raise HTTPException(400, "That doesn't look like an NFT contract and token ID.")
    chain_id, slug, default_ccy, symbol, (conduit_key, conduit) = EVM[chain]
    http = _os()
    try:
        nft = (await http.get(f"/chain/{slug}/contract/{contract}/nfts/{token_id}")).get("nft") or {}
        coll_slug = nft.get("collection")
        if not coll_slug:
            raise HTTPException(404, "OpenSea doesn't know this NFT yet, so it can't be listed there.")
        coll = await http.get(f"/collections/{coll_slug}")
    except ProviderError as e:
        raise HTTPException(502, f"OpenSea didn't answer: {str(e)[:160]}")
    finally:
        await http.aclose()

    standard = (nft.get("token_standard") or "erc721").lower()
    if standard not in ("erc721", "erc1155"):
        raise HTTPException(400, f"OpenSea listings here support ERC-721 and ERC-1155 NFTs, not {standard}.")
    ccy = ((coll.get("pricing_currencies") or {}).get("listing_currency") or {})
    pay_token = ccy.get("address") or default_ccy
    if ccy.get("address"):
        symbol = ccy.get("symbol") or symbol
    decimals = int(ccy.get("decimals") or 18)
    fees = [{"recipient": f["recipient"], "bps": _bps(f["fee"])}
            for f in coll.get("fees") or [] if f.get("required") and f.get("recipient") and _bps(f.get("fee", 0)) > 0]
    zone = coll.get("required_zone") or ZERO
    return {
        "chain": chain, "chain_id": chain_id, "opensea_chain": slug,
        "seaport": SEAPORT, "conduit_key": conduit_key, "conduit": conduit, "zone": zone,
        "token_standard": standard, "item_type": 2 if standard == "erc721" else 3,
        "payment_token": pay_token, "payment_item_type": 0 if pay_token == ZERO else 1,
        "payment_symbol": symbol, "payment_decimals": decimals,
        "fees": fees, "fee_bps_total": sum(f["bps"] for f in fees),
        "collection": coll_slug, "collection_name": coll.get("name"),
        "name": nft.get("name"), "image": nft.get("display_image_url") or nft.get("image_url"),
        "opensea_url": nft.get("opensea_url"),
    }


class Submit(BaseModel):
    chain: str
    parameters: dict
    signature: str


async def submit(body: Submit) -> dict:
    if body.chain not in EVM:
        raise HTTPException(400, "Unknown network.")
    p = body.parameters
    if not (isinstance(p.get("offerer"), str) and ADDR.match(p["offerer"])) or not re.match(r"^0x[0-9a-fA-F]+$", body.signature):
        raise HTTPException(400, "The signed listing is incomplete.")
    http = _os()
    try:
        res = await http.post(f"/orders/{EVM[body.chain][1]}/seaport/listings",
                              json={"parameters": p, "signature": body.signature, "protocol_address": SEAPORT})
    except ProviderError as e:
        msg = str(e)
        raise HTTPException(502, "OpenSea turned the listing down: " + msg.split(": ", 1)[-1][:300])
    finally:
        await http.aclose()
    order = res.get("order") or res
    return {"ok": True, "marketplace": "OpenSea",
            "order_hash": order.get("order_hash") or (res.get("order") or {}).get("order_hash")}


# --- XRP Ledger through Xaman ---------------------------------------------
# ChainScope asks Xaman to show a sign request; the person approves it in the
# Xaman app (scan the QR code, or tap through on a phone) and Xaman submits it
# to the XRP Ledger. A sell offer on the ledger shows on every XRP marketplace.
RIPPLE_EPOCH = 946684800
HEX64 = re.compile(r"^[0-9A-Fa-f]{64}$")
XRP_ADDR = re.compile(r"^r[1-9A-HJ-NP-Za-km-z]{24,34}$")


def _xaman() -> Http:
    key, secret = env("XAMAN_API_KEY", ""), env("XAMAN_API_SECRET", "")
    if not (key and secret):
        raise HTTPException(503, "XRP listing isn't turned on yet (the Xaman keys are missing).")
    return Http(env("XAMAN_API_URL", "https://xumm.app/api/v1/platform"), rate_per_sec=3,
                headers={"X-API-Key": key, "X-API-Secret": secret, "accept": "application/json"})


async def _payload(txjson: dict, instruction: str) -> dict:
    http = _xaman()
    try:
        res = await http.post("/payload", json={"txjson": txjson, "options": {"submit": True, "expire": 10},
                                                "custom_meta": {"instruction": instruction[:280]}})
    except ProviderError as e:
        raise HTTPException(502, f"Xaman didn't accept the request: {str(e).split(': ', 1)[-1][:200]}")
    finally:
        await http.aclose()
    refs, nxt = res.get("refs") or {}, res.get("next") or {}
    return {"uuid": res.get("uuid"), "link": nxt.get("always"), "qr": refs.get("qr_png"),
            "ws": refs.get("websocket_status")}


class XrpList(BaseModel):
    nft_id: str
    price_xrp: str
    days: int = 30
    account: str | None = None


class XrpCancel(BaseModel):
    offer: str
    account: str | None = None


async def xaman_list(body: XrpList) -> dict:
    import time
    if not HEX64.match(body.nft_id):
        raise HTTPException(400, "That isn't an XRP Ledger NFT ID.")
    try:
        price = Decimal(body.price_xrp)
    except Exception:
        raise HTTPException(400, "Enter a price like 25 or 12.5")
    if price <= 0 or price > Decimal("100000000000") or price.as_tuple().exponent < -6:
        raise HTTPException(400, "Enter a price above zero with at most 6 decimal places.")
    days = max(1, min(int(body.days), 365))
    tx = {"TransactionType": "NFTokenCreateOffer", "NFTokenID": body.nft_id.upper(),
          "Amount": str(int(price * 10 ** 6)), "Flags": 1,           # tfSellNFToken
          "Expiration": int(time.time()) - RIPPLE_EPOCH + days * 86400}
    if body.account and XRP_ADDR.match(body.account):
        tx["Account"] = body.account
    return await _payload(tx, f"List this NFT for {price.normalize():f} XRP (ChainScope)")


async def xaman_cancel(body: XrpCancel) -> dict:
    if not HEX64.match(body.offer):
        raise HTTPException(400, "That isn't an XRP Ledger offer ID.")
    tx = {"TransactionType": "NFTokenCancelOffer", "NFTokenOffers": [body.offer.upper()]}
    if body.account and XRP_ADDR.match(body.account):
        tx["Account"] = body.account
    return await _payload(tx, "Cancel this NFT listing (ChainScope)")


async def xaman_status(uuid: str) -> dict:
    if not re.match(r"^[0-9a-f-]{36}$", uuid):
        raise HTTPException(400, "Unknown sign request.")
    http = _xaman()
    try:
        res = await http.get(f"/payload/{uuid}")
    except ProviderError as e:
        raise HTTPException(502, f"Couldn't reach Xaman: {str(e)[:160]}")
    finally:
        await http.aclose()
    meta, resp = res.get("meta") or {}, res.get("response") or {}
    return {"resolved": bool(meta.get("resolved")), "signed": bool(meta.get("signed")),
            "expired": bool(meta.get("expired")), "cancelled": bool(meta.get("cancelled")),
            "txid": resp.get("txid"), "account": resp.get("account"), "result": resp.get("dispatched_result")}


def register(app: FastAPI, limit) -> None:
    @app.post("/api/sell/xaman/list")
    async def sell_xaman_list(req: Request, body: XrpList):
        limit(req, "resolve")
        return await xaman_list(body)

    @app.post("/api/sell/xaman/cancel")
    async def sell_xaman_cancel(req: Request, body: XrpCancel):
        limit(req, "resolve")
        return await xaman_cancel(body)

    @app.get("/api/sell/xaman/{uuid}")
    async def sell_xaman_status(uuid: str):
        return await xaman_status(uuid)

    @app.get("/api/sell/options")
    async def sell_options():
        return options()

    @app.get("/api/sell/opensea/prepare")
    async def sell_prepare(req: Request, chain: str, contract: str, token_id: str):
        limit(req, "resolve")
        return await prepare(chain, contract, token_id)

    @app.post("/api/sell/opensea/submit")
    async def sell_submit(req: Request, body: Submit):
        limit(req, "resolve")
        return await submit(body)
