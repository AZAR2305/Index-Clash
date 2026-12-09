"use client";

import { useCallback, useState } from "react";
import { parseEventLogs, type Hash } from "viem";
import { useAccount, usePublicClient, useReadContract, useWriteContract, useSwitchChain } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { contracts, indexDuelAbi, type Allocation } from "./contracts";
import { decodeError } from "./format";
import { chain } from "./wagmi";
import { BUILDER_CODE_SUFFIX } from "./builderCode";

export type TxStep = "idle" | "approving" | "sending" | "confirming" | "done" | "error";

export function useUsdc() {
  const { address } = useAccount();
  const balance = useReadContract({
    ...contracts.usdc,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address, refetchInterval: 15_000 },
  });
  const allowance = useReadContract({
    ...contracts.usdc,
    functionName: "allowance",
    args: address ? [address, contracts.indexDuel.address] : undefined,
    query: { enabled: !!address },
  });
  return { balance: balance.data as bigint | undefined, allowance: allowance.data as bigint | undefined, refetch: () => (balance.refetch(), allowance.refetch()) };
}

/** Runs one duel action end to end: chain check → USDC approval (when staking) → write → receipt. */
export function useDuelAction() {
  const { address, chainId, connector } = useAccount();
  const client = usePublicClient();
  const { writeContractAsync: rawWrite } = useWriteContract();
  // Every write names the account and chain explicitly, so the wallet can't sign as a different one.
  const writeContractAsync = useCallback(
    (args: Parameters<typeof rawWrite>[0]) =>
      rawWrite({ ...args, account: address, chainId: chain.id, dataSuffix: BUILDER_CODE_SUFFIX } as Parameters<typeof rawWrite>[0]),
    [rawWrite, address],
  );

  /**
   * Wallets that were reconnected silently (locked, or switched account since) refuse to sign with
   * error 4100. Asking for accounts re-opens the wallet's authorization prompt and lets us confirm
   * the wallet's active account is the one the app shows.
   */
  const ensureAuthorized = useCallback(async () => {
    const provider = (await connector?.getProvider?.()) as { request?: (a: { method: string }) => Promise<unknown> } | undefined;
    if (!provider?.request) return;
    const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[] | undefined;
    if (accounts?.length && address && !accounts.some((a) => a.toLowerCase() === address.toLowerCase())) {
      throw new Error(
        `Your wallet's active account is ${accounts[0].slice(0, 6)}…${accounts[0].slice(-4)}, but Index Clash is connected as ${address.slice(0, 6)}…${address.slice(-4)}. Switch to that account in your wallet, or disconnect and reconnect.`,
      );
    }
  }, [connector, address]);
  const { switchChainAsync } = useSwitchChain();
  const qc = useQueryClient();
  const [step, setStep] = useState<TxStep>("idle");
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<Hash | null>(null);

  const ensureChain = useCallback(async () => {
    if (chainId !== chain.id) await switchChainAsync({ chainId: chain.id });
  }, [chainId, switchChainAsync]);

  const approveIfNeeded = useCallback(
    async (stake: bigint) => {
      if (!address || !client) throw new Error("Connect your wallet first.");
      const current = (await client.readContract({
        ...contracts.usdc,
        functionName: "allowance",
        args: [address, contracts.indexDuel.address],
      })) as bigint;
      if (current >= stake) return;
      setStep("approving");
      const h = await writeContractAsync({ ...contracts.usdc, functionName: "approve", args: [contracts.indexDuel.address, stake] });
      await client.waitForTransactionReceipt({ hash: h });
    },
    [address, client, writeContractAsync],
  );

  const run = useCallback(
    async <T,>(fn: () => Promise<Hash>, after?: (receipt: Awaited<ReturnType<NonNullable<typeof client>["waitForTransactionReceipt"]>>) => T, stake?: bigint) => {
      setError(null);
      setHash(null);
      try {
        if (!address || !client) throw new Error("Connect your wallet first.");
        await ensureAuthorized();
        await ensureChain();
        if (stake && stake > 0n) await approveIfNeeded(stake);
        setStep("sending");
        const h = await fn();
        setHash(h);
        setStep("confirming");
        const receipt = await client.waitForTransactionReceipt({ hash: h });
        if (receipt.status !== "success") throw new Error("The transaction reverted onchain.");
        setStep("done");
        qc.invalidateQueries();
        return after ? after(receipt) : undefined;
      } catch (e) {
        setError(decodeError(e));
        setStep("error");
        return undefined;
      }
    },
    [address, client, ensureAuthorized, ensureChain, approveIfNeeded, qc],
  );

  const createDuel = (index: Allocation[], stake: bigint, durationSec: number, joinWindowSec: number) =>
    run(
      () =>
        writeContractAsync({
          ...contracts.indexDuel,
          functionName: "createDuel",
          args: [index, stake, BigInt(durationSec), BigInt(joinWindowSec)],
        }),
      (receipt) => {
        const logs = parseEventLogs({ abi: indexDuelAbi, logs: receipt.logs, eventName: "DuelCreated" });
        const id = (logs[0] as unknown as { args?: { duelId?: bigint } })?.args?.duelId;
        return id != null ? Number(id) : null;
      },
      stake,
    );

  const joinDuel = (duelId: number, index: Allocation[], stake: bigint) =>
    run(() => writeContractAsync({ ...contracts.indexDuel, functionName: "joinDuel", args: [BigInt(duelId), index] }), undefined, stake);

  const settleDuel = (duelId: number) =>
    run(() => writeContractAsync({ ...contracts.indexDuel, functionName: "settleDuel", args: [BigInt(duelId)] }));

  const cancelDuel = (duelId: number) =>
    run(() => writeContractAsync({ ...contracts.indexDuel, functionName: "cancelDuel", args: [BigInt(duelId)] }));

  const refundDuel = (duelId: number) =>
    run(() => writeContractAsync({ ...contracts.indexDuel, functionName: "refundDuel", args: [BigInt(duelId)] }));

  const reset = () => {
    setStep("idle");
    setError(null);
    setHash(null);
  };

  return { step, error, hash, busy: step === "approving" || step === "sending" || step === "confirming", createDuel, joinDuel, settleDuel, cancelDuel, refundDuel, reset };
}

export const stepCopy: Record<TxStep, string> = {
  idle: "",
  approving: "Approve USDC in your wallet…",
  sending: "Confirm the transaction in your wallet…",
  confirming: "Waiting for Base to confirm…",
  done: "Confirmed onchain.",
  error: "",
};
