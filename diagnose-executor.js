import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

const cfg = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const address = ethers.getAddress(process.env.EXECUTOR_ADDRESS);
const expectedHash = String(process.env.EXECUTOR_CODE_HASH ?? "").toLowerCase();
const rpc = process.env.RPC_URL;
if (!rpc) throw new Error("RPC_URL missing");
const provider = new ethers.JsonRpcProvider(rpc, cfg.chainId, { staticNetwork: true, batchMaxCount: 1 });

const chainHex = await provider.send("eth_chainId", []);
const chainId = Number(BigInt(chainHex));
if (chainId !== 8453) throw new Error(`Wrong chain: ${chainId}`);
const code = await provider.send("eth_getCode", [address, "latest"]);
if (!code || code === "0x") throw new Error("Executor has no code at configured address");
const actualHash = ethers.keccak256(code).toLowerCase();
console.log(JSON.stringify({ diagnostic: "executor_identity", chainId, address, codeBytes: (code.length - 2) / 2, actualHash, expectedHash, hashMatches: actualHash === expectedHash }));

const coder = ethers.AbiCoder.defaultAbiCoder();
const signatures = {
  approvedRouter: "approvedRouter(address)",
  routerFactory: "routerFactory(address)",
  routerType: "routerType(address)",
  contractVersion: "contractVersion()",
  owner: "owner()",
  wrappedNative: "wrappedNative()",
  pool: "pool()"
};
async function rawCall(signature, args = []) {
  const selector = ethers.id(signature).slice(0, 10);
  const encoded = args.length ? coder.encode(["address"], args) : "0x";
  const data = selector + encoded.slice(2);
  const result = await provider.send("eth_call", [{ to: address, data }, "latest"]);
  return { data, result };
}
for (const [name, signature] of Object.entries(signatures).slice(3)) {
  try {
    const { data, result } = await rawCall(signature);
    const type = name === "contractVersion" ? "uint256" : name === "owner" || name === "wrappedNative" || name === "pool" ? "address" : "bool";
    console.log(JSON.stringify({ diagnostic: "executor_getter", name, data, result, decoded: coder.decode([type], result)[0].toString() }));
  } catch (error) {
    console.log(JSON.stringify({ diagnostic: "executor_getter_error", name, error: String(error.shortMessage ?? error.message ?? error) }));
    if (name !== "contractVersion") throw error;
  }
}
for (const venue of cfg.venues.filter(v => v.router)) {
  const entry = {
    venue: venue.name, type: venue.type, router: ethers.getAddress(venue.router),
    factoryModel: venue.type === "v4" ? "singleton_pool_manager_no_factory" : "factory_bound"
  };
  const reads = [
    ["approved", signatures.approvedRouter, "bool"],
    ["routerType", signatures.routerType, "uint8"]
  ];
  if (venue.type !== "v4") reads.push(["factory", signatures.routerFactory, "address"]);
  for (const [name, signature, type] of reads) {
    try {
      const { data, result } = await rawCall(signature, [entry.router]);
      entry[name] = coder.decode([type], result)[0].toString();
      entry[name + "CallData"] = data;
    } catch (error) {
      entry[name + "Error"] = String(error.shortMessage ?? error.message ?? error);
    }
  }
  if (venue.type === "v4") {
    try {
      const { result } = await rawCall("poolManager()");
      entry.deployedPoolManager = coder.decode(["address"], result)[0].toString();
      entry.poolManagerMatchesConfig = entry.deployedPoolManager.toLowerCase() === cfg.poolManager.toLowerCase();
    } catch (error) {
      entry.poolManagerError = String(error.shortMessage ?? error.message ?? error);
    }
  }
  console.log(JSON.stringify({ diagnostic: "router_registration", ...entry }));
}
if (actualHash !== expectedHash) throw new Error("Executor bytecode hash mismatch");
