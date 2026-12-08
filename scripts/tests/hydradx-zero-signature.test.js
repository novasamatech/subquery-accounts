const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { createRegistry, loadChainTypes } = require("../lib/decoder");
const { projectRoot, runtime, loadManifest, entityNames, createIndexer } = require("./helpers/indexer");
const { envelope } = require("./helpers/transaction-pipeline");

// Real signed-v4 Hydration transactions with an all-zero Ed25519 signature, accepted by the chain
// (fee paid). The stock codec reads their call from the signer bytes. A real signed transaction
// with the same spec-462 metadata guards the ordinary signed-v4 path.
const deps = { ...runtime("@polkadot/types"), ...runtime("@polkadot/types-known") };
const { decorateExtrinsics } = runtime("@polkadot/types/metadata/decorate/extrinsics");
const { createKeyMulti } = runtime("@polkadot/util-crypto");
const { u8aToHex } = runtime("@polkadot/util");
const load = name => require(`./fixtures/${name}.json`);
const incidents = [
  { fixture: load("hydradx-zero-signature-17730305"), call: "evm.call", nonce: 5, success: false, handlers: [] },
  { fixture: load("hydradx-zero-signature-17730801"), call: "dispatcher.dispatchWithExtraGas", nonce: 6, success: false, handlers: [] },
  { fixture: load("hydradx-zero-signature-17731049"), call: "utility.batchAll", nonce: 7, success: true, handlers: ["handleNestedCalls"] },
];
const signed = load("hydradx-signed-v4-17731049");
const SIGNER = `0x${"00".repeat(31)}80`;
const ZERO_SIGNATURE = `0x${"00".repeat(64)}`;
const SIGNATURE = `0x${"11".repeat(64)}`;
const snapshotOf = ({ source, metadata }) => ({ chain: source.chain, metadata,
  runtimeVersion: { specName: source.specName, specVersion: source.specVersion } });
// Build registries on first use, so one broken fixture fails its own tests, not the whole file.
const lazy = build => { let value; return () => (value ??= build()); };
const bundle = path.parse(loadManifest("hydradx").network.chaintypes.file).name;
const sameDecoding = (a, b) => ["isSigned", "version"].every(key => a[key] === b[key]) &&
  a.toHex() === b.toHex() && a.hash.eq(b.hash) && JSON.stringify(a.toJSON()) === JSON.stringify(b.toJSON()) &&
  JSON.stringify(a.toHuman()) === JSON.stringify(b.toHuman());

test("every fixture uses the same Hydration runtime, so decoding differences come from the codec", () => {
  for (const { fixture } of [...incidents, { fixture: signed }]) {
    assert.equal(fixture.source.genesisHash, loadManifest("hydradx").network.chainId);
    assert.equal(fixture.source.specName, "hydradx");
    assert.equal(fixture.source.specVersion, 462);
  }
});

for (const { fixture } of incidents) {
  const { block, extrinsicIndex } = fixture.source;
  test(`Hydration ${block}-${extrinsicIndex}: stock decoder reproduces the production findMetaCall error`, () => {
    const registry = createRegistry(snapshotOf(fixture), {}, deps);
    assert.throws(() => registry.createType("Extrinsic", fixture.extrinsic), /findMetaCall: Unable to find Call with index \[0, 0\]/);
  });
}

