import { z } from "zod";
import {
	observeProviderOperation,
	type ProviderOperationCounters,
} from "../provider-observability";
import {
	ProviderResponseTooLargeError,
	readProviderJson,
} from "../provider-response";
import { normalizeNanoAddress, normalizeNanoBlockHash } from "./nano-address";
import { operationDeadline, operationSignal } from "./operation-deadline";
import { truncatedScan } from "./transaction-scan";
import type {
	AdapterErrorKind,
	AdapterHealth,
	NormalizedTransaction,
	PaymentAdapter,
	PaymentTarget,
	TransactionLookup,
	TransactionScan,
	TransactionScanInput,
} from "./types";

const configSchema = z.object({
	/** The operator's own Nano node RPC; there is no default node. */
	rpcUrl: z.url(),
	nativeAsset: z.string().default("XNO"),
	apiKey: z.string().optional(),
	timeoutMs: z.number().int().min(1000).max(30_000).default(8000),
	maxPages: z.number().int().min(1).max(50).default(10),
});
export type NanoConfig = z.infer<typeof configSchema>;

const pageSize = 100;

// The node reports raw amounts as decimal strings (1 XNO = 10^30 raw), far
// beyond a JSON number; never accept a number that may have been rounded.
const rawAmount = z.string().regex(/^\d+$/);
const blockInfoSchema = z.object({
	block_account: z.string(),
	amount: rawAmount,
	height: z.string().regex(/^\d+$/),
	local_timestamp: z.string().regex(/^\d+$/),
	confirmed: z.union([z.string(), z.boolean()]).optional(),
	subtype: z.string().optional(),
	contents: z.object({
		type: z.string(),
		link_as_account: z.string().optional(),
	}),
});
type BlockInfo = z.infer<typeof blockInfoSchema>;
const historyEntrySchema = z.object({
	type: z.string(),
	subtype: z.string().optional(),
	link: z.string().optional(),
	source: z.string().optional(),
	local_timestamp: z.string().optional(),
});

/**
 * Receives XNO to an operator-owned `nano_` account. Nano has no tokens and no
 * reorganizations: a payment is one state "send" block whose destination is the
 * order's account, and the send block hash is its permanent identity. The same
 * hash is reported whether the merchant wallet has already pocketed the send
 * (account_history) or not (receivable), so the existing unique
 * (network, tx_hash, event_index) and order_payments.transaction_id indexes
 * refuse a replayed block across restarts.
 */
