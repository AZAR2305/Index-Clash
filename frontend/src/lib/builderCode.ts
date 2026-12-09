import { Attribution } from "ox/erc8021";
import type { Hex } from "viem";

/** Base Builder Code for Index Clash (dashboard.base.org → Settings → Project Settings). */
export const BUILDER_CODE = process.env.NEXT_PUBLIC_BUILDER_CODE?.trim() || "bc_mmqpbyy2";

/**
 * ERC-8021 attribution suffix appended to the calldata of every transaction the app sends
 * (approve, create, join, settle, cancel, refund), so Base attributes the activity to Index Clash.
 * Contracts ignore the trailing bytes; it costs a few hundred gas at most.
 */
export const BUILDER_CODE_SUFFIX: Hex = Attribution.toDataSuffix({ codes: [BUILDER_CODE] });