for (const sandbox of [false, true]) {
  const mode = sandbox ? "SubQuery VM" : "direct";
  const types = loadChainTypes(projectRoot, bundle, sandbox);

  for (const { fixture, call, nonce, success, handlers } of incidents) {
    const { block, extrinsicIndex } = fixture.source;
    const setup = lazy(() => {
      const registry = createRegistry(snapshotOf(fixture), types, deps);
      return { registry, records: fixture.events.map(hex => registry.createType("EventRecord", hex)) };
    });

    test(`${mode}: ${block}-${extrinsicIndex} zero-signature ${call} keeps the signed origin, fields, bytes and hash`, () => {
      const { registry, records } = setup();
      const ex = registry.createType("Extrinsic", fixture.extrinsic);
      assert.equal(ex.type, 4);
      assert.equal(ex.version, 0x84);
      assert.equal(ex.isSigned, true);
      assert.equal(ex.signer.toString(), registry.createType("AccountId", SIGNER).toString());
      assert.equal(ex.signature.toHex(), ZERO_SIGNATURE);
      assert.equal(ex.unwrap().signature.multiSignature.type, "Ed25519");
      assert.equal(`${ex.method.section}.${ex.method.method}`, call);
      assert.equal(ex.nonce.toNumber(), nonce);
      assert.equal(ex.era.isImmortalEra, true);
      assert.equal(ex.tip.toNumber(), 0);
      assert.equal(ex.mode.toNumber(), 0);
      assert.equal(ex.toHex(), fixture.extrinsic);
      assert.equal(ex.hash.toHex(), fixture.extrinsicHash);
      assert.equal(registry.createType("Extrinsic", ex).toHex(), fixture.extrinsic);
      // The runtime charged the fee to the same account, independently of the transaction bytes.
      const fee = records.find(record => record.event.section === "transactionPayment" && record.event.method === "TransactionFeePaid");
      assert.equal(fee.event.data[0].toString(), ex.signer.toString());
    });

    test(`${mode}: ${block}-${extrinsicIndex} block body keeps unsigned, zero-signature and signed boundaries`, () => {
      const { registry } = setup();
      const { method } = registry.createType("Extrinsic", fixture.extrinsic);
      const Extrinsic = registry.createClassUnsafe("GenericExtrinsic");
      const unsigned = new Extrinsic(registry, { method }, { version: 4 });
      const legacy = new Extrinsic(registry, { method }, { version: 4 });
      legacy.addSignature(SIGNER, { Ed25519: SIGNATURE }, { era: "0x00", nonce, tip: 0, mode: 0 });
      const items = [unsigned.toU8a(), fixture.extrinsic, legacy.toU8a()].map(value => Buffer.from(registry.createType("Raw", value).toU8a()));
      const bytes = Buffer.concat([registry.createType("Compact<u32>", items.length).toU8a(), ...items]);
      const decoded = registry.createType("Vec<Extrinsic>", bytes);
      assert.deepEqual(Buffer.from(decoded.toU8a()), bytes);
      assert.deepEqual([...decoded].map(ex => ex.isSigned), [false, true, true]);
      assert.deepEqual([...decoded].map(ex => ex.signature.toHex()), [ZERO_SIGNATURE, ZERO_SIGNATURE, SIGNATURE]);
      for (const [index, ex] of decoded.entries()) {
        assert.deepEqual(Buffer.from(ex.toU8a()), items[index]);
        assert.equal(ex.hash.toHex(), registry.hash(items[index]).toHex());
      }
    });

    if (sandbox) test(`${mode}: ${block}-${extrinsicIndex} real records pass the Hydration manifest filters and write no entity`, async () => {
      const { registry, records } = setup();
      const indexer = createIndexer(registry, { chain: "hydradx", specVersion: fixture.source.specVersion });
      assert.deepEqual(records.map(record => record.toHex()), fixture.events);
      const result = await indexer.dispatchRecords(fixture.extrinsic, records, { height: block, timestamp: 1800000000, extrinsicIndex });
      assert.equal(result.source.extrinsic.hash.toHex(), fixture.extrinsicHash);
      assert.equal(result.source.success, success);
      assert.deepEqual(result.invoked, handlers);
      assert.equal(indexer.writes, 0);
      assert.deepEqual(indexer.snapshot(), Object.fromEntries(entityNames.map(name => [name, []])));
    });
  }

  const registries = lazy(() => ({ registry: createRegistry(snapshotOf(signed), types, deps),
    stock: createRegistry(snapshotOf(signed), {}, deps) }));

  test(`${mode}: a real signed v4 transaction decodes exactly as with the stock codec`, () => {
    const { registry, stock } = registries();
    const ex = registry.createType("Extrinsic", signed.extrinsic);
    const before = stock.createType("Extrinsic", signed.extrinsic);
    assert.equal(`${ex.method.section}.${ex.method.method}`, "bonds.redeem");
    assert.equal(ex.hash.toHex(), signed.extrinsicHash);
    assert.ok(sameDecoding(ex, before));
    assert.ok(sameDecoding(registry.createType("Extrinsic", ex), before));
  });

  test(`${mode}: unsigned v4 transactions decode exactly as with the stock codec`, () => {
    const { registry, stock } = registries();
    const method = stock.createType("Extrinsic", signed.extrinsic).method.toU8a();
    const bytes = envelope(registry, Buffer.concat([Buffer.from([4]), method]));
    const ex = registry.createType("Extrinsic", bytes);
    assert.equal(ex.isSigned, false);
    assert.equal(ex.unwrap().signature.encodedLength, 0);
    assert.deepEqual(Buffer.from(ex.toU8a()), bytes);
    assert.ok(sameDecoding(ex, stock.createType("Extrinsic", bytes)));
  });
}

