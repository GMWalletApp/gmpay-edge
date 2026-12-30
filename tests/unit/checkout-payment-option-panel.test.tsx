// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectPaymentOptionPanel } from "#/features/checkout/components/select-payment-option-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Option = Parameters<typeof SelectPaymentOptionPanel>[0]["options"][number];

describe("checkout payment option panel", () => {
	let container: HTMLDivElement | undefined;
	let root: ReturnType<typeof createRoot> | undefined;

	afterEach(async () => {
		if (root) await act(async () => root?.unmount());
		container?.remove();
		container = undefined;
		root = undefined;
	});

	it("renders the operator-defined receiving method name", async () => {
		await renderPanel([option("chain", "BEP20(BNB Chain)")]);

		expect(container?.textContent).toContain("Select a payment method");
		expect(container?.textContent).not.toContain("Select a receiving method");
		expect(container?.textContent).toContain("BEP20(BNB Chain)");
		expect(container?.textContent).not.toContain("BNB Smart Chain");
	});

	it("falls back to the network name when the custom name is blank", async () => {
		await renderPanel([option("chain", "   ")]);

		expect(container?.textContent).toContain("BNB Smart Chain");
	});

	it("derives the effective selection from the offered options", async () => {
		const onConfirm = vi.fn();
		const chain = option("chain", "BEP20(BNB Chain)");
		const exchange = option("exchange", "Binance Pay");
		await renderPanel([chain, exchange], onConfirm);

		await click("Confirm");
		expect(onConfirm).toHaveBeenLastCalledWith(chain);

		await click("Exchanges");
		await click("Confirm");
		expect(onConfirm).toHaveBeenLastCalledWith(exchange);

		// The chosen kind disappears from the offer: the first remaining one
		// takes over without an extra effect commit.
		await renderPanel([chain], onConfirm);
		await click("Confirm");
		expect(onConfirm).toHaveBeenLastCalledWith(chain);
	});

	it("keeps optional wallet preparation separate from order confirmation", async () => {
		const onConfirm = vi.fn();
		const base = {
			...option("chain", "Base"),
			network: "base",
			networkName: "Base",
			paymentMethodId: "base-usdc",
			asset: "USDC",
		};
		await renderPanel([base], onConfirm);
		const details = container?.querySelector("details");
		expect(details?.open).toBe(false);
		await act(async () => details?.querySelector("summary")?.click());
		const links = [...(details?.querySelectorAll("a") ?? [])];
		expect(links.map((link) => link.href)).toEqual([
			"https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace",
			"https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket",
			"https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket",
		]);
		for (const link of links) {
			expect(link.target).toBe("_blank");
			expect(link.rel).toBe("noopener noreferrer");
			expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
			expect(new URL(link.href).search).toBe("");
		}
		expect(onConfirm).not.toHaveBeenCalled();
		await click("Confirm");
		expect(onConfirm).toHaveBeenCalledExactlyOnceWith(base);

		for (const other of [
			{ ...base, paymentMethodId: "custom-usdc" },
			{ ...base, network: "polygon" },
			{ ...base, current: true },
			{ ...base, railKind: "wallet" as const },
		]) {
			await renderPanel([other]);
			expect(container?.querySelector("details")).toBeNull();
		}
	});

	it("omits each directly payable Base funding source independently", async () => {
		const base: Option = {
			...option("chain", "Base"),
			network: "base",
			networkName: "Base",
			paymentMethodId: "base-usdc",
			asset: "USDC",
		};
		const eth: Option = { ...base, paymentMethodId: "base-eth", asset: "ETH" };
		const ethereum: Option = {
			...base,
			receivingMethodId: "method-ethereum",
			paymentMethodId: "ethereum-usdc",
			network: "ethereum",
		};
		const solana: Option = {
			...solanaUsdc(),
			receivingMethodId: "method-solana",
		};
		await renderPanel([base, ethereum]);
		expect(container?.querySelectorAll("details a")).toHaveLength(2);
		expect(
			container?.querySelector('details a[href*="/ethereum/"]'),
		).toBeNull();
		await renderPanel([base, ethereum, eth]);
		expect(container?.querySelectorAll("details a")).toHaveLength(1);
		expect(container?.querySelector("details a")?.getAttribute("href")).toBe(
			"https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket",
		);
		await renderPanel([base, ethereum, eth, solana]);
		expect(container?.querySelector("details")).toBeNull();
		await renderPanel([base, solana]);
		expect(container?.querySelectorAll("details a")).toHaveLength(2);
		expect(container?.querySelector('details a[href*="/solana/"]')).toBeNull();
	});

	it("keeps the Solana USDC funding links static and separate from checkout", async () => {
		const onConfirm = vi.fn();
		const usdc = solanaUsdc();
		await renderPanel([usdc], onConfirm);
		const details = container?.querySelector("details");
		expect(details?.open).toBe(false);
		await act(async () => details?.querySelector("summary")?.click());
		const links = [...(details?.querySelectorAll("a") ?? [])];
		expect(links.map((a) => a.href)).toEqual([
			"https://www.bitpont.com/swap/sol/usdc/#swap-workspace",
			"https://www.bitpont.com/bridge/evm-56/usdt/solana/usdc/#bridgeTicket",
			"https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/#bridgeTicket",
		]);
		for (const link of links) {
			expect(link.target).toBe("_blank");
			expect(link.rel).toBe("noopener noreferrer");
			expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
		}
		expect(onConfirm).not.toHaveBeenCalled();
		await click("Confirm");
		expect(onConfirm).toHaveBeenCalledExactlyOnceWith(usdc);
		await renderPanel([
			{ ...usdc, network: "base", paymentMethodId: "base-usdc" },
		]);
		expect(container?.querySelector("details")?.open).toBe(false);
	});

	it("omits each directly payable source and hides the panel when none remain", async () => {
		const usdc = solanaUsdc();
		const sol = { ...usdc, asset: "SOL", paymentMethodId: "solana-sol" };
		const usdt = {
			...option("chain", "BSC"),
			paymentMethodId: "bsc-usdt",
			receivingMethodId: "bsc",
		};
		const bscUsdc = { ...usdt, asset: "USDC", paymentMethodId: "bsc-usdc" };
		await renderPanel([usdc, usdt]);
		expect(container?.querySelectorAll("details a")).toHaveLength(2);
		expect(container?.querySelector('a[href*="/usdt/"]')).toBeNull();
		await renderPanel([usdc, usdt, sol]);
		expect(container?.querySelectorAll("details a")).toHaveLength(1);
		expect(
			container?.querySelector("details a")?.getAttribute("href"),
		).toContain("/evm-56/usdc/");
		await renderPanel([usdc, usdt, sol, bscUsdc]);
		expect(container?.querySelector("details")).toBeNull();
	});

	it("rejects a mismatched or already selected Solana method", async () => {
		const usdc = solanaUsdc();
		for (const other of [
			{ ...usdc, current: true },
			{ ...usdc, network: "ethereum" },
			{ ...usdc, asset: "USDT" },
			{ ...usdc, paymentMethodId: "custom-usdc" },
			{ ...usdc, railKind: "exchange" as const },
		]) {
			await renderPanel([other]);
			expect(container?.querySelector("details")).toBeNull();
		}
	});

	function solanaUsdc(): Option {
		return {
			...option("chain", "Solana"),
			network: "solana",
			networkName: "Solana",
			paymentMethodId: "solana-usdc",
			asset: "USDC",
		};
	}

	async function click(label: string) {
		const button = [...(container?.querySelectorAll("button") ?? [])].find(
			(candidate) => candidate.textContent === label,
		);
		if (!button) throw new Error(`button ${label} not rendered`);
		await act(async () => button.click());
	}

	async function renderPanel(options: Option[], onConfirm = vi.fn()) {
		if (!container) {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		}
		await act(async () => {
			root?.render(
				<SelectPaymentOptionPanel
					busy={false}
					onConfirm={onConfirm}
					options={options}
				/>,
			);
		});
	}
});

function option(
	railKind: Option["railKind"],
	receivingMethodName: string,
): Option {
	return {
		receivingMethodId: `method-${railKind}`,
		receivingMethodName,
		paymentMethodId: `asset-usdt-${railKind}`,
		asset: "USDT",
		network: railKind === "chain" ? "bsc" : "binance",
		networkName: railKind === "chain" ? "BNB Smart Chain" : "Binance",
		railKind,
		amount: "12.5",
		current: false,
	};
}