export class NanoAdapter implements PaymentAdapter<NanoConfig> {
	readonly id = "nano";
	readonly network = "nano" as const;
	readonly configSchema = configSchema;
	readonly config: NanoConfig;
	constructor(config: unknown) {
		this.config = this.validateConfig(config);
	}
	validateConfig(value: unknown) {
		return this.configSchema.parse(value);
	}
	async createPaymentTarget(input: { address: string; expiresAt: Date }) {
		const address = normalizeNanoAddress(input.address);
		if (!address) throw new Error("Invalid Nano address");
		return { address, expiresAt: input.expiresAt };
	}
	/**
	 * Receiving targets are compared verbatim with the account the node
	 * reports, so only the canonical lower-case `nano_` form is a valid
	 * stored target; `xrb_` or upper-case spellings are refused here.
	 */
	validateAddress(address: string) {
		return normalizeNanoAddress(address) === address;
	}
	validatePayment(
		transaction: NormalizedTransaction,
		target: PaymentTarget,
		assetCode: string,
	) {
		const to = normalizeNanoAddress(target.address);
		return (
			to !== null &&
			transaction.network === "nano" &&
			transaction.success &&
			transaction.canonical !== false &&
			transaction.to === to &&
			transaction.assetCode.toUpperCase() === assetCode.toUpperCase() &&
			assetCode.toUpperCase() === this.config.nativeAsset.toUpperCase()
		);
	}
	async getTransaction(hash: string, lookup?: TransactionLookup) {
		return observeProviderOperation(
			{
				adapter: "nano",
				operation: "get_transaction",
				classifyError: (error) => this.classifyError(error),
			},
			async (counters) => {
				const normalizedHash = normalizeNanoBlockHash(hash);
				if (!normalizedHash)
					throw new Error("Nano transaction hash must be a 64-hex block hash");
				const [transaction] = await this.sends(
					[normalizedHash],
					operationDeadline(this.config.timeoutMs),
					counters,
				);
				if (!transaction) return null;
				if (lookup?.address != null) {
					const address = normalizeNanoAddress(lookup.address);
					if (!address || transaction.to !== address) return null;
				}
				if (
					lookup?.assetCode != null &&
					transaction.assetCode !== lookup.assetCode.toUpperCase()
				)
					return null;
				if (lookup?.eventIndex != null && lookup.eventIndex !== 0) return null;
				return transaction;
			},
		);
	}
	async findTransactions(input: TransactionScanInput) {
		const address = normalizeNanoAddress(input.address);
		if (!address) throw new Error("Invalid Nano address");
		if (input.assetCode.toUpperCase() !== this.config.nativeAsset.toUpperCase())
			return [];
		return observeProviderOperation(
			{
				adapter: "nano",
				operation: "find_transactions",
				classifyError: (error) => this.classifyError(error),
			},
			(counters) => this.findTransactionsObserved(address, input, counters),
		);
	}
	private async findTransactionsObserved(
		address: string,
		input: TransactionScanInput,
		counters: ProviderOperationCounters,
	): Promise<TransactionScan> {
		const deadlineAt = operationDeadline(this.config.timeoutMs);
		const sinceSeconds =
			input.sinceTimestampMs === undefined
				? undefined
				: Math.floor(input.sinceTimestampMs / 1000);
		const hashes = new Set<string>();
		// Sends not yet pocketed by the merchant wallet.
		const receivable = await this.rpc(
			{
				action: "receivable",
				account: address,
				count: String(pageSize),
				source: "true",
			},
			deadlineAt,
			counters,
		);
		const receivableBlocks = receivable.blocks;
		if (receivableBlocks && typeof receivableBlocks === "object")
			for (const hash of Object.keys(receivableBlocks)) {
				const normalized = normalizeNanoBlockHash(hash);
				if (normalized) hashes.add(normalized);
			}
		const receivableTruncated =
			receivableBlocks &&
			typeof receivableBlocks === "object" &&
			Object.keys(receivableBlocks).length >= pageSize;
		// Sends already pocketed: the raw receive block links its source send.
		let head: string | undefined;
		let historyTruncated = true;
		for (let page = 0; page < this.config.maxPages; page += 1) {
			counters.page();
			const history = await this.rpc(
				{
					action: "account_history",
					account: address,
					count: String(pageSize),
					raw: "true",
					...(head ? { head } : {}),
				},
				deadlineAt,
				counters,
				{ missingAccountIsEmpty: true },
			);
			const entries = z
				.array(historyEntrySchema)
				.parse(Array.isArray(history.history) ? history.history : []);
			let older = false;
			for (const entry of entries) {
				const timestamp = Number(entry.local_timestamp ?? "0");
				if (
					sinceSeconds !== undefined &&
					timestamp > 0 &&
					timestamp < sinceSeconds
				) {
					older = true;
					break;
				}
				const isReceive =
					entry.subtype === "receive" ||
					entry.type === "receive" ||
					entry.type === "open";
				const source = normalizeNanoBlockHash(
					(entry.type === "state" ? entry.link : entry.source) ?? "",
				);
				if (isReceive && source) hashes.add(source);
			}
			const previous =
				typeof history.previous === "string"
					? normalizeNanoBlockHash(history.previous)
					: null;
			if (older || !previous || entries.length < pageSize) {
				historyTruncated = false;
				break;
			}
			head = previous;
		}
		const transactions = (
			await this.sends([...hashes], deadlineAt, counters)
		).filter(
			(transaction) =>
				transaction.to === address &&
				(sinceSeconds === undefined ||
					transaction.timestamp.getTime() >= sinceSeconds * 1000),
		);
		return historyTruncated || receivableTruncated
			? truncatedScan(transactions)
			: transactions;
	}
	async getConfirmations(transaction: NormalizedTransaction) {
		const current = await this.getTransaction(transaction.hash);
		return current?.confirmations ?? 0;
	}
	async healthCheck(): Promise<AdapterHealth> {
		const started = Date.now();
		try {
			await observeProviderOperation(
				{
					adapter: "nano",
					operation: "health_check",
					classifyError: (error) => this.classifyError(error),
				},
				(counters) =>
					this.rpc(
						{ action: "block_count" },
						operationDeadline(this.config.timeoutMs),
						counters,
					),
			);
			return {
				healthy: true,
				latencyMs: Date.now() - started,
				checkedAt: new Date(),
			};
		} catch (error) {
			return {
				healthy: false,
				latencyMs: Date.now() - started,
				checkedAt: new Date(),
				detail: `Nano health check failed: ${this.classifyError(error)}`,
			};
		}
	}
	classifyError(error: unknown): AdapterErrorKind {
		if (error instanceof NanoHttpError) {
			if (error.status === 401 || error.status === 403) return "authentication";
			if (error.status === 429) return "rate_limit";
			if (error.status >= 500) return "network";
			return "permanent";
		}
		if (
			error instanceof z.ZodError ||
			error instanceof NanoRpcError ||
			error instanceof ProviderResponseTooLargeError
		)
			return "invalid_response";
		if (error instanceof TypeError || error instanceof DOMException)
			return "network";
		return "permanent";
	}
	isRetryable(kind: AdapterErrorKind) {
		return (
			kind === "network" || kind === "rate_limit" || kind === "invalid_response"
		);
	}