// Synthetic: no zero-signature multisig call exists on chain. Real spec-462 metadata, modeled transaction and event.
test("SubQuery VM: a zero-signature multisig.asMulti indexes its signer as depositor and approver", async () => {
  const registry = createRegistry(snapshotOf(signed), loadChainTypes(projectRoot, bundle, true), deps);
  const tx = decorateExtrinsics(registry, registry.metadata, 16);
  const [S2, S3] = ["02", "03"].map(byte => `0x${byte.repeat(32)}`);
  const MULTI = u8aToHex(createKeyMulti([SIGNER, S2, S3], 2));
  const [HEIGHT, TIME] = [17731049, 1800000000];
  const inner = tx.system.remark("0x01020304");
  const hash = inner.hash.toHex();
  const Extrinsic = registry.createClassUnsafe("GenericExtrinsic");
  const ex = new Extrinsic(registry, { method: tx.multisig.asMulti(2, [S2, S3], null, inner, { refTime: 1e9, proofSize: 1e4 }) }, { version: 4 });
  ex.addSignature(SIGNER, { Ed25519: SIGNATURE }, { era: "0x00", nonce: 8, tip: 0, mode: 0 });
  // The stock encoder drops an empty signature, so zero it in the signed bytes.
  const hex = ex.toHex().replace(SIGNATURE.slice(2), ZERO_SIGNATURE.slice(2));
  assert.equal(registry.createType("Extrinsic", hex).signature.toHex(), ZERO_SIGNATURE);

  const indexer = createIndexer(registry, { chain: "hydradx", specVersion: signed.source.specVersion });
  const result = await indexer.dispatch(hex, [indexer.event("multisig", "NewMultisig", [SIGNER, MULTI, hash])],
    { height: HEIGHT, timestamp: TIME });
  assert.deepEqual(result.invoked, ["handleNestedCalls", "handleNewMultisigEvent"]);
  const operationId = `${hash}-${MULTI}-${HEIGHT}-0`;
  const byId = rows => rows.sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(indexer.snapshot(), {
    Account: byId([...[SIGNER, S2, S3].map(id => ({ id, accountId: id, isMultisig: false, threshold: 0 })),
      { id: MULTI, accountId: MULTI, isMultisig: true, threshold: 2 }]),
    AccountMultisig: byId([SIGNER, S2, S3].map(id => ({ id: `${id}-${MULTI}`, multisigId: MULTI, signatoryId: id }))),
    MultisigOperation: [{ id: operationId, chainId: loadManifest("hydradx").network.chainId, accountId: MULTI, callHash: hash,
      callData: inner.toHex(), section: "system", method: "remark", depositor: SIGNER, status: "pending",
      blockCreated: HEIGHT, indexCreated: 0, timestamp: TIME }],
    MultisigEvent: [{ id: `${operationId}-${SIGNER}-approve`, accountId: SIGNER, status: "approve",
      blockCreated: HEIGHT, indexCreated: 0, multisigId: operationId, timestamp: TIME }],
    PureProxy: [], Proxied: [],
  });
});
