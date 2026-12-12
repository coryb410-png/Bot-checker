// The visitor's own Ethereum-family wallet (MetaMask, Coinbase Wallet, Rabby…),
// reached through the standard browser provider (window.ethereum). Everything
// is signed in the wallet itself: ChainScope never sees a key, and nothing
// here is stored.

type Provider = { request: (a: { method: string; params?: unknown[] }) => Promise<any> };

export function provider(): Provider | null {
  const w = typeof window !== "undefined" ? (window as any) : null;
  return w?.ethereum ?? null;
}

function need(): Provider {
  const p = provider();
  if (!p) throw new Error("No Ethereum wallet found in this browser. Install MetaMask or Coinbase Wallet, or open ChainScope in your wallet app's browser.");
  return p;
}

// Wallet errors arrive as objects with a code; 4001 means the person said no
export function walletError(e: any): string {
  if (e?.code === 4001 || /user (rejected|denied)/i.test(e?.message ?? "")) return "You declined it in your wallet. Nothing changed.";
  return e?.message || "The wallet reported an error.";
}

export async function connect(): Promise<string> {
  const accts: string[] = await need().request({ method: "eth_requestAccounts" });
  if (!accts?.length) throw new Error("The wallet didn't share an account.");
  return accts[0].toLowerCase();
}

const NETWORK_NAME: Record<number, string> = {
  1: "Ethereum", 8453: "Base", 42161: "Arbitrum", 10: "Optimism", 137: "Polygon", 4663: "Robinhood Chain",
};

export async function switchChain(chainId: number): Promise<void> {
  const p = need();
  const current = parseInt(await p.request({ method: "eth_chainId" }), 16);
  if (current === chainId) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x" + chainId.toString(16) }] });
  } catch (e: any) {
    if (e?.code === 4902) throw new Error(`Add ${NETWORK_NAME[chainId] ?? "this network"} to your wallet first, then try again.`);
    throw e;
  }
}

// --- minimal ABI encoding (only fixed-size arguments are needed here) ---
const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const addr = (a: string) => word(a);
const uint = (n: bigint | string | number) => word(BigInt(n).toString(16));

async function call(to: string, data: string): Promise<string> {
  return need().request({ method: "eth_call", params: [{ to, data }, "latest"] });
}

export async function ownsToken(contract: string, tokenId: string, owner: string, itemType: number): Promise<boolean> {
  if (itemType === 2) {
    const r = await call(contract, "0x6352211e" + uint(tokenId));            // ownerOf(uint256)
    return ("0x" + r.slice(-40)).toLowerCase() === owner.toLowerCase();
  }
  const r = await call(contract, "0x00fdd58e" + addr(owner) + uint(tokenId)); // balanceOf(address,uint256)
  return BigInt(r) > 0n;
}

export async function isApproved(contract: string, owner: string, operator: string): Promise<boolean> {
  const r = await call(contract, "0xe985e9c5" + addr(owner) + addr(operator)); // isApprovedForAll(address,address)
  return BigInt(r) === 1n;
}

export async function approve(contract: string, owner: string, operator: string): Promise<string> {
  return need().request({ method: "eth_sendTransaction", params: [{
    from: owner, to: contract, data: "0xa22cb465" + addr(operator) + uint(1),  // setApprovalForAll(address,true)
  }] });
}

export async function waitForTx(hash: string, timeoutMs = 300_000): Promise<void> {
  const p = need();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await p.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null);
    if (r) {
      if (r.status === "0x0") throw new Error("The transaction failed on-chain.");
      return;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error("It is taking a long time to confirm. Check your wallet; once it shows as confirmed, tap Check again.");
}

export async function seaportCounter(seaport: string, owner: string): Promise<bigint> {
  return BigInt(await call(seaport, "0xf07ec373" + addr(owner)));        // getCounter(address)
}

