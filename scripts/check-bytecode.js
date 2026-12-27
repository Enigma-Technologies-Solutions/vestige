#!/usr/bin/env node
// Fails if the compiled runtime code differs from what is deployed. The CREATE2 address commits to the bytecode, so
// any change to Vestige.sol, its imports or the compiler settings would put a fresh build at a different address
// than the one in verification.json. Run after `hardhat compile`.
//
//   npm run check:bytecode

const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { keccak256 } = require("ethers");

const repo = join(__dirname, "..");
const { existsSync } = require("node:fs");
let failed = false;
// Each contract is checked against its own record; a file appears once its contract is deployed.
for (const [name, record] of [["Vestige", "verification.json"], ["VestigeV2", "verification-v2.json"], ["VestigeV3", "verification-v3.json"]]) {
  if (!existsSync(join(repo, record))) {
    console.log(`${name}: no ${record} yet (not deployed), skipped.`);
    continue;
  }
  const artifact = JSON.parse(readFileSync(join(repo, `artifacts/contracts/${name}.sol/${name}.json`), "utf8"));
  const deployed = JSON.parse(readFileSync(join(repo, record), "utf8"));
  const built = keccak256(artifact.deployedBytecode);
  let bad = 0;
  for (const [chainId, { network, runtimeHash }] of Object.entries(deployed)) {
    const ok = runtimeHash === built;
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "DIFF"} ${name} ${network} (${chainId}) ${runtimeHash}`);
  }
  if (bad) {
    console.error(`\n${name}: this build's runtime hash is ${built}. It no longer matches ${bad} deployment(s).`);
    failed = true;
  } else console.log(`${name}: build matches every deployment (${built}).\n`);
}
if (failed) process.exit(1);
