// Lookups the checks need: Monad blocks and ENS names. Runs in Node and in a browser.
import { FetchRequest, JsonRpcProvider } from "ethers";
import { NETWORKS, fromHex } from "./codec.mjs";

async function rpc(chainId, method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(NETWORKS[chainId].rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const { result, error } = await res.json();
      if (error) throw new Error(error.message);
      return result;
    } catch (e) {
      if (attempt === 6) throw new Error(NETWORKS[chainId].name + " RPC: " + e.message);
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt * (1 + Math.random())));
    }
  }
}

// At most 5 requests in flight: the public RPC limits bursts.
let active = 0;
const waiting = [];
export async function getBlock(n, chainId) {
  if (active >= 5) await new Promise((r) => waiting.push(r));
  else active++;
  try {
    const b = await rpc(chainId, "eth_getBlockByNumber", ["0x" + n.toString(16), false]);
    return b && { hash: fromHex(b.hash), timestamp: Number(b.timestamp) };
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
}

// ENS on Ethereum mainnet, through the first public endpoint that answers.
async function ens(ask) {
  let error;
  for (const url of ["https://ethereum-rpc.publicnode.com", "https://cloudflare-eth.com"]) {
    const req = new FetchRequest(url);
    req.timeout = 10000;
    const provider = new JsonRpcProvider(req, 1, { staticNetwork: true });
    try {
      return await ask(provider);
    } catch (e) {
      error = e;
    } finally {
      provider.destroy();
    }
  }
  throw new Error("ENS lookup failed: " + (error.shortMessage ?? error.message));
}
/** The address an ENS name points to, or null. */
export const resolveName = (name) => ens((p) => p.resolveName(name));
/** The main ENS name of an address, checked in both directions, or null. */
export const lookupName = (address) => ens((p) => p.lookupAddress(address));
