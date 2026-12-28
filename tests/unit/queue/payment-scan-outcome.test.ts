import { afterEach, describe, expect, it, vi } from "vitest";
import { TronAdapter } from "#/integrations/chains/tron";
import type { NormalizedTransaction } from "#/integrations/chains/types";
import {
	refreshPendingPaymentTransactions,
	scanTransactions,
} from "#/server/queue/payment-scan";
import trxTransactionByIdFixture from "../../fixtures/chains/tron-transaction-by-id.json";

const address = "0x1111111111111111111111111111111111111111";
const tronAddress = "TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj";
const tronZeroAddress = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";

describe("payment scan outcome", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
	it("passes the order lower bound and cursor to address discovery", async () => {
		const adapter = {
			findTransactions: vi.fn().mockResolvedValue([]),
			getTransaction: vi.fn(),
		};
		await scanTransactions(
			emptyPaymentsDb(),
			{ ...message(), sinceBlock: "120", sinceTimestampMs: 1_700_000_000_000 },
			"USDT",
			adapter as never,
		);
		expect(adapter.findTransactions).toHaveBeenCalledWith({
			address,
			assetCode: "USDT",
			sinceBlock: 120n,
			sinceTimestampMs: 1_700_000_000_000,
		});
	});

	it("still refreshes known payments and reports the failure when discovery throws", async () => {
		const stored = pendingRow();
		const refreshed = transaction({ confirmations: 4, blockHash: "0xnewer" });
		const failure = new TypeError("provider offline");
		const adapter = {
			findTransactions: vi.fn().mockRejectedValue(failure),
			getTransaction: vi.fn().mockResolvedValue(refreshed),
		};
		const outcome = await scanTransactions(
			paymentsDb([stored]),
			message(),
			"USDT",
			adapter as never,
		);
		expect(outcome).toEqual({
			transactions: [refreshed],
			discoveryError: { cause: failure },
		});
		expect(adapter.getTransaction).toHaveBeenCalledWith("0xpending", {
			address,
			assetCode: "USDT",
			eventIndex: 0,
			observedAtMs: stored.observed_at,
		});
	});

	it("propagates truncation from a bounded discovery", async () => {
		const found = transaction({ hash: "0xfound" });
		const adapter = {
			findTransactions: vi
				.fn()
				.mockResolvedValue(
					Object.assign([found], { truncated: { scannedThroughBlock: 12n } }),
				),
			getTransaction: vi.fn(),
		};
		await expect(
			scanTransactions(emptyPaymentsDb(), message(), "USDT", adapter as never),
		).resolves.toEqual({
			transactions: [found],
			truncated: { scannedThroughBlock: 12n },
		});
	});

	it("refreshes a recorded native TRX payment by hash without marking it missing", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/walletsolidity/getnowblock"))
					return jsonResponse({
						blockID: "head-100",
						block_header: { raw_data: { number: 100 } },
					});
				if (url.endsWith("/wallet/gettransactioninfobyid"))
					return jsonResponse({
						id: trxTransactionByIdFixture.txID,
						blockNumber: 90,
						blockTimeStamp: 1_700_000_003_000,
						receipt: { net_usage: 268 },
					});
				if (url.endsWith("/wallet/getblockbynum")) {
					const request = JSON.parse(String(init?.body)) as { num: number };
					return jsonResponse({
						blockID: `canonical-${request.num}`,
						block_header: { raw_data: { number: request.num } },
					});
				}
				if (url.endsWith("/wallet/gettransactionbyid"))
					return jsonResponse(trxTransactionByIdFixture);
				throw new Error(`Unexpected TRON request ${url}`);
			}),
		);
		const run = vi.fn().mockResolvedValue({});
		const db = {
			prepare: vi.fn(() => ({
				bind: vi.fn(() => ({
					all: vi.fn().mockResolvedValue({
						results: [
							{
								network: "tron",
								tx_hash: trxTransactionByIdFixture.txID,
								event_index: 0,
								from_address: tronZeroAddress,
								to_address: tronAddress,
								asset_code: "TRX",
								amount_units: "2500000",
								block_number: "90",
								block_hash: "canonical-90",
								confirmations: 1,
								status: "pending",
								observed_at: 1_700_000_003_000,
							},
						],
					}),
					run,
				})),
			})),
		} as unknown as D1Database;
		const adapter = new TronAdapter({
			apiUrl: "https://api.trongrid.io",
			tokens: {
				USDT: { address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", decimals: 6 },
			},
		});

		const refreshed = await refreshPendingPaymentTransactions(
			db,
			"order-trx",
			adapter,
		);

		expect(refreshed).toEqual([
			{
				network: "tron",
				hash: trxTransactionByIdFixture.txID,
				eventIndex: 0,
				from: tronZeroAddress,
				to: tronAddress,
				assetCode: "TRX",
				amountUnits: 2_500_000n,
				blockNumber: 90n,
				blockHash: "canonical-90",
				confirmations: 11,
				timestamp: new Date(1_700_000_003_000),
				success: true,
				canonical: true,
			},
		]);
		expect(run).not.toHaveBeenCalled();
	});
});

function jsonResponse(value: unknown) {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function message() {
	return {
		kind: "payment.scan" as const,
		version: 1 as const,
		orderId: "order",
		receivingMethodId: "method",
		address,
	};
}

function transaction(
	overrides: Partial<NormalizedTransaction> = {},
): NormalizedTransaction {
	return {
		network: "ethereum",
		hash: "0xpending",
		eventIndex: 0,
		from: "0x2222222222222222222222222222222222222222",
		to: address,
		assetCode: "USDT",
		amountUnits: 2n,
		blockNumber: 9n,
		blockHash: "0xblock",
		confirmations: 1,
		timestamp: new Date(1_700_000_000_000),
		success: true,
		canonical: true,
		...overrides,
	};
}

function pendingRow() {
	return {
		network: "ethereum",
		tx_hash: "0xpending",
		event_index: 0,
		from_address: "0x2222222222222222222222222222222222222222",
		to_address: address,
		asset_code: "USDT",
		amount_units: "2",
		block_number: "9",
		block_hash: "0xblock",
		confirmations: 1,
		status: "pending",
		observed_at: 1_700_000_000_000,
	};
}

function paymentsDb(rows: ReturnType<typeof pendingRow>[]) {
	return {
		prepare: vi.fn(() => ({
			bind: vi.fn(() => ({
				all: vi.fn().mockResolvedValue({ results: rows }),
				run: vi.fn().mockResolvedValue({}),
			})),
		})),
	} as unknown as D1Database;
}

function emptyPaymentsDb() {
	return paymentsDb([]);
}
