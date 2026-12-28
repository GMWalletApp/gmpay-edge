import { afterEach, describe, expect, it, vi } from "vitest";
import { NanoAdapter } from "#/integrations/chains/nano";
import {
	isNanoAddress,
	normalizeNanoAddress,
} from "#/integrations/chains/nano-address";

// Genesis account; its public key is E89208DD...A65093BA.
const genesis =
	"nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
// Public keys 0x11 * 32 and 0x22 * 32, checksums computed with Blake2b-40.
const merchant =
	"nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c";
const payer =
	"nano_1aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj4ykus34mi";
const sendHash = "A".repeat(64);
const otherSendHash = "B".repeat(64);
const receiveHash = "C".repeat(64);
// 1.5 XNO in raw (1 XNO = 10^30 raw).
const oneAndHalfXno = (3n * 10n ** 30n) / 2n;

function adapter() {
	return new NanoAdapter({ rpcUrl: "https://node.example" });
}

function json(body: unknown) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function send(
	to: string,
	amount: bigint,
	overrides: Record<string, unknown> = {},
) {
	return {
		block_account: payer,
		amount: amount.toString(),
		height: "7",
		local_timestamp: "1767225600",
		confirmed: "true",
		subtype: "send",
		contents: { type: "state", link_as_account: to },
		...overrides,
	};
}

/** Routes the node RPC by action and records every request body. */
function node(
	handlers: Record<string, (body: Record<string, unknown>) => unknown>,
) {
	const calls: Record<string, unknown>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			calls.push(body);
			const handler = handlers[String(body.action)];
			if (!handler) throw new Error(`unexpected action ${body.action}`);
			return json(handler(body));
		}),
	);
	return calls;
}

describe("Nano address", () => {
	it("accepts checksummed nano_ and legacy xrb_ accounts in canonical form", () => {
		expect(normalizeNanoAddress(genesis)).toBe(genesis);
		expect(normalizeNanoAddress(genesis.replace("nano_", "xrb_"))).toBe(
			genesis,
		);
		expect(normalizeNanoAddress(genesis.toUpperCase())).toBe(genesis);
	});

	it("refuses a wrong checksum, a bad prefix and a foreign alphabet", () => {
		const flipped = `${genesis.slice(0, -1)}${genesis.endsWith("3") ? "4" : "3"}`;
		expect(isNanoAddress(flipped)).toBe(false);
		expect(isNanoAddress(genesis.replace("nano_", "ban_"))).toBe(false);
		expect(isNanoAddress(genesis.replace("t6k3", "t6l3"))).toBe(false);
		expect(isNanoAddress(`0x${"1".repeat(64)}`)).toBe(false);
	});
});

