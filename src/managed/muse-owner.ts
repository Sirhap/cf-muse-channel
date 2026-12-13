import type { MuseRpc } from "../noise";
import type { Channel } from "./protocol";

export const PRIMARY_ACCOUNT_ID = "primary-account";
export const MANAGED_MUSE_SOCKET = "/internal/managed/ws";
export const APPROVAL_GADGET_SOCKET = "/internal/approvals/gadget-ws";
export const MUSE_ACCOUNT_HEADER = "X-Muse-Account";
export const MUSE_VM_HEADER = "X-Muse-Managed-Vm";
export const MUSE_GADGET_HEADER = "X-Muse-Managed-Gadget";
export const MUSE_COOKIE_EXPIRED_HEADER = "X-Muse-Managed-Cookie-Expired";
export const MUSE_EXCLUDED_ACCOUNTS_HEADER = "X-Muse-Managed-Excluded-Accounts";
export const MUSE_MANAGED_CHANNEL_HEADER = "X-Muse-Managed-Channel";

export interface MuseOwner {
  account: string;
  vm: string;
}
export function museOwnerKey(owner: MuseOwner): string {
  return `${owner.account}:${owner.vm}`;
}

export type MuseTarget = MuseOwner | { account: string };
export type MuseTransport = "cookie" | "gadget";
export type OwnedRpc = <T>(
  operation: (client: MuseRpc, owner: MuseOwner, transport?: MuseTransport) => Promise<T>,
  target?: MuseTarget,
  excludeAccount?: string,
  channel?: Channel,
) => Promise<T>;

export class MuseOwnerUnavailable extends Error {
  constructor(message: string,
              readonly account?: string) {
    super(message);
  }
}
