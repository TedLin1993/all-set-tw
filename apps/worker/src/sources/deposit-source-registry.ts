import {
  connectorCatalog,
  isConnectorId,
  type ConnectorId,
} from "@taiwan-fin-hub/shared";
import { obankDepositAccountFromSourceId } from "./obank/protocol";

/** Catalog 宣告 `bankCode` 的資料來源，即直接提供自家存款帳戶的銀行。 */
export type BankConnectorId = {
  [K in ConnectorId]: (typeof connectorCatalog)[K]["bankCode"] extends string
    ? K
    : never;
}[ConnectorId];

/**
 * 直接存款 sourceId 約定為 `bank:<connectorId>:<帳號或末四碼>:...`，預設取第三段。
 * 不符合約定的來源在此註冊自家 protocol 的解析；傳入的 sourceId 已確認以 `bank:<connectorId>:` 開頭。
 */
const depositAccountOverrides: Partial<
  Record<BankConnectorId, (sourceId: string) => string>
> = {
  obank: obankDepositAccountFromSourceId,
};

function isBankConnectorId(value: string): value is BankConnectorId {
  return isConnectorId(value) && connectorCatalog[value].bankCode !== null;
}

/**
 * 只抓存款餘額、沒有存款交易明細的直接存款來源。集保有同一帳戶時以集保為準，
 * 否則集保的交易明細會跟著被隱藏；集保沒有的帳戶照常顯示。
 */
export const balanceOnlyBankConnectorIds: readonly BankConnectorId[] = ["hncb"];

/** 只有餘額的直接存款來源回傳銀行代碼，其他來源回傳 `undefined`。 */
export function balanceOnlyBankCode(connectorId: string) {
  const id = balanceOnlyBankConnectorIds.find((item) => item === connectorId);
  return id && connectorCatalog[id].bankCode;
}

/** 優先於集保的直接存款來源；其他來源（例如集保交割帳戶）依銀行代碼與末四碼連結到這些帳戶。 */
export const primaryBankConnectorIds: readonly BankConnectorId[] = Object.keys(
  connectorCatalog,
)
  .filter(isBankConnectorId)
  .filter((id) => !balanceOnlyBankConnectorIds.includes(id));

/** 解析直接存款來源的 sourceId；不是 `bank:<直接存款來源>:` 格式時回傳 `undefined`。 */
export function parseDepositSourceId(sourceId: string) {
  const connectorId = sourceId.match(/^bank:([^:]+):/)?.[1];
  if (!connectorId || !isBankConnectorId(connectorId)) return undefined;
  const parseOverride = depositAccountOverrides[connectorId];
  return {
    connectorId,
    bankCode: connectorCatalog[connectorId].bankCode,
    account: parseOverride
      ? parseOverride(sourceId)
      : (sourceId.split(":")[2] ?? ""),
  };
}