describe("Nano adapter", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("has no default node", () => {
		expect(() => new NanoAdapter({})).toThrow();
	});

	it("normalizes a confirmed send to the receiving account in raw units", async () => {
		node({
			blocks_info: () => ({
				blocks: { [sendHash]: send(merchant, oneAndHalfXno) },
			}),
		});
		const transaction = await adapter().getTransaction(sendHash.toLowerCase());
		expect(transaction).toMatchObject({
			network: "nano",
			hash: sendHash,
			eventIndex: 0,
			from: payer,
			to: merchant,
			assetCode: "XNO",
			amountUnits: oneAndHalfXno,
			blockNumber: 7n,
			confirmations: 1,
			success: true,
			canonical: true,
		});
	});

	it("reports an unconfirmed send with zero confirmations", async () => {
		node({
			blocks_info: () => ({
				blocks: { [sendHash]: send(merchant, 1n, { confirmed: "false" }) },
			}),
		});
		const transaction = await adapter().getTransaction(sendHash);
		expect(transaction?.confirmations).toBe(0);
	});

	it("ignores receive blocks and sends to another account", async () => {
		node({
			blocks_info: () => ({
				blocks: {
					[sendHash]: send(merchant, 1n, { subtype: "receive" }),
					[otherSendHash]: send(payer, 1n),
				},
			}),
		});
		await expect(adapter().getTransaction(sendHash)).resolves.toBeNull();
		await expect(
			adapter().getTransaction(otherSendHash, { address: merchant }),
		).resolves.toBeNull();
	});

	it("rejects a malformed hash before calling the node", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		await expect(adapter().getTransaction("12345")).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("finds receivable and already received sends under one send-hash identity", async () => {
		const calls = node({
			receivable: () => ({
				blocks: { [sendHash]: { amount: "1", source: payer } },
			}),
			account_history: () => ({
				account: merchant,
				history: [
					{
						type: "state",
						subtype: "receive",
						hash: receiveHash,
						link: otherSendHash,
						local_timestamp: "1767225600",
					},
				],
			}),
			blocks_info: (body) => ({
				blocks: Object.fromEntries(
					(body.hashes as string[]).map((hash) => [
						hash,
						send(merchant, hash === sendHash ? 1n : 2n),
					]),
				),
			}),
		});
		const transactions = await adapter().findTransactions({
			address: merchant,
			assetCode: "XNO",
			sinceTimestampMs: 1767225000_000,
		});
		expect(transactions.map((item) => item.hash).sort()).toEqual([
			sendHash,
			otherSendHash,
		]);
		// The receive block hash is never used as the payment identity.
		expect(transactions.some((item) => item.hash === receiveHash)).toBe(false);
		expect(
			calls.find((call) => call.action === "account_history"),
		).toMatchObject({
			raw: "true",
		});
		expect("truncated" in transactions).toBe(false);
	});

	it("stops the history walk at the order's lower time bound", async () => {
		node({
			receivable: () => ({ blocks: "" }),
			account_history: () => ({
				history: [
					{
						type: "state",
						subtype: "receive",
						link: sendHash,
						local_timestamp: "100",
					},
				],
				previous: receiveHash,
			}),
			blocks_info: () => {
				throw new Error("no block should be read");
			},
		});
		await expect(
			adapter().findTransactions({
				address: merchant,
				assetCode: "XNO",
				sinceTimestampMs: 200_000,
			}),
		).resolves.toEqual([]);
	});

	it("never dates an undated block 1970 or counts it as a payment", async () => {
		// Nodes report local_timestamp "0" for blocks from before early 2019.
		node({
			receivable: () => ({
				blocks: {
					[sendHash]: { amount: "1", source: payer },
					[otherSendHash]: { amount: "2", source: payer },
				},
			}),
			account_history: () => ({ history: [] }),
			blocks_info: (body) => ({
				blocks: Object.fromEntries(
					(body.hashes as string[]).map((hash) => [
						hash,
						hash === sendHash
							? send(merchant, 1n, { local_timestamp: "0" })
							: send(merchant, 2n),
					]),
				),
			}),
		});
		const transactions = await adapter().findTransactions({
			address: merchant,
			assetCode: "XNO",
			sinceTimestampMs: 1767225000_000,
		});
		expect(transactions.map((item) => item.hash)).toEqual([otherSendHash]);
		await expect(adapter().getTransaction(sendHash)).resolves.toBeNull();
		const dated = await adapter().getTransaction(otherSendHash);
		expect(dated?.timestamp.getTime()).toBe(1767225600_000);
	});

	it("treats an unopened receiving account as empty", async () => {
		node({
			receivable: () => ({ blocks: "" }),
			account_history: () => ({ error: "Account not found" }),
		});
		await expect(
			adapter().findTransactions({ address: merchant, assetCode: "XNO" }),
		).resolves.toEqual([]);
	});

	it("returns nothing for an asset other than XNO", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		await expect(
			adapter().findTransactions({ address: merchant, assetCode: "USDT" }),
		).resolves.toEqual([]);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("binds a payment to the order's account and asset", async () => {
		node({
			blocks_info: () => ({ blocks: { [sendHash]: send(merchant, 5n) } }),
		});
		const transaction = await adapter().getTransaction(sendHash);
		if (!transaction) throw new Error("expected a transaction");
		const target = await adapter().createPaymentTarget({
			address: merchant.replace("nano_", "xrb_"),
			expiresAt: new Date(0),
		});
		expect(target.address).toBe(merchant);
		expect(adapter().validateAddress(merchant)).toBe(true);
		expect(adapter().validateAddress(merchant.replace("nano_", "xrb_"))).toBe(
			false,
		);
		expect(adapter().validateAddress(merchant.toUpperCase())).toBe(false);
		expect(adapter().validatePayment(transaction, target, "XNO")).toBe(true);
		expect(
			adapter().validatePayment(
				transaction,
				{ address: payer, expiresAt: new Date(0) },
				"XNO",
			),
		).toBe(false);
		expect(adapter().validatePayment(transaction, target, "USDT")).toBe(false);
	});

	it("classifies node faults for failover", () => {
		expect(
			adapter().isRetryable(adapter().classifyError(new TypeError())),
		).toBe(true);
	});
});