	/** Reads send blocks by hash; anything that is not a state send is dropped. */
	private async sends(
		hashes: string[],
		deadlineAt: number,
		counters: ProviderOperationCounters,
	) {
		const transactions: NormalizedTransaction[] = [];
		for (let offset = 0; offset < hashes.length; offset += pageSize) {
			const batch = hashes.slice(offset, offset + pageSize);
			const payload = await this.rpc(
				{
					action: "blocks_info",
					hashes: batch,
					json_block: "true",
					include_not_found: "true",
				},
				deadlineAt,
				counters,
			);
			const blocks = z
				.record(z.string(), blockInfoSchema)
				.parse(payload.blocks ?? {});
			for (const hash of batch) {
				const entry = Object.entries(blocks).find(
					([key]) => key.toUpperCase() === hash,
				)?.[1];
				const transaction = entry ? this.normalize(hash, entry) : null;
				if (transaction) transactions.push(transaction);
			}
		}
		return transactions;
	}
	private normalize(
		hash: string,
		block: BlockInfo,
	): NormalizedTransaction | null {
		if (block.contents.type !== "state" || block.subtype !== "send")
			return null;
		const to = normalizeNanoAddress(block.contents.link_as_account ?? "");
		const from = normalizeNanoAddress(block.block_account);
		if (!to || !from) return null;
		// A node reports `local_timestamp` "0" for blocks it has no arrival time
		// for (blocks from before early 2019). Such a block cannot be a payment
		// for an order created now, and dating it 1970-01-01 would put a false
		// time on the payment record, so it is not treated as a transaction.
		const seconds = Number(block.local_timestamp);
		if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
		const confirmed = block.confirmed === true || block.confirmed === "true";
		const height = BigInt(block.height);
		return {
			network: "nano",
			hash,
			eventIndex: 0,
			from,
			to,
			assetCode: this.config.nativeAsset.toUpperCase(),
			amountUnits: BigInt(block.amount),
			blockNumber: height,
			blockHash: hash,
			confirmations: confirmed ? 1 : 0,
			timestamp: new Date(seconds * 1000),
			success: true,
			canonical: true,
		};
	}
	private async rpc(
		body: Record<string, unknown>,
		deadlineAt: number,
		counters?: ProviderOperationCounters,
		options: { missingAccountIsEmpty?: boolean } = {},
	): Promise<Record<string, unknown>> {
		counters?.request();
		const response = await fetch(this.config.rpcUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(this.config.apiKey
					? { authorization: `Bearer ${this.config.apiKey}` }
					: {}),
			},
			body: JSON.stringify(body),
			signal: operationSignal(deadlineAt, "Nano operation"),
		});
		if (!response.ok) throw new NanoHttpError(response.status);
		const payload = z
			.record(z.string(), z.unknown())
			.parse(await readProviderJson(response));
		if (typeof payload.error === "string") {
			if (
				options.missingAccountIsEmpty &&
				payload.error === "Account not found"
			)
				return {};
			throw new NanoRpcError(`Nano node returned an error: ${payload.error}`);
		}
		return payload;
	}
}

class NanoHttpError extends Error {
	constructor(readonly status: number) {
		super(`Nano node returned HTTP ${status}`);
	}
}
class NanoRpcError extends Error {}
