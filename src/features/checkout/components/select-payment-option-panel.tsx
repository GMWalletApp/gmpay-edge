import { ArrowLeft, Building2, Link2, WalletCards } from "lucide-react";
import { useState } from "react";
import { AssetLabel, NetworkLabel } from "#/components/crypto-icons/labels";
import { Button } from "#/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select";
import type { listCheckoutPaymentOptionsFn } from "#/features/checkout/server/functions";
import { m } from "#/paraglide/messages";

type Option = NonNullable<
	Awaited<ReturnType<typeof listCheckoutPaymentOptionsFn>>
>["options"][number];
type RailKind = Option["railKind"];

export function SelectPaymentOptionPanel({
	busy,
	loading,
	onBack,
	onConfirm,
	options,
	unavailableReason,
}: {
	busy: boolean;
	loading?: boolean;
	onBack?: () => void;
	onConfirm: (option: Option) => void;
	options: Option[];
	unavailableReason?: "rate_unavailable" | "payment_method_unavailable" | null;
}) {
	// Selections are kept as the payer's choices; the effective values fall
	// back to the first available entry whenever a choice is absent or no
	// longer offered, so the panel needs no effect to re-synchronize.
	const [selectedKind, setSelectedKind] = useState<RailKind | "">("");
	const [selectedReceivingMethodId, setSelectedReceivingMethodId] =
		useState("");
	const [selectedPaymentMethodId, setSelectedPaymentMethodId] = useState("");

	const kinds = [...new Set(options.map((option) => option.railKind))];
	const kind = kinds.find((value) => value === selectedKind) ?? kinds[0] ?? "";
	const kindOptions = options.filter((option) => option.railKind === kind);
	const receivingMethods = Array.from(
		new Map(
			kindOptions.map((option) => [
				option.receivingMethodId,
				{
					id: option.receivingMethodId,
					name: option.receivingMethodName,
					network: option.network,
					networkName: option.networkName,
				},
			]),
		).values(),
	);
	const receivingMethodId = receivingMethods.some(
		(method) => method.id === selectedReceivingMethodId,
	)
		? selectedReceivingMethodId
		: (receivingMethods[0]?.id ?? "");
	const assets = kindOptions.filter(
		(option) => option.receivingMethodId === receivingMethodId,
	);
	const paymentMethodId = assets.some(
		(asset) => asset.paymentMethodId === selectedPaymentMethodId,
	)
		? selectedPaymentMethodId
		: (assets[0]?.paymentMethodId ?? "");
	const selected = assets.find(
		(option) => option.paymentMethodId === paymentMethodId,
	);

	const funding =
		!busy && !loading && !onBack && !unavailableReason && selected
			? fundingOptions(selected, options)
			: null;

	return (
		<section className="w-full pb-4">
			<div className="mb-3 flex items-center gap-2">
				{onBack ? (
					<Button
						aria-label={m.checkout_back()}
						className="size-8 rounded-full"
						onClick={onBack}
						size="icon-sm"
						variant="ghost"
					>
						<ArrowLeft />
					</Button>
				) : null}
				<p className="font-semibold text-base">
					{m.checkout_select_payment_method()}
				</p>
			</div>
			{loading ? (
				<p className="py-8 text-center text-muted-foreground text-sm">
					{m.common_loading()}
				</p>
			) : options.length === 0 ? (
				<div className="rounded-xl border bg-muted/30 px-4 py-5 text-center">
					<p className="font-medium">{m.checkout_no_payment_options()}</p>
					<p className="mt-1 text-muted-foreground text-sm">
						{unavailableReason === "rate_unavailable"
							? m.checkout_payment_rate_unavailable_hint()
							: m.checkout_no_payment_options_hint()}
					</p>
				</div>
			) : (
				<>
					{kinds.length > 1 ? (
						<div className="mb-4 grid grid-cols-3 gap-2">
							{kinds.map((value) => (
								<Button
									className="h-auto min-h-16 flex-col gap-1 rounded-xl px-2 py-2"
									key={value}
									onClick={() => {
										setSelectedKind(value);
										setSelectedReceivingMethodId("");
										setSelectedPaymentMethodId("");
									}}
									variant={kind === value ? "default" : "outline"}
								>
									{kindIcon(value)}
									<span className="text-xs">{kindLabel(value)}</span>
								</Button>
							))}
						</div>
					) : null}
					<div className="mb-4 grid grid-cols-2 gap-2">
						<div className="min-w-0">
							<p className="mb-1.5 font-semibold text-muted-foreground text-xs uppercase tracking-wider">
								{kindLabel(kind)}
							</p>
							<Select
								disabled={!receivingMethods.length}
								onValueChange={(value) => {
									setSelectedReceivingMethodId(value);
									setSelectedPaymentMethodId("");
								}}
								value={receivingMethodId}
							>
								<SelectTrigger className="h-12.5 w-full rounded-xl bg-card">
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper">
									{receivingMethods.map((method) => (
										<SelectItem key={method.id} value={method.id}>
											<NetworkLabel
												displayName={method.name.trim() || method.networkName}
												network={method.network}
											/>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="min-w-0">
							<p className="mb-1.5 font-semibold text-muted-foreground text-xs uppercase tracking-wider">
								{m.common_currency()}
							</p>
							<Select
								disabled={!assets.length}
								onValueChange={setSelectedPaymentMethodId}
								value={paymentMethodId}
							>
								<SelectTrigger className="h-12.5 w-full rounded-xl bg-card">
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper">
									{assets.map((option) => (
										<SelectItem
											key={option.paymentMethodId}
											value={option.paymentMethodId}
										>
											<AssetLabel
												label={option.asset}
												network={option.network}
												symbol={option.asset}
											/>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<Button
						className="h-12 w-full rounded-xl text-base"
						disabled={busy || !selected}
						onClick={() => selected && onConfirm(selected)}
					>
						{m.common_confirm()}
					</Button>
					{funding?.links.length ? (
						<details
							key={paymentMethodId}
							className="mt-4 text-muted-foreground text-sm"
						>
							<summary className="cursor-pointer text-foreground">
								{funding.summary}
							</summary>
							<p className="my-2">{funding.hint}</p>
							{funding.links.map(({ href, label }) => (
								<a
									key={href}
									className="block py-2 text-foreground underline underline-offset-4"
									href={href}
									referrerPolicy="no-referrer"
									rel="noopener noreferrer"
									target="_blank"
								>
									{label}
								</a>
							))}
						</details>
					) : null}
				</>
			)}
		</section>
	);
}

function fundingOptions(selected: Option, options: Option[]) {
	if (
		selected.current ||
		selected.railKind !== "chain" ||
		selected.asset !== "USDC"
	)
		return null;
	// Never suggest converting an asset the merchant accepts directly.
	const accepts = (network: string, asset: string) =>
		options.some(
			(option) => option.network === network && option.asset === asset,
		);
	if (selected.network === "base" && selected.paymentMethodId === "base-usdc") {
		const links = [];
		if (!accepts("base", "ETH")) {
			links.push({
				href: "https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace",
				label: m.checkout_swap_base_eth(),
			});
		}
		if (!accepts("ethereum", "USDC")) {
			links.push({
				href: "https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket",
				label: m.checkout_review_base_bridge(),
			});
		}
		if (!accepts("solana", "USDC")) {
			links.push({
				href: "https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket",
				label: m.checkout_bridge_solana_usdc_to_base(),
			});
		}
		return {
			summary: m.checkout_need_base_usdc(),
			hint: m.checkout_base_funding_hint(),
			links,
		};
	}
	if (
		selected.network !== "solana" ||
		selected.paymentMethodId !== "solana-usdc"
	)
		return null;
	const links = [];
	if (!accepts("solana", "SOL")) {
		links.push({
			href: "https://www.bitpont.com/swap/sol/usdc/#swap-workspace",
			label: m.checkout_swap_sol(),
		});
	}
	if (!accepts("bsc", "USDT")) {
		links.push({
			href: "https://www.bitpont.com/bridge/evm-56/usdt/solana/usdc/#bridgeTicket",
			label: m.checkout_bridge_bsc_usdt(),
		});
	}
	if (!accepts("bsc", "USDC")) {
		links.push({
			href: "https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/#bridgeTicket",
			label: m.checkout_bridge_bsc_usdc(),
		});
	}
	return {
		summary: m.checkout_need_solana_usdc(),
		hint: m.checkout_solana_funding_hint(),
		links,
	};
}

function kindLabel(kind: RailKind | "") {
	if (kind === "chain") return m.nav_networks();
	if (kind === "exchange") return m.nav_exchanges();
	if (kind === "wallet") return m.nav_wallets();
	return m.orders_receiving_type();
}

function kindIcon(kind: RailKind) {
	if (kind === "chain") return <Link2 className="size-5" />;
	if (kind === "exchange") return <Building2 className="size-5" />;
	return <WalletCards className="size-5" />;
}