// "1.25" with 18 decimals -> 1250000000000000000n
export function toUnits(amount: string, decimals: number): bigint {
  const s = amount.trim();
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") throw new Error("Enter a price like 0.25");
  const [i, f = ""] = s.split(".");
  if (f.length > decimals) throw new Error(`Use at most ${decimals} decimal places.`);
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export function fromUnits(v: bigint, decimals: number, shown = 6): string {
  const base = 10n ** BigInt(decimals);
  const i = v / base;
  const f = (v % base).toString().padStart(decimals, "0").slice(0, shown).replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}

// --- Seaport 1.6 listing ---
export interface Prepared {
  chain: string; chain_id: number; seaport: string; conduit_key: string; conduit: string; zone: string;
  item_type: number; payment_token: string; payment_item_type: number; payment_symbol: string; payment_decimals: number;
  fees: { recipient: string; bps: number }[]; fee_bps_total: number;
  collection: string; collection_name: string | null; name: string | null; image: string | null; opensea_url: string | null;
}

export function splitPrice(price: bigint, fees: Prepared["fees"]) {
  const parts = fees.map((f) => ({ recipient: f.recipient, amount: (price * BigInt(f.bps)) / 10000n }));
  const seller = price - parts.reduce((s, p) => s + p.amount, 0n);
  return { seller, parts };
}

function randomSalt(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return "0x" + "0".repeat(16) + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function buildListing(o: {
  prep: Prepared; offerer: string; contract: string; tokenId: string; price: bigint; days: number; counter: bigint;
}) {
  const { prep, offerer } = o;
  const now = Math.floor(Date.now() / 1000);
  const { seller, parts } = splitPrice(o.price, prep.fees);
  const item = (amount: bigint, recipient: string) => ({
    itemType: prep.payment_item_type, token: prep.payment_token, identifierOrCriteria: "0",
    startAmount: amount.toString(), endAmount: amount.toString(), recipient,
  });
  const consideration = [item(seller, offerer), ...parts.filter((p) => p.amount > 0n).map((p) => item(p.amount, p.recipient))];
  const restricted = prep.zone !== "0x0000000000000000000000000000000000000000";
  const components = {
    offerer,
    zone: prep.zone,
    offer: [{ itemType: prep.item_type, token: o.contract, identifierOrCriteria: o.tokenId, startAmount: "1", endAmount: "1" }],
    consideration,
    orderType: restricted ? 3 : 1,               // partial fills allowed, as OpenSea does; open or zone-restricted
    startTime: String(now),
    endTime: String(now + o.days * 86400),
    zoneHash: "0x" + "0".repeat(64),
    salt: randomSalt(),
    conduitKey: prep.conduit_key,
    counter: o.counter.toString(),
  };
  const typed = {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" }, { name: "version", type: "string" },
        { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" },
      ],
      OrderComponents: [
        { name: "offerer", type: "address" }, { name: "zone", type: "address" },
        { name: "offer", type: "OfferItem[]" }, { name: "consideration", type: "ConsiderationItem[]" },
        { name: "orderType", type: "uint8" }, { name: "startTime", type: "uint256" }, { name: "endTime", type: "uint256" },
        { name: "zoneHash", type: "bytes32" }, { name: "salt", type: "uint256" }, { name: "conduitKey", type: "bytes32" },
        { name: "counter", type: "uint256" },
      ],
      OfferItem: [
        { name: "itemType", type: "uint8" }, { name: "token", type: "address" },
        { name: "identifierOrCriteria", type: "uint256" }, { name: "startAmount", type: "uint256" }, { name: "endAmount", type: "uint256" },
      ],
      ConsiderationItem: [
        { name: "itemType", type: "uint8" }, { name: "token", type: "address" },
        { name: "identifierOrCriteria", type: "uint256" }, { name: "startAmount", type: "uint256" }, { name: "endAmount", type: "uint256" },
        { name: "recipient", type: "address" },
      ],
    },
    primaryType: "OrderComponents",
    domain: { name: "Seaport", version: "1.6", chainId: prep.chain_id, verifyingContract: prep.seaport },
    message: components,
  };
  const parameters = { ...components, totalOriginalConsiderationItems: consideration.length };
  return { typed, parameters, seller };
}

export async function signTyped(owner: string, typed: unknown): Promise<string> {
  return need().request({ method: "eth_signTypedData_v4", params: [owner, JSON.stringify(typed)] });
}

// --- Cancelling a Seaport listing (on-chain, so it can never be filled) ---
export const CHAIN_IDS: Record<string, number> = {
  ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10, polygon: 137, robinhood: 4663,
};

export interface SeaportParams {
  offerer: string; zone: string; orderType: number | string; startTime: string | number; endTime: string | number;
  zoneHash: string; salt: string | number; conduitKey: string; counter: string | number;
  offer: { itemType: number | string; token: string; identifierOrCriteria: string | number; startAmount: string | number; endAmount: string | number }[];
  consideration: { itemType: number | string; token: string; identifierOrCriteria: string | number; startAmount: string | number; endAmount: string | number; recipient: string }[];
}

// cancel(OrderComponents[]) with one order, ABI-encoded by hand
export function encodeCancel(p: SeaportParams): string {
  const offer = p.offer.map((o) => uint(o.itemType) + addr(o.token) + uint(o.identifierOrCriteria) + uint(o.startAmount) + uint(o.endAmount)).join("");
  const cons = p.consideration.map((c) => uint(c.itemType) + addr(c.token) + uint(c.identifierOrCriteria) + uint(c.startAmount) + uint(c.endAmount) + addr(c.recipient)).join("");
  const head = 11 * 32;
  const offerAt = head;
  const consAt = offerAt + 32 + p.offer.length * 5 * 32;
  const tuple = addr(p.offerer) + addr(p.zone) + uint(offerAt) + uint(consAt) + uint(p.orderType) + uint(p.startTime)
    + uint(p.endTime) + word(p.zoneHash) + uint(p.salt) + word(p.conduitKey) + uint(p.counter)
    + uint(p.offer.length) + offer + uint(p.consideration.length) + cons;
  // arg 0: offset to array; array: length 1, offset to the tuple (from after the length), the tuple
  return "0xfd9f1e10" + uint(32) + uint(1) + uint(32) + tuple;
}

export async function cancelListing(owner: string, seaport: string, p: SeaportParams): Promise<string> {
  return need().request({ method: "eth_sendTransaction", params: [{ from: owner, to: seaport, data: encodeCancel(p) }] });
}
